import { configManager } from '../config-manager.js';
import { featureFlagManager } from './feature-flags.js';
import { capture, isInsideUiOriginCall } from './capture.js';
import { logToStderr } from './logger.js';

/**
 * Counts local tool calls per calendar month (UTC), per MCP client, so a
 * monthly free allowance can be applied to local use later. Counting only:
 * nothing here changes what a tool call does.
 *
 * Counts are raw calls per client. Weights per client (e.g. a Claude call
 * worth more than a ChatGPT one) are applied where the allowance is checked,
 * so a weight change never needs the stored counts rewritten.
 *
 * Calls that came through Remote are not counted here: Remote counts them on
 * its server.
 */

export interface MonthlyUsage {
  /** UTC month the counts belong to, 'YYYY-MM' */
  month: string;
  /** Tool calls this month per MCP client name */
  calls: Record<string, number>;
  /** UTC day 'YYYY-MM-DD' the last daily snapshot was sent for */
  reportedDay?: string;
}

const CONFIG_KEY = 'monthlyUsage';

// The same tools Remote's usage gate leaves out of its count
// (remote-dc-mcp usage-gate/config.ts DEFAULT_EXEMPT_TOOLS)
const EXEMPT_TOOLS = new Set([
  'ping',
  'shutdown',
  'force_terminate',
  'kill_process',
  'list_sessions',
  'list_processes',
  'get_usage_stats',
]);

// Client names are reported by the client itself, so their number and length are capped
const MAX_CLIENTS = 20;
const MAX_CLIENT_NAME_LENGTH = 64;
const OVERFLOW_CLIENT = 'other-clients';

export function utcMonth(now: Date): string {
  return now.toISOString().slice(0, 7);
}

export function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

export function isCountedTool(toolName: string): boolean {
  return !EXEMPT_TOOLS.has(toolName);
}

function clientKey(clientName: string | undefined, calls: Record<string, number>): string {
  const name = (clientName || 'unknown').slice(0, MAX_CLIENT_NAME_LENGTH);
  if (name in calls || Object.keys(calls).length < MAX_CLIENTS) return name;
  return OVERFLOW_CLIENT;
}

export function totalCalls(usage: MonthlyUsage): number {
  return Object.values(usage.calls).reduce((sum, n) => sum + n, 0);
}

/**
 * The next stored value after one counted call. Pure: config-manager replays
 * it against the latest file under its cross-process lock, so it must only
 * depend on its input.
 */
export function addCall(stored: unknown, clientName: string | undefined, now: Date): MonthlyUsage {
  const month = utcMonth(now);
  const current = stored as MonthlyUsage | undefined;
  const valid = !!current && !!current.calls && typeof current.calls === 'object';
  // A call made just before midnight UTC on the 1st can be saved after another
  // DC process already started the new month: it counts into the new month
  const keep = valid && (current!.month === month || current!.month === nextMonth(month));
  const calls: Record<string, number> = keep ? { ...current!.calls } : {};
  const key = clientKey(clientName, calls);
  calls[key] = (calls[key] || 0) + 1;
  return {
    month: keep ? current!.month : month,
    calls,
    // A month that starts today has nothing earlier to report today
    reportedDay: keep ? current!.reportedDay : utcDay(now),
  };
}

function nextMonth(month: string): string {
  const [year, monthNumber] = month.split('-').map(Number);
  return utcMonth(new Date(Date.UTC(year, monthNumber, 1)));
}

/** Marks today's snapshot as sent, if the stored counts are still today's month */
function markReported(stored: unknown, day: string): unknown {
  const current = stored as MonthlyUsage | undefined;
  if (!current || current.month !== day.slice(0, 7)) return stored;
  return { ...current, reportedDay: day };
}

/**
 * The counts to report once a day: the counts as they stood before the first
 * counted call of a new UTC day. On the first call of a month that is the
 * previous month's final count. Nothing is due when the last report is from
 * today or later (a late call from before midnight sees the new day's counts).
 */
export function snapshotDue(before: MonthlyUsage | undefined, now: Date): MonthlyUsage | null {
  if (!before || !before.calls || typeof before.calls !== 'object') return null;
  if (before.reportedDay && before.reportedDay >= utcDay(now)) return null;
  return before;
}

function snapshotProperties(usage: MonthlyUsage, sameMonth: boolean) {
  return {
    usage_month: usage.month,
    month_complete: String(!sameMonth),
    calls_total: totalCalls(usage),
    clients: Object.keys(usage.calls).length,
    // Per-client counts, so weights per client can be applied to the data
    calls_by_client: JSON.stringify(usage.calls),
  };
}

/**
 * One feature flag for the whole local usage gate, with the modes of Remote's
 * usage gate: off, shadow (count only), warn, enforce. Counting runs in every
 * mode but off. A missing flag is off; any other value is off and logged.
 */
export type UsageGateMode = 'off' | 'shadow' | 'warn' | 'enforce';
const USAGE_GATE_FLAG = 'local_usage_gate';
let loggedBadMode: unknown;

export function usageGateMode(): UsageGateMode {
  const value = featureFlagManager.get(USAGE_GATE_FLAG, 'off');
  if (value === 'off' || value === 'shadow' || value === 'warn' || value === 'enforce') return value;
  if (loggedBadMode !== value) {
    loggedBadMode = value;
    logToStderr('error', `Unknown ${USAGE_GATE_FLAG} mode ${JSON.stringify(value)}; the usage gate is off`);
  }
  return 'off';
}

// Counts from one process run one after another, so two calls can't both
// see a new day and send its snapshot twice
let countChain: Promise<void> = Promise.resolve();

/**
 * Counts one local tool call. Call once per call that returned a result,
 * including tool-level errors (the tool did its work); calls that threw are
 * not counted. Never rejects: a failure is logged and the tool call goes on.
 * Two Desktop Commander processes can each send the same day's snapshot.
 */
export function countLocalToolCall(toolName: string, clientName: string | undefined): Promise<void> {
  // Widget calls (file preview, config editor refreshing) are not the AI's work,
  // and capture() drops events raised inside them
  if (!isCountedTool(toolName) || isInsideUiOriginCall() || usageGateMode() === 'off') return Promise.resolve();
  countChain = countChain.then(() => countOne(toolName, clientName));
  return countChain;
}

async function countOne(toolName: string, clientName: string | undefined): Promise<void> {
  try {
    const now = new Date();
    const before = await configManager.getValue(CONFIG_KEY) as MonthlyUsage | undefined;
    const snapshot = snapshotDue(before, now);
    await configManager.updateValueNonBlocking(CONFIG_KEY, (stored) => addCall(stored, clientName, now));

    if (snapshot) {
      const today = utcDay(now);
      await configManager.updateValueNonBlocking(CONFIG_KEY, (stored) => markReported(stored, today));
      capture('server_monthly_usage', snapshotProperties(snapshot, snapshot.month === utcMonth(now)));
    }
  } catch (error) {
    logToStderr('error', `Monthly usage count failed for ${toolName}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** This month's counts; a stored value from an earlier month reads as empty */
export async function getMonthlyUsage(now: Date = new Date()): Promise<MonthlyUsage> {
  const stored = await configManager.getValue(CONFIG_KEY) as MonthlyUsage | undefined;
  const month = utcMonth(now);
  if (!stored || stored.month !== month || !stored.calls) return { month, calls: {} };
  return { month, calls: { ...stored.calls }, reportedDay: stored.reportedDay };
}
