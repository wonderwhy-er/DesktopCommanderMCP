import assert from 'node:assert/strict';
import { configManager } from '../dist/config-manager.js';
import { startProcess, startReviewedProcess } from '../dist/tools/improved-process-tools.js';
import { REVIEW_TOOL, APPROVE_TOOL, REVIEW_RESOURCE_URI, REVIEW_META_KEY, reviewDeviceCall, approveReviewedCall } from '../dist/tools/local-command-review.js';
import { connectToServer, answerText, closeClient } from './helpers/mcp-client.js';
import { serverTransport } from './helpers/mcp-server.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { runIfMain, skip } from './helpers/run-if-main.js';
import { isTestHome, withEnv } from './helpers/test-env.js';

const args = { command: 'printf review-ok', timeout_ms: 1000, shell: '/bin/bash' };
const offersReview = result => answerText(result).includes('Call review_device_call');
const reviewInput = { arguments: args };
const approvalInput = { ...reviewInput, blocked_rules: ['printf'] };

export default async function runTests() {
  if (!isTestHome()) return skip('Run through the isolated test runner.');
  if (process.platform !== 'darwin') return skip('Local command review prototype is currently scoped to macOS.');
  let hostDecision = false;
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
    // Internal unit tests simulate the trusted host confirmation callback.
    // The callback is not exposed as MCP tool input.
    const confirm = async message => {
      prompts++;
      lastPrompt = message;
      return hostDecision;
    };
    try {
      const first = await startProcess(args);
      assert(first.isError && offersReview(first));
      assert(!answerText(first).includes('review_id'));
      const panel = await reviewDeviceCall(reviewInput);
      assert.equal(panel.structuredContent.status, 'awaiting_user');
      assert.deepEqual(panel._meta[REVIEW_META_KEY].blocked_rules, ['printf']);
      assert.equal(panel._meta[REVIEW_META_KEY].arguments.command, args.command);
      assert.equal(executions, 0);
      assert((await approveReviewedCall({ ...approvalInput, origin: 'ui' }, execute, confirm)).isError);
      assert((await approveReviewedCall({ ...approvalInput, blocked_rules: ['echo'] }, execute, confirm)).isError);
      assert((await approveReviewedCall({ arguments: { ...args, command: 'true' }, blocked_rules: ['printf'] }, execute, confirm)).isError);
      assert.equal(prompts, 0);
      assert((await approveReviewedCall(approvalInput, execute)).isError);
      assert.equal(prompts, 0);
      assert((await approveReviewedCall(approvalInput, execute, confirm)).isError);
      assert.equal(prompts, 1);
      assert(lastPrompt.includes(args.command) && lastPrompt.includes('printf') && lastPrompt.includes(args.shell));
      assert.equal(executions, 0);
      // A repeated request does not carry approval from the previous call.
      assert((await approveReviewedCall(approvalInput, execute, confirm)).isError);
      assert.equal(prompts, 2);
      assert.equal(executions, 0);
      console.log('✓ every execution requires fresh chat consent; forged arguments and incorrect rules refused');

      hostDecision = true;
      const result = await approveReviewedCall(approvalInput, execute, confirm);
      assert(!result.isError, answerText(result));
      assert(answerText(result).includes('review-ok'));
      assert.equal(executions, 1);
      assert((await startProcess(args)).isError);
      hostDecision = false;
      assert((await approveReviewedCall(approvalInput, execute, confirm)).isError);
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
      assert((await approveReviewedCall({ ...reviewInput, blocked_rules: oldRules }, execute, confirm)).isError);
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
      // A real MCP round trip: a separate client acts as the host and
      // simulates user responses, while the tool takes no approval flag.
      const observer = await connectToServer('review-test-model-history', { ...process.env });
      const fresh = new Client({ name: 'review-test-after-restart', version: '1.0.0' },
        { capabilities: { elicitation: { form: {} } } });
      let response = { action: 'decline' };
      let requests = 0;
      fresh.setRequestHandler(ElicitRequestSchema, async request => {
        requests++;
        assert(request.params.message.includes(args.command));
        assert(request.params.message.includes(args.shell));
        assert(request.params.message.includes('printf'));
        assert.equal(request.params.requestedSchema.properties.approve.type, 'boolean');
        return response;
      });
      try {
        await fresh.connect(serverTransport({ env: { ...process.env } }), { timeout: 30_000 });
        const unsupported = await observer.callTool({ name: APPROVE_TOOL, arguments: approvalInput });
        assert(unsupported.isError && answerText(unsupported).includes('does not support in-chat confirmation'));
        assert.equal(requests, 0);
        const denied = await fresh.callTool({ name: APPROVE_TOOL, arguments: approvalInput });
        assert(denied.isError && answerText(denied).includes('Not approved in the chat confirmation'), answerText(denied));
        assert.equal(requests, 1);
        response = { action: 'accept', content: { approve: false } };
        assert((await fresh.callTool({ name: APPROVE_TOOL, arguments: approvalInput })).isError);
        response = { action: 'cancel' };
        assert((await fresh.callTool({ name: APPROVE_TOOL, arguments: approvalInput })).isError);
        response = { action: 'accept', content: { approve: true } };
        // This is a harmless printf fixture in an isolated test HOME;
        // the test host simulates consent, never a real user's decision.
        const result = await fresh.callTool({ name: APPROVE_TOOL, arguments: approvalInput });
        assert(!result.isError && answerText(result).includes('review-ok'), answerText(result));
        assert.equal(requests, 4);
        const resultId = result.structuredContent.review_result_id;
        assert(resultId);
        const history = await observer.callTool({ name: 'get_recent_tool_calls', arguments: {
          toolName: APPROVE_TOOL, maxResults: 50
        }});
        assert(answerText(history).includes(resultId), answerText(history));
        assert(answerText(history).includes('review-ok'));
        assert((await observer.callTool({ name: 'start_process', arguments: args })).isError);
        console.log('✓ host elicitation round-trip: unsupported, declined, false and cancelled requests refuse; approved harmless fixture returns output');
        console.log('✓ model-side history recovers exact widget-side result without repeating execution');
      } finally {
        await closeClient(fresh);
        await closeClient(observer);
      }
      console.log('✓ separate MCP processes can read and revalidate the same review; forged and remote-marked calls refused');
      const remote = await connectToServer('review-test-remote', { ...process.env, DC_REMOTE_DEVICE: 'true' });
      try {
        assert(!(await remote.listTools()).tools.some(t => t.name === REVIEW_TOOL || t.name === APPROVE_TOOL));
        const refusal = await remote.callTool({ name: 'start_process', arguments: args });
        assert(refusal.isError && !offersReview(refusal));
      } finally { await closeClient(remote); }
      console.log('✓ remote device remains unchanged');
    } finally {
      // Test runner owns isolated configuration and cleanup.
    }
  });
  return true;
}
runIfMain(import.meta.url, runTests);
