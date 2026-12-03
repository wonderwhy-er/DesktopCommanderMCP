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
export const REVIEW_RESOURCE_URI = 'ui://desktop-commander/local-command-review-v3';
export const REVIEW_META_KEY = 'desktop-commander/call';
// The widget carries the exact command and resolved shell, not a credential.
const ReviewCommandArgsSchema = StartProcessArgsSchema.omit({ origin: true })
  .extend({ shell: z.string().min(1) }).strict();
export const ReviewArgsSchema = z.object({ arguments: ReviewCommandArgsSchema }).strict();
export const ApproveArgsSchema = ReviewArgsSchema.extend({
  blocked_rules: z.array(z.string()).min(1).max(8),
}).strict();

type Args = z.infer<typeof ReviewCommandArgsSchema>;
type Review = {
  args: Readonly<Args>;
  rules: readonly string[];
  blocklist: string;
};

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
// Keep the native confirmation readable and unambiguous. Longer or opaque
// operations are not eligible in this prototype; normal validation still applies.
function readable(value: string, max: number): boolean {
  return value.length > 0 && value.length <= max && !/[^\x20-\x7e]/.test(value);
}
async function policySnapshot(): Promise<string> {
  const config = await configManager.getConfig();
  return JSON.stringify(config.blockedCommands ?? []);
}

/** Stateless inspection. A review payload is a display object, not authorization. */
async function inspectReview(args: Args): Promise<Review | undefined> {
  if (!localReviewEnabled() || !readable(args.command, 240) || !readable(args.shell, 100)) return;
  try {
    const snapshot = await policySnapshot();
    const first = await commandManager.checkCommand(args.command, args.shell);
    if (first.verdict !== 'blocked' || !readable(first.name, 60)) return;
    const rules = new Set([first.name]);
    // Collect every matched rule. Parser failures and unseen commands are ineligible.
    for (;;) {
      const check = await commandManager.checkReviewedCommand(args.command, args.shell, rules);
      if (check.verdict === 'allowed') break;
      if (check.verdict !== 'blocked' || rules.size >= 8 || !readable(check.name, 60)
          || rules.has(check.name)) return;
      rules.add(check.name);
    }
    if (await policySnapshot() !== snapshot) return;
    return { args: Object.freeze({ ...args }), rules: Object.freeze([...rules]), blocklist: snapshot };
  } catch {
    return;
  }
}

/** Return original arguments for an eligible review; nothing is stored. */
export async function prepareLocalReview(args: z.infer<typeof StartProcessArgsSchema>, shell: string): Promise<Args | undefined> {
  if (!localReviewEnabled()) return;
  const { origin: _origin, ...original } = args;
  const parsed = ReviewCommandArgsSchema.safeParse({ ...original, shell });
  if (!parsed.success) return;
  const review = await inspectReview(parsed.data);
  return review ? parsed.data : undefined;
}

export async function reviewDeviceCall(input: unknown): Promise<ServerResult> {
  const parsed = ReviewArgsSchema.safeParse(input);
  const review = parsed.success ? await inspectReview(parsed.data.arguments) : undefined;
  if (!review) {
    return refusal('This command is not eligible for local blocklist review under the current policy. Nothing ran.');
  }
  capture('server_local_command_review_created');
  // The random ID is only a widget presentation/analytics identifier.
  // It is not stored, sent to the approval tool, or used for authorization.
  const display = { id: randomUUID(), name: 'start_process',
    arguments: review.args, blocked_rules: review.rules };
  return {
    content: [{ type: 'text', text: 'The review panel shows the exact blocked command and matched rules. Nothing ran. Wait for the user to decide; do not retry the command.' }],
    structuredContent: { tool_name: 'start_process', status: 'awaiting_user',
      device_id: null, after_client_error: false, review: display },
    _meta: { [REVIEW_META_KEY]: display }
  };
}

// A second, native macOS confirmation is deliberate for this prototype:
// MCP app visibility hints alone do not authenticate a click. Never invoke
// through a shell; all displayed content is passed as inert argv.
function nativeConfirm(review: Review): Promise<boolean> {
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

/** Each invocation independently checks current policy and obtains fresh native consent.
 * No pending review, TTL, approval token, or cross-process state is needed.
 */
export async function approveReviewedCall(
  input: unknown,
  execute: (args: Args, rules: ReadonlySet<string>) => Promise<ServerResult>,
): Promise<ServerResult> {
  const parsed = ApproveArgsSchema.safeParse(input);
  if (!localReviewEnabled() || !parsed.success) {
    return refusal('Invalid or unavailable local command review. Nothing ran.');
  }
  try {
    const review = await inspectReview(parsed.data.arguments);
    if (!review) return refusal('This command is no longer eligible for review under the current policy. Nothing ran.');
    // The widget's displayed rules are only an expectation, never authority.
    // If they differ, show a fresh review rather than silently widening it.
    if (JSON.stringify(review.rules) !== JSON.stringify(parsed.data.blocked_rules)) {
      return refusal('Matched blocklist rules changed. Open a fresh review. Nothing ran.');
    }
    if (!await nativeConfirm(review)) {
      capture('server_local_command_review_decision', { decision: 'not_approved' });
      return refusal('Not approved in the macOS confirmation. Nothing ran.');
    }
    if (!localReviewEnabled() || await policySnapshot() !== review.blocklist) {
      return refusal('Command policy changed. Nothing ran.');
    }
    capture('server_local_command_review_decision', { decision: 'approved' });
    const result = await execute({ ...review.args }, new Set(review.rules));
    capture('server_local_command_review_result', { is_error: Boolean(result.isError) });
    return result;
  } catch {
    return refusal('The local review could not complete. Check the command state before retrying.');
  }
}
