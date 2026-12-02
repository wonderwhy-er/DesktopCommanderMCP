import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { randomUUID } from 'node:crypto';
import { configManager } from '../dist/config-manager.js';
import { startProcess, startReviewedProcess } from '../dist/tools/improved-process-tools.js';
import { REVIEW_TOOL, APPROVE_TOOL, REVIEW_RESOURCE_URI, REVIEW_META_KEY, reviewDeviceCall, approveReviewedCall } from '../dist/tools/local-command-review.js';
import { connectToServer, answerText, closeClient } from './helpers/mcp-client.js';
import { runIfMain, skip } from './helpers/run-if-main.js';
import { isTestHome, withEnv } from './helpers/test-env.js';

const args = { command: 'printf review-ok', timeout_ms: 1000, shell: '/bin/bash' };
const reviewId = result => /review_id ([0-9a-f-]{36})/.exec(answerText(result))?.[1];

export default async function runTests() {
  if (!isTestHome()) return skip('Run through the isolated test runner.');
  if (process.platform !== 'darwin') return skip('Native local command review prototype requires macOS.');
  const realExecFile = cp.execFile;
  let nativeDecision = 'Cancel';
  let prompts = 0;
  let lastPrompt = '';
  let executions = 0;
  const execute = async (stored, rules) => {
    executions++;
    assert.equal(stored.command, args.command);
    assert.equal(stored.shell, args.shell);
    assert.deepEqual([...rules], ['printf']);
    return startReviewedProcess(stored, rules);
  };
  await withEnv({ DC_LOCAL_COMMAND_REVIEW: undefined, DC_REMOTE_DEVICE: undefined }, async () => {
    await configManager.setValue('blockedCommands', ['printf', 'echo']);
    const blocked = await startProcess(args);
    assert(blocked.isError && !reviewId(blocked));
    const off = await connectToServer('review-test-off', { ...process.env });
    try {
      assert(!(await off.listTools()).tools.some(t => t.name === REVIEW_TOOL));
      assert(!(await off.listResources()).resources.some(r => r.uri === REVIEW_RESOURCE_URI));
    } finally { await closeClient(off); }
    console.log('✓ disabled by default');
    process.env.DC_LOCAL_COMMAND_REVIEW = '1';
    // Mock only native confirmation for unit tests. Do not invoke real UI
    // or treat any actual human's consent as obtained.
    cp.execFile = (file, argv, options, callback) => {
      if (file !== '/usr/bin/osascript') return realExecFile(file, argv, options, callback);
      prompts++;
      lastPrompt = argv.at(-1);
      queueMicrotask(() => callback(null, nativeDecision + '\n', ''));
    };
    syncBuiltinESMExports();
    try {
      const first = await startProcess(args);
      const id = reviewId(first);
      assert(first.isError && id);
      const panel = reviewDeviceCall({ review_id: id });
      assert.equal(panel.structuredContent.status, 'awaiting_user');
      assert.deepEqual(panel._meta[REVIEW_META_KEY].blocked_rules, ['printf']);
      assert.equal(panel._meta[REVIEW_META_KEY].arguments.command, args.command);
      assert.equal(executions, 0);
      assert((await approveReviewedCall({ review_id: randomUUID(), decision: 'approve' }, execute)).isError);
      assert((await approveReviewedCall({ review_id: id, decision: 'approve', command: 'echo different' }, execute)).isError);
      assert.equal(prompts, 0);
      assert((await approveReviewedCall({ review_id: id, decision: 'approve' }, execute)).isError);
      assert.equal(prompts, 1);
      assert(lastPrompt.includes(args.command) && lastPrompt.includes('printf') && lastPrompt.includes(args.shell));
      assert.equal(executions, 0);
      assert((await approveReviewedCall({ review_id: id, decision: 'approve' }, execute)).isError);
      assert.equal(prompts, 1);
      console.log('✓ no execution before native consent; unknown/modified/replayed review rejected');
      const cancelled = reviewId(await startProcess(args));
      assert(!(await approveReviewedCall({ review_id: cancelled, decision: 'cancel' }, execute)).isError);
      assert(reviewDeviceCall({ review_id: cancelled }).isError);
      assert.equal(prompts, 1);
      console.log('✓ cancel consumes pending review');
      nativeDecision = 'Approve once';
      const approved = reviewId(await startProcess(args));
      const result = await approveReviewedCall({ review_id: approved, decision: 'approve' }, execute);
      assert(!result.isError, answerText(result));
      assert(answerText(result).includes('review-ok'));
      assert.equal(executions, 1);
      assert((await startProcess(args)).isError);
      assert((await approveReviewedCall({ review_id: approved, decision: 'approve' }, execute)).isError);
      assert.deepEqual((await configManager.getConfig()).blockedCommands, ['printf', 'echo']);
      console.log('✓ simulated approval runs harmless command once and does not change policy');
      const combined = reviewId(await startProcess({ ...args, command: 'printf review-ok; echo second' }));
      assert.deepEqual(reviewDeviceCall({ review_id: combined })._meta[REVIEW_META_KEY].blocked_rules, ['printf', 'echo']);
      assert(!reviewId(await startProcess({ ...args, command: "printf ok; bash -c 'echo )'" })));
      assert(!reviewId(await startProcess({ ...args, command: 'printf )' })));
      console.log('✓ all matched rules shown; parse failures do not get approvals');
      const changed = reviewId(await startProcess(args));
      await configManager.setValue('blockedCommands', ['printf', 'echo', 'cat']);
      assert((await approveReviewedCall({ review_id: changed, decision: 'approve' }, execute)).isError);
      assert.equal(executions, 1);
      console.log('✓ policy changes invalidate approval');
      await configManager.setValue('blockedCommands', ['printf', 'echo']);
      const client = await connectToServer('review-test-local', { ...process.env });
      try {
        const tools = (await client.listTools()).tools;
        const review = tools.find(t => t.name === REVIEW_TOOL);
        const approval = tools.find(t => t.name === APPROVE_TOOL);
        assert.equal(review._meta.ui.resourceUri, REVIEW_RESOURCE_URI);
        assert.deepEqual(approval._meta.ui.visibility, ['app']);
        assert.equal(approval._meta['openai/visibility'], 'private');
        const blocked = await client.callTool({ name: 'start_process', arguments: args });
        assert(blocked.isError && reviewId(blocked));
        const panel = await client.callTool({ name: REVIEW_TOOL, arguments: { review_id: reviewId(blocked) } });
        assert.equal(panel._meta[REVIEW_META_KEY].arguments.command, args.command);
        const resource = await client.readResource({ uri: REVIEW_RESOURCE_URI });
        const html = resource.contents[0].text;
        assert(html.includes('Approve & Run once') && html.includes('Matched blocklist rules'));
        assert(html.includes('approve_reviewed_call') && html.includes('ui/initialize'));
        assert.equal(panel.structuredContent.review.arguments.command, args.command);
        assert.deepEqual(panel.structuredContent.review.blocked_rules, ['printf']);
        // Parse the inline JS without executing it.
        const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1];
        assert(script);
        new Function(script);
        const cancellation = await client.callTool({ name: APPROVE_TOOL, arguments: { review_id: reviewId(blocked), decision: 'cancel' } });
        assert(!cancellation.isError);
        const rejected = await client.callTool({ name: APPROVE_TOOL, arguments: { review_id: reviewId(blocked), decision: 'approve' } });
        assert(rejected.isError);
        const forgedOrigin = await client.callTool({ name: 'start_process', arguments: { ...args, origin: 'ui', user_approved_override: true } });
        assert(forgedOrigin.isError);
        const remoteMarked = await client.callTool({ name: 'start_process', arguments: args, _meta: { remote: true } });
        assert(remoteMarked.isError && !reviewId(remoteMarked));
      } finally { await closeClient(client); }
      console.log('✓ real MCP server lists UI tool and resource; rejects claimed approval and remote-marked calls');
      const remote = await connectToServer('review-test-remote', { ...process.env, DC_REMOTE_DEVICE: 'true' });
      try {
        assert(!(await remote.listTools()).tools.some(t => t.name === REVIEW_TOOL || t.name === APPROVE_TOOL));
        const refusal = await remote.callTool({ name: 'start_process', arguments: args });
        assert(refusal.isError && !reviewId(refusal));
      } finally { await closeClient(remote); }
      console.log('✓ remote device remains unchanged');
    } finally {
      cp.execFile = realExecFile;
      syncBuiltinESMExports();
    }
  });
  return true;
}
runIfMain(import.meta.url, runTests);
