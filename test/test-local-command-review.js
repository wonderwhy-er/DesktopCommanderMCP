import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { configManager } from '../dist/config-manager.js';
import { startProcess, startReviewedProcess } from '../dist/tools/improved-process-tools.js';
import { REVIEW_TOOL, APPROVE_TOOL, REVIEW_RESOURCE_URI, REVIEW_META_KEY, reviewDeviceCall, approveReviewedCall } from '../dist/tools/local-command-review.js';
import { connectToServer, answerText, closeClient } from './helpers/mcp-client.js';
import { serverTransport } from './helpers/mcp-server.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { runIfMain, skip } from './helpers/run-if-main.js';
import { isTestHome, withEnv } from './helpers/test-env.js';

const args = { command: 'printf review-ok', timeout_ms: 1000, shell: '/bin/bash' };
const offersReview = result => answerText(result).includes('Call review_device_call');
const reviewInput = { arguments: args };
const approvalInput = { ...reviewInput, blocked_rules: ['printf'] };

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
    assert(blocked.isError && !offersReview(blocked));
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
      assert(first.isError && offersReview(first));
      assert(!answerText(first).includes('review_id'));
      const panel = await reviewDeviceCall(reviewInput);
      assert.equal(panel.structuredContent.status, 'awaiting_user');
      assert.deepEqual(panel._meta[REVIEW_META_KEY].blocked_rules, ['printf']);
      assert.equal(panel._meta[REVIEW_META_KEY].arguments.command, args.command);
      assert.equal(executions, 0);
      assert((await approveReviewedCall({ ...approvalInput, origin: 'ui' }, execute)).isError);
      assert((await approveReviewedCall({ ...approvalInput, blocked_rules: ['echo'] }, execute)).isError);
      assert((await approveReviewedCall({ arguments: { ...args, command: 'true' }, blocked_rules: ['printf'] }, execute)).isError);
      assert.equal(prompts, 0);
      assert((await approveReviewedCall(approvalInput, execute)).isError);
      assert.equal(prompts, 1);
      assert(lastPrompt.includes(args.command) && lastPrompt.includes('printf') && lastPrompt.includes(args.shell));
      assert.equal(executions, 0);
      // A repeated request does not carry approval from the previous call.
      assert((await approveReviewedCall(approvalInput, execute)).isError);
      assert.equal(prompts, 2);
      assert.equal(executions, 0);
      console.log('✓ every execution requires fresh native consent; forged arguments and incorrect rules refused');

      nativeDecision = 'Approve once';
      const result = await approveReviewedCall(approvalInput, execute);
      assert(!result.isError, answerText(result));
      assert(answerText(result).includes('review-ok'));
      assert.equal(executions, 1);
      assert((await startProcess(args)).isError);
      nativeDecision = 'Cancel';
      assert((await approveReviewedCall(approvalInput, execute)).isError);
      assert.equal(executions, 1);
      assert.deepEqual((await configManager.getConfig()).blockedCommands, ['printf', 'echo']);
      console.log('✓ simulated approval runs harmless command once; a repeated request needs fresh consent; policy unchanged');

      const combined = await reviewDeviceCall({ arguments: { ...args, command: 'printf review-ok; echo second' } });
      assert.deepEqual(combined._meta[REVIEW_META_KEY].blocked_rules, ['printf', 'echo']);
      assert(!offersReview(await startProcess({ ...args, command: "printf ok; bash -c 'echo )'" })));
      assert(!offersReview(await startProcess({ ...args, command: 'printf )' })));
      console.log('✓ all matched rules shown; parse failures do not get approvals');

      const previous = await reviewDeviceCall(reviewInput);
      const oldRules = previous.structuredContent.review.blocked_rules;
      await configManager.setValue('blockedCommands', ['echo']);
      assert((await approveReviewedCall({ ...reviewInput, blocked_rules: oldRules }, execute)).isError);
      assert.equal(executions, 1);
      console.log('✓ commands no longer matching policy are refused');
      await configManager.setValue('blockedCommands', ['printf', 'echo']);
      const client = await connectToServer('review-test-local', { ...process.env });
      try {
        const tools = (await client.listTools()).tools;
        const review = tools.find(t => t.name === REVIEW_TOOL);
        const approval = tools.find(t => t.name === APPROVE_TOOL);
        assert.equal(review._meta.ui.resourceUri, REVIEW_RESOURCE_URI);
        assert(review.inputSchema.properties.arguments);
        assert(!review.inputSchema.properties.review_id);
        assert.deepEqual(approval._meta.ui.visibility, ['app']);
        assert.equal(approval._meta['openai/visibility'], 'private');
        const blocked = await client.callTool({ name: 'start_process', arguments: args });
        assert(blocked.isError && offersReview(blocked));
        const panel = await client.callTool({ name: REVIEW_TOOL, arguments: reviewInput });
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
        // A second process can show the same original command without a
        // pending-state lookup, even when the first client is unavailable.
        const other = await connectToServer('review-test-separate-widget', { ...process.env });
        try {
          const otherPanel = await other.callTool({ name: REVIEW_TOOL, arguments: reviewInput });
          assert.deepEqual(otherPanel.structuredContent.review.arguments, panel.structuredContent.review.arguments);
          assert.deepEqual(otherPanel.structuredContent.review.blocked_rules, ['printf']);
          const badRules = await other.callTool({ name: APPROVE_TOOL, arguments: { ...approvalInput, blocked_rules: ['echo'] } });
          assert(badRules.isError && answerText(badRules).includes('Matched blocklist rules changed'));
        } finally { await closeClient(other); }
        const invalid = await client.callTool({ name: APPROVE_TOOL, arguments: { ...approvalInput, decision: 'approve' } });
        assert(invalid.isError);
        const forgedOrigin = await client.callTool({ name: 'start_process', arguments: { ...args, origin: 'ui', user_approved_override: true } });
        assert(forgedOrigin.isError);
        const remoteMarked = await client.callTool({ name: 'start_process', arguments: args, _meta: { remote: true } });
        assert(remoteMarked.isError && !offersReview(remoteMarked));
      } finally { await closeClient(client); }
      // Fresh MCP process after the original has exited. Mock only cancellation
      // of the native dialog in that isolated child; no command is executed.
      const preload = `import cp from 'node:child_process';
        import { syncBuiltinESMExports } from 'node:module';
        import os from 'node:os';
        import path from 'node:path';
        if (!path.basename(os.homedir()).startsWith('dc-test-home-')) throw new Error('test home required');
        const original = cp.execFile;
        cp.execFile = (file, argv, options, callback) => {
          if (file !== '/usr/bin/osascript') return original(file, argv, options, callback);
          queueMicrotask(() => callback(null, 'Cancel\\n', ''));
        };
        syncBuiltinESMExports();`;
      const observer = await connectToServer('review-test-model-history', { ...process.env });
      const fresh = new Client({ name: 'review-test-after-restart', version: '1.0.0' }, { capabilities: {} });
      try {
        await fresh.connect(serverTransport({ env: { ...process.env },
          nodeArgs: ['--import', 'data:text/javascript,' + encodeURIComponent(preload)] }), { timeout: 30_000 });
        const denied = await fresh.callTool({ name: APPROVE_TOOL, arguments: approvalInput });
        assert(denied.isError && answerText(denied).includes('Not approved in the macOS confirmation'), answerText(denied));
        const resultId = denied.structuredContent.review_result_id;
        assert(resultId);
        // The observer was already connected before the widget returned.
        // Its process-local history must not hide the freshly recorded result.
        const history = await observer.callTool({ name: 'get_recent_tool_calls', arguments: {
          toolName: APPROVE_TOOL, maxResults: 50
        }});
        assert(answerText(history).includes(resultId), answerText(history));
        assert(answerText(history).includes('Not approved in the macOS confirmation'));
        console.log('✓ model-side history recovers the exact widget-side result without repeating any execution');
      } finally {
        await closeClient(fresh);
        await closeClient(observer);
      }
      console.log('✓ after server restart, the old displayed operation reaches fresh native consent; cancellation is safe');
      console.log('✓ separate MCP processes can read and revalidate the same review; forged and remote-marked calls refused');
      const remote = await connectToServer('review-test-remote', { ...process.env, DC_REMOTE_DEVICE: 'true' });
      try {
        assert(!(await remote.listTools()).tools.some(t => t.name === REVIEW_TOOL || t.name === APPROVE_TOOL));
        const refusal = await remote.callTool({ name: 'start_process', arguments: args });
        assert(refusal.isError && !offersReview(refusal));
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
