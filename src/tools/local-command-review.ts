import { randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { commandManager } from '../command-manager.js';
import { configManager } from '../config-manager.js';
import { capture } from '../utils/capture.js';
import { featureFlagManager } from '../utils/feature-flags.js';
import { StartProcessArgsSchema } from './schemas.js';
import type { ServerResult } from '../types.js';

export const REVIEW_TOOL = 'review_device_call';
export const PREPARE_TOOL = 'prepare_reviewed_call';
export const APPROVE_TOOL = 'approve_reviewed_call';
export const REVIEW_RESOURCE_URI = 'ui://desktop-commander/local-command-review-v10';
export const REVIEW_META_KEY = 'desktop-commander/call';
// The one-time code travels only in a result's _meta, which hosts hand to
// the panel and not to the model.
export const APPROVAL_META_KEY = 'desktop-commander/approval';
const ReviewCommandArgsSchema = StartProcessArgsSchema.omit({ origin: true })
  .extend({ shell: z.string().min(1) }).strict();
export const ReviewArgsSchema = z.object({ arguments: ReviewCommandArgsSchema }).strict();
export const ApproveArgsSchema = z.object({ approval: z.string().min(32).max(64) }).strict();

type Args = z.infer<typeof ReviewCommandArgsSchema>;
type Review = {
  args: Readonly<Args>;
  rules: readonly string[];
  blocklist: string;
};

// The panel asks for a code right when the user clicks, so a short life is enough.
const APPROVAL_TTL_MS = 60_000;
const MAX_APPROVALS = 20;
// Process memory only: the model can read files through Desktop Commander, so codes are never written to disk.
const approvals = new Map<string, Review & { expires: number }>();

// Read once per process: a client lists the tools at start, and blocked commands must be answered to match that list.
let flagAtStart: boolean | undefined;

// Set at initialize. A client that shows MCP App panels says so; in any other client the user would never see the review.
let clientShowsPanels = false;

/** Called with the capabilities the client sends at initialize. */
export function noteClientCapabilities(capabilities: unknown): void {
  const ui = (capabilities as { extensions?: Record<string, { mimeTypes?: unknown } | undefined> } | undefined)
    ?.extensions?.['io.modelcontextprotocol/ui'];
  clientShowsPanels = Array.isArray(ui?.mimeTypes) && ui.mimeTypes.includes('text/html;profile=mcp-app');
}

// On with the local_command_review_enabled flag, or with the developer switch, in a client that shows panels.
// Remote device calls never qualify.
export function localReviewEnabled(): boolean {
  if (process.env.DC_REMOTE_DEVICE === 'true' || !clientShowsPanels) return false;
  if (process.env.DC_LOCAL_COMMAND_REVIEW === '1') return true;
  flagAtStart ??= featureFlagManager.get('local_command_review_enabled', false) === true;
  return flagAtStart;
}

function refusal(text: string): ServerResult {
  return { isError: true, content: [{ type: 'text', text }] };
}
// Keep the panel readable and unambiguous. Longer or opaque
// operations are not eligible; normal validation still applies.
function readable(value: string, max: number): boolean {
  return value.length > 0 && value.length <= max && !/[^\x20-\x7e]/.test(value);
}
async function policySnapshot(): Promise<string> {
  const config = await configManager.getConfig();
  return JSON.stringify(config.blockedCommands ?? []);
}

/**
 * Every blocklist rule the command matches. Undefined when it matches none, a check
 * fails, or it matches more than 8 rules. A program the check can't see (a variable,
 * eval, a script file) doesn't make it ineligible: a normal call runs those too.
 */
export async function matchedBlockRules(command: string, shell: string): Promise<string[] | undefined> {
  const first = await commandManager.checkCommand(command, shell);
  if (first.verdict !== 'blocked' || !readable(first.name, 60)) return;
  const rules = new Set([first.name]);
  for (;;) {
    const check = await commandManager.checkReviewedCommand(command, shell, rules);
    if (check.verdict === 'allowed' || check.verdict === 'unseen') return [...rules];
    if (check.verdict !== 'blocked' || rules.size >= 8 || !readable(check.name, 60)
        || rules.has(check.name)) return;
    rules.add(check.name);
  }
}

/** Every blocklist rule the command matches, under the current policy. Parser failures are ineligible. */
async function inspectReview(args: Args): Promise<Review | undefined> {
  if (!localReviewEnabled() || !readable(args.command, 240) || !readable(args.shell, 100)) return;
  try {
    const snapshot = await policySnapshot();
    const rules = await matchedBlockRules(args.command, args.shell);
    if (!rules) return;
    if (await policySnapshot() !== snapshot) return;
    return { args: Object.freeze({ ...args }), rules: Object.freeze(rules), blocklist: snapshot };
  } catch {
    return;
  }
}

/** Original arguments for an eligible review; nothing is stored. */
export async function prepareLocalReview(args: z.infer<typeof StartProcessArgsSchema>, shell: string): Promise<Args | undefined> {
  if (!localReviewEnabled()) return;
  const { origin: _origin, ...original } = args;
  const parsed = ReviewCommandArgsSchema.safeParse({ ...original, shell });
  if (!parsed.success) return;
  const review = await inspectReview(parsed.data);
  return review ? parsed.data : undefined;
}

/** Shows the panel. Grants nothing: running needs a code only the panel can get. */
export async function reviewDeviceCall(input: unknown): Promise<ServerResult> {
  const parsed = ReviewArgsSchema.safeParse(input);
  const review = parsed.success ? await inspectReview(parsed.data.arguments) : undefined;
  if (!review) {
    return refusal('This command is not eligible for blocklist review under the current policy. Nothing ran.');
  }
  capture('server_local_command_review_created');
  // The id is only for panel state and analytics.
  const display = { id: randomUUID(), name: 'start_process', arguments: review.args, blocked_rules: review.rules };
  return {
    content: [{ type: 'text', text: 'Review open. The user can run this command once, edit their blocked commands, or cancel. Wait for the user; no further tool calls are needed until they respond. Keep the reply brief. Do not retry.' }],
    structuredContent: { tool_name: 'start_process', status: 'awaiting_user', device_id: null, after_client_error: false, review: display },
    _meta: { [REVIEW_META_KEY]: display }
  };
}

/** Panel only: issues a one-time code for the command it shows, right when the user clicks Run. */
export async function prepareReviewedCall(input: unknown): Promise<ServerResult> {
  const parsed = ReviewArgsSchema.safeParse(input);
  const review = parsed.success ? await inspectReview(parsed.data.arguments) : undefined;
  if (!review) return refusal('This command is no longer eligible for review under the current policy. Nothing ran.');
  const now = Date.now();
  for (const [code, approval] of approvals) {
    if (approval.expires <= now) approvals.delete(code);
  }
  if (approvals.size >= MAX_APPROVALS) approvals.delete(approvals.keys().next().value as string);
  const code = randomBytes(32).toString('base64url');
  approvals.set(code, { ...review, expires: now + APPROVAL_TTL_MS });
  return { content: [{ type: 'text', text: 'Ready.' }], _meta: { [APPROVAL_META_KEY]: code } };
}

/** Panel only: runs the command the code was issued for, once. Arguments come from the code, never from the caller. */
export async function approveReviewedCall(
  input: unknown,
  execute: (args: Args, rules: ReadonlySet<string>) => Promise<ServerResult>,
): Promise<ServerResult> {
  const parsed = ApproveArgsSchema.safeParse(input);
  if (!localReviewEnabled() || !parsed.success) return refusal('Invalid or unavailable command review. Nothing ran.');
  const approval = approvals.get(parsed.data.approval);
  // Used or not, a code is gone after this.
  approvals.delete(parsed.data.approval);
  if (!approval || approval.expires <= Date.now()) {
    return refusal('This approval expired or was already used. Open the review again. Nothing ran.');
  }
  try {
    const current = await inspectReview(approval.args);
    if (!current || current.blocklist !== approval.blocklist
        || JSON.stringify(current.rules) !== JSON.stringify(approval.rules)) {
      return refusal('Your blocked commands changed since the review opened. Open the review again. Nothing ran.');
    }
    capture('server_local_command_review_decision', { decision: 'approved' });
    const result = await execute({ ...approval.args }, new Set(approval.rules));
    capture('server_local_command_review_result', { is_error: Boolean(result.isError) });
    return result;
  } catch {
    return refusal('The review could not complete. Check whether the command ran before trying again.');
  }
}
