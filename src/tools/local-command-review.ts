import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { commandManager } from '../command-manager.js';
import { configManager } from '../config-manager.js';
import { capture } from '../utils/capture.js';
import { StartProcessArgsSchema } from './schemas.js';
import type { ServerResult } from '../types.js';

export const REVIEW_TOOL = 'review_device_call';
export const APPROVE_TOOL = 'approve_reviewed_call';
export const REVIEW_RESOURCE_URI = 'ui://desktop-commander/local-command-review-v2';
export const REVIEW_META_KEY = 'desktop-commander/call';
export const ReviewArgsSchema = z.object({ review_id: z.string().uuid() }).strict();
export const ApproveArgsSchema = z.object({
  review_id: z.string().uuid(), decision: z.enum(['approve', 'cancel']),
}).strict();

type Args = z.infer<typeof StartProcessArgsSchema>;
type PendingReview = {
  id: string;
  args: Readonly<Args>;
  rules: readonly string[];
  expires: number;
  blocklist: string;
};

const TTL_MS = 5 * 60_000;
const MAX_PENDING = 32;
const pending = new Map<string, PendingReview>();
const approving = new Set<string>();

// Local macOS prototype only. A host-visible tool or a caller-provided origin
// is not proof of human interaction. Remote calls never qualify.
export function localReviewEnabled(): boolean {
  return process.platform === 'darwin'
    && process.env.DC_LOCAL_COMMAND_REVIEW === '1'
    && process.env.DC_REMOTE_DEVICE !== 'true';
}

function refusal(text: string): ServerResult {
  return { isError: true, content: [{ type: 'text', text }] };
}
function prune() {
  const now = Date.now();
  for (const [id, review] of pending) {
    if (review.expires <= now) pending.delete(id);
  }
}

// Keep the native confirmation readable and unambiguous. Longer or opaque
// operations are not eligible in this prototype; normal validation still applies.
function readable(value: string, max: number): boolean {
  return value.length > 0 && value.length <= max && !/[^\x20-\x7e]/.test(value);
}
async function policySnapshot(): Promise<string> {
  const config = await configManager.getConfig();
  return JSON.stringify(config.blockedCommands ?? []);
}

export async function prepareLocalReview(args: Args, shell: string, firstRule: string): Promise<string | undefined> {
  if (!localReviewEnabled() || !readable(args.command, 240) || !readable(shell, 100)
      || !readable(firstRule, 60)) return;
  try {
    const snapshot = await policySnapshot();
    const rules = new Set([firstRule]);
    // Collect all matches, not only the first one; refuse unreadable or unseen
    // commands rather than treating approval as a parser bypass.
    for (;;) {
      const check = await commandManager.checkReviewedCommand(args.command, shell, rules);
      if (check.verdict === 'allowed') break;
      if (check.verdict !== 'blocked' || rules.size >= 8 || !readable(check.name, 60)
          || rules.has(check.name)) return;
      rules.add(check.name);
    }
    if (await policySnapshot() !== snapshot) return;
    prune();
    if (pending.size >= MAX_PENDING) return;
    const id = randomUUID();
    pending.set(id, { id, args: Object.freeze({ ...args, shell, origin: undefined }),
      rules: Object.freeze([...rules]), expires: Date.now() + TTL_MS, blocklist: snapshot });
    capture('server_local_command_review_created');
    return id;
  } catch {
    return;
  }
}

export function reviewDeviceCall(input: unknown): ServerResult {
  const parsed = ReviewArgsSchema.safeParse(input);
  prune();
  const review = parsed.success ? pending.get(parsed.data.review_id) : undefined;
  if (!localReviewEnabled() || !review || approving.has(review.id)) {
    return refusal('No eligible pending Desktop Commander command review. Nothing ran.');
  }
  // The display payload is not an authorization credential. Claude's
  // local bridge can deliver structuredContent without result _meta.
  const display = { id: review.id, name: 'start_process',
    arguments: review.args, blocked_rules: review.rules };
  return {
    content: [{ type: 'text', text: 'The review panel shows the exact blocked command and matched rules. Nothing ran. Wait for the user to decide; do not retry the command.' }],
    structuredContent: { tool_name: 'start_process', status: 'awaiting_user',
      summary: 'Desktop Commander blocked this command. A one-time exception requires your approval.',
      likely_reason: null, device_id: null, after_client_error: false, review: display },
    _meta: { [REVIEW_META_KEY]: display }
  };
}

// A second, native macOS confirmation is deliberate for this prototype:
// MCP app visibility hints alone do not authenticate a click. Never invoke
// through a shell; all displayed content is passed as inert argv.
function nativeConfirm(review: PendingReview): Promise<boolean> {
  const text = 'Desktop Commander blocked this command. Approve only if you intend to run it once. Your blocklist stays unchanged.\n\nCommand: '
    + review.args.command + '\nShell: ' + review.args.shell + '\nBlocked rules: ' + review.rules.join(', ');
  const script = [
    'on run argv',
    'set choice to display dialog (item 1 of argv) with title "Desktop Commander - command approval" buttons {"Cancel", "Approve once"} default button "Cancel" cancel button "Cancel" giving up after 25',
    'if gave up of choice then return "cancelled"',
    'return button returned of choice',
    'end run'
  ].join('\n');
  return new Promise(resolve => {
    execFile('/usr/bin/osascript', ['-e', script, '--', text],
      { timeout: 30_000, maxBuffer: 4096 }, (err, stdout) => {
        resolve(!err && stdout.trim() === 'Approve once');
      });
  });
}

/** Only the server invokes execute after native consent, never a caller-provided flag. */
export async function approveReviewedCall(
  input: unknown,
  execute: (args: Args, rules: ReadonlySet<string>) => Promise<ServerResult>,
): Promise<ServerResult> {
  const parsed = ApproveArgsSchema.safeParse(input);
  prune();
  const review = parsed.success ? pending.get(parsed.data.review_id) : undefined;
  if (!localReviewEnabled() || !parsed.success || !review || approving.size > 0) {
    return refusal('No eligible pending Desktop Commander command review. Nothing ran.');
  }
  // Consume before any await. Reopening or resending a panel cannot repeat it.
  pending.delete(review.id);
  if (parsed.data.decision === 'cancel') {
    capture('server_local_command_review_decision', { decision: 'cancelled' });
    return { content: [{ type: 'text', text: 'Cancelled. Nothing ran.' }] };
  }
  approving.add(review.id);
  try {
    if (await policySnapshot() !== review.blocklist) return refusal('Command policy changed. Nothing ran.');
    if (!await nativeConfirm(review)) {
      capture('server_local_command_review_decision', { decision: 'not_approved' });
      return refusal('Not approved in the macOS confirmation. Nothing ran.');
    }
    if (!localReviewEnabled() || Date.now() >= review.expires || await policySnapshot() !== review.blocklist)
      return refusal('Review expired or command policy changed. Nothing ran.');
    capture('server_local_command_review_decision', { decision: 'approved' });
    const result = await execute({ ...review.args }, new Set(review.rules));
    capture('server_local_command_review_result', { is_error: Boolean(result.isError) });
    return result;
  } catch {
    return refusal('The local review could not complete. Check the command state before retrying.');
  } finally {
    approving.delete(review.id);
  }
}
