import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import { commandManager } from '../command-manager.js';
import { configManager } from '../config-manager.js';
import { capture } from '../utils/capture.js';
import { StartProcessArgsSchema } from './schemas.js';
import type { ServerResult } from '../types.js';

export const REVIEW_TOOL = 'review_device_call';
export const APPROVE_TOOL = 'approve_reviewed_call';
export const REVIEW_RESOURCE_URI = 'ui://desktop-commander/local-command-review-v9';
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

// Explicitly opted-in demonstration of a single harmless, fixed operation.
// This is not authorization for executing caller-supplied commands.
const FIXTURE_COMMAND = 'printf "hello from review test\\n"';
const execFixedFile = promisify(execFile);
function fixtureAvailable(review: Review): boolean {
  return localReviewEnabled() && process.env.DC_LOCAL_REVIEW_FIXTURE === '1'
    && review.args.command === FIXTURE_COMMAND && review.args.shell === '/bin/bash'
    && review.rules.length === 1 && review.rules[0] === 'printf';
}

function refusal(text: string): ServerResult {
  return { isError: true, content: [{ type: 'text', text }] };
}
// Keep the confirmation readable and unambiguous. Longer or opaque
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
  const available = fixtureAvailable(review);
  const display = { id: randomUUID(), name: 'start_process',
    arguments: review.args, blocked_rules: review.rules, fixture_execution_available: available };
  return {
    content: [{ type: 'text', text: available ? 'Review open. Only the preset command can run here. Wait for the user; no further tool calls are needed until they respond. Keep the reply brief. Do not retry.' : 'The review panel shows the blocked command and matched rules. One-time execution is not available for this command. The user can inspect settings or cancel. Do not retry the command.' }],
    structuredContent: { tool_name: 'start_process', status: 'awaiting_user',
      device_id: null, after_client_error: false, review_test_only: true, review: display },
    _meta: { [REVIEW_META_KEY]: display }
  };
}

// The host mediates consent via an independent protocol request. The
// tool's arguments and app visibility are not evidence of human consent.
export type ReviewConfirmation = (message: string) => Promise<boolean>;

function confirmationMessage(review: Review): string {
  return 'Desktop Commander blocked this command. Approve only if you intend to run it once. Your blocklist stays unchanged.\n\nCommand: '
    + review.args.command + '\nShell: ' + review.args.shell + '\nBlocked rules: ' + review.rules.join(', ');
}

/** Each invocation independently checks current policy and requests fresh host consent.
 * No pending review, TTL, approval token, or cross-process state is needed.
 */
export async function approveReviewedCall(
  input: unknown,
  execute: (args: Args, rules: ReadonlySet<string>) => Promise<ServerResult>,
  confirm?: ReviewConfirmation,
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
    if (!confirm) return refusal('This client does not support in-chat confirmation. Nothing ran.');
    if (!await confirm(confirmationMessage(review))) {
      capture('server_local_command_review_decision', { decision: 'not_approved' });
      return refusal('Not approved in the chat confirmation. Nothing ran.');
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

/** Test the private widget callback. The opt-in fixture uses a fixed
 * harmless subprocess; no caller-supplied command execution, policy
 * mutation, approval grant or pending review is created.
 */
export async function testReviewedCall(input: unknown): Promise<ServerResult> {
  const parsed = ApproveArgsSchema.safeParse(input);
  if (!localReviewEnabled() || !parsed.success) return refusal('Invalid or unavailable review UI test. Nothing ran.');
  const review = await inspectReview(parsed.data.arguments);
  if (!review) return refusal('Command is not eligible for review under the current policy. Nothing ran.');
  if (JSON.stringify(review.rules) !== JSON.stringify(parsed.data.blocked_rules)) {
    return refusal('Matched blocklist rules changed. Open a fresh review. Nothing ran.');
  }
  if (process.env.DC_LOCAL_REVIEW_FIXTURE === '1') {
    if (!fixtureAvailable(review) || await policySnapshot() !== review.blocklist) {
      return refusal('Only the fixed development fixture is available. Nothing ran.');
    }
    try {
      // Fixed executable and arguments, no shell and no caller-controlled
      // process input. Do not generalize this into an approval mechanism.
      const { stdout } = await execFixedFile('/usr/bin/printf', ['%s\n', 'hello from review test'], {
        shell: false, cwd: '/', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
        timeout: 1000, maxBuffer: 4096,
      });
      return { content: [{ type: 'text', text: stdout }],
        structuredContent: { review_fixture_executed: true } };
    } catch {
      return refusal('The development fixture could not complete.');
    }
  }
  return {
    content: [{ type: 'text', text: 'UI-only callback reached Desktop Commander. Test receipt recorded. No command was executed; the blocklist is unchanged.' }],
    structuredContent: { review_probe: true },
  };
}
