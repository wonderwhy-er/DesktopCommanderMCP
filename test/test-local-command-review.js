import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CONFIG_FILE } from '../dist/config.js';
import { configManager } from '../dist/config-manager.js';
import { commandManager } from '../dist/command-manager.js';
import { startProcess, startReviewedProcess } from '../dist/tools/improved-process-tools.js';
import {
  REVIEW_TOOL, PREPARE_TOOL, APPROVE_TOOL, REVIEW_RESOURCE_URI, REVIEW_META_KEY, APPROVAL_META_KEY,
  reviewDeviceCall, prepareReviewedCall, approveReviewedCall, noteClientCapabilities,
} from '../dist/tools/local-command-review.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { connectToServer, answerText, closeClient } from './helpers/mcp-client.js';
import { serverTransport } from './helpers/mcp-server.js';
import { runIfMain, skip } from './helpers/run-if-main.js';
import { isTestHome, withEnv } from './helpers/test-env.js';

const windows = process.platform === 'win32';
const primary = windows ? 'write-output' : 'printf';
const secondary = windows ? 'write-host' : 'echo';
const policy = [primary, secondary];
const args = {
  command: windows ? 'Write-Output review-ok' : 'printf review-ok',
  timeout_ms: windows ? 10_000 : 1000,
  shell: windows ? 'powershell.exe' : '/bin/bash',
};
const combinedCommand = windows ? 'Write-Output review-ok; Write-Host second' : 'printf review-ok; echo second';
const malformed = windows ? 'Write-Output (' : 'printf )';
const nestedMalformed = windows ? "Write-Output ok; sh -c 'echo )'" : "printf ok; bash -c 'echo )'";
const offersReview = result => answerText(result).includes('Call review_device_call');
const reviewInput = { arguments: args };
const codeOf = result => result._meta?.[APPROVAL_META_KEY];
// What Claude Desktop, claude.ai and ChatGPT send at initialize: they show MCP App panels.
const PANEL_CAPABILITIES = { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } };

async function connectPanelClient(name, env) {
  const client = new Client({ name, version: '1.0.0' }, { capabilities: PANEL_CAPABILITIES });
  await client.connect(serverTransport({ env }), { timeout: 30_000 });
  return client;
}

export default async function runTests() {
  if (!isTestHome()) return skip('Run through the isolated test runner.');
  console.log('Command review platform: ' + process.platform + ', shell: ' + args.shell);
  noteClientCapabilities(PANEL_CAPABILITIES);
  const reviewScript = path.join(os.homedir(), 'review-script.sh');
  if (!windows) fs.writeFileSync(reviewScript, 'printf review-ok\n');
  let executions = 0;
  const execute = async (stored, rules) => {
    executions++;
    assert.equal(stored.command, args.command);
    assert.equal(stored.shell, args.shell);
    assert.deepEqual([...rules], [primary]);
    return startReviewedProcess(stored, rules);
  };
  await withEnv({ DC_LOCAL_COMMAND_REVIEW: undefined, DC_REMOTE_DEVICE: undefined }, async () => {
    await configManager.setValue('blockedCommands', policy);
    const blocked = await startProcess(args);
    assert(blocked.isError && !offersReview(blocked));
    const off = await connectToServer('review-test-off', { ...process.env });
    try {
      assert(!(await off.listTools()).tools.some(t => t.name === REVIEW_TOOL));
      assert(!(await off.listResources()).resources.some(r => r.uri === REVIEW_RESOURCE_URI));
    } finally { await closeClient(off); }
    console.log('✓ disabled by default');

    // The server starts from its saved flags, as it does after the flag is turned on.
    const savedFlags = path.join(path.dirname(CONFIG_FILE), 'feature-flags.json');
    fs.writeFileSync(savedFlags, JSON.stringify({ version: '1', flags: { local_command_review_enabled: true } }));
    const flagged = await connectPanelClient('review-test-flag', { ...process.env });
    const noPanels = await connectToServer('review-test-no-panels', { ...process.env });
    try {
      assert((await flagged.listTools()).tools.some(t => t.name === REVIEW_TOOL));
      assert(offersReview(await flagged.callTool({ name: 'start_process', arguments: args })));
      assert(!(await noPanels.listTools()).tools.some(t => [REVIEW_TOOL, PREPARE_TOOL, APPROVE_TOOL].includes(t.name)));
      const plain = await noPanels.callTool({ name: 'start_process', arguments: args });
      assert(plain.isError && !offersReview(plain));
      assert((await noPanels.callTool({ name: REVIEW_TOOL, arguments: reviewInput })).isError);
    } finally {
      await closeClient(flagged);
      await closeClient(noPanels);
      fs.rmSync(savedFlags);
    }
    console.log('✓ the local_command_review_enabled flag turns it on without the developer switch, only in clients that show panels');
    process.env.DC_LOCAL_COMMAND_REVIEW = '1';

    const first = await startProcess(args);
    assert(first.isError && offersReview(first));
    const panel = await reviewDeviceCall(reviewInput);
    assert.equal(panel.structuredContent.status, 'awaiting_user');
    assert.deepEqual(panel._meta[REVIEW_META_KEY].blocked_rules, [primary]);
    assert.equal(codeOf(panel), undefined);
    assert.equal(executions, 0);
    console.log('✓ opening the review grants nothing');

    assert((await approveReviewedCall({ approval: 'x'.repeat(43) }, execute)).isError);
    assert((await approveReviewedCall({ arguments: args }, execute)).isError);
    assert.equal(executions, 0);
    const prepared = await prepareReviewedCall(reviewInput);
    const code = codeOf(prepared);
    assert(typeof code === 'string' && code.length >= 32);
    assert(!answerText(prepared).includes(code) && !JSON.stringify(prepared.structuredContent ?? {}).includes(code));
    const result = await approveReviewedCall({ approval: code }, execute);
    assert(!result.isError, answerText(result));
    assert(answerText(result).includes('review-ok'));
    assert.equal(executions, 1);
    assert((await approveReviewedCall({ approval: code }, execute)).isError);
    assert.equal(executions, 1);
    assert((await startProcess(args)).isError);
    assert.deepEqual((await configManager.getConfig()).blockedCommands, policy);
    console.log('✓ a code runs the command once and only once; guessed codes refused; policy unchanged');

    await checkExpiredApproval(execute);
    assert.equal(executions, 1);

    const combined = await reviewDeviceCall({ arguments: { ...args, command: combinedCommand } });
    assert.deepEqual(combined._meta[REVIEW_META_KEY].blocked_rules, policy);
    await checkMalformedReviews();
    console.log('✓ all matched rules shown; parse failures do not get approvals');

    if (!windows) await checkPosixReviewCommands(reviewScript);
    else console.log('POSIX-specific variable and script fixtures run only on POSIX.');

    const stale = codeOf(await prepareReviewedCall(reviewInput));
    await configManager.setValue('blockedCommands', [...policy, 'dc-review-unused-marker']);
    assert((await approveReviewedCall({ approval: stale }, execute)).isError);
    assert.equal(executions, 1);
    await configManager.setValue('blockedCommands', policy);
    console.log('✓ a policy change between prepare and run refuses the run');

    const client = await connectPanelClient('review-test-local', { ...process.env });
    const observer = await connectPanelClient('review-test-other-process', { ...process.env });
    try {
      const tools = (await client.listTools()).tools;
      const review = tools.find(t => t.name === REVIEW_TOOL);
      assert.equal(review._meta.ui.resourceUri, REVIEW_RESOURCE_URI);
      for (const name of [PREPARE_TOOL, APPROVE_TOOL]) {
        const tool = tools.find(t => t.name === name);
        assert.deepEqual(tool._meta.ui.visibility, ['app']);
        assert.equal(tool._meta['openai/visibility'], 'private');
      }
      const panel = await client.callTool({ name: REVIEW_TOOL, arguments: reviewInput });
      assert.equal(panel._meta[REVIEW_META_KEY].arguments.command, args.command);
      const html = (await client.readResource({ uri: REVIEW_RESOURCE_URI })).contents[0].text;
      assert(html.includes('Allow once & Run') && html.includes('prepare_reviewed_call') && html.includes('approve_reviewed_call'));
      const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1];
      assert(script);
      new Function(script);

      // A code is valid only in the process that issued it.
      const foreign = codeOf(await observer.callTool({ name: PREPARE_TOOL, arguments: reviewInput }));
      assert((await client.callTool({ name: APPROVE_TOOL, arguments: { approval: foreign } })).isError);

      const code = codeOf(await client.callTool({ name: PREPARE_TOOL, arguments: reviewInput }));
      const ran = await client.callTool({ name: APPROVE_TOOL, arguments: { approval: code } });
      assert(!ran.isError && ran.structuredContent.review_executed === true, answerText(ran));
      assert(answerText(ran).includes('review-ok'));
      const history = await client.callTool({ name: 'get_recent_tool_calls', arguments: { toolName: APPROVE_TOOL, maxResults: 50 } });
      assert(answerText(history).includes(args.command) && !answerText(history).includes(code), answerText(history));
      assert((await client.callTool({ name: APPROVE_TOOL, arguments: { approval: code } })).isError);
      assert((await client.callTool({ name: 'start_process', arguments: { ...args, origin: 'ui' } })).isError);
      const remoteMarked = await client.callTool({ name: 'start_process', arguments: args, _meta: { remote: true } });
      assert(remoteMarked.isError && !offersReview(remoteMarked));
      // Only the remote-device wrapper's server honors the server's run-once mark.
      assert((await client.callTool({ name: 'start_process', arguments: args, _meta: { remote: true, review_once: true } })).isError);
      console.log('✓ MCP flow runs once; codes do not cross processes or reach history; forged and remote-marked calls refused');
    } finally {
      await closeClient(client);
      await closeClient(observer);
    }

    const remote = await connectToServer('review-test-remote', { ...process.env, DC_REMOTE_DEVICE: 'true' });
    try {
      assert(!(await remote.listTools()).tools.some(t => [REVIEW_TOOL, PREPARE_TOOL, APPROVE_TOOL].includes(t.name)));
      const refusal = await remote.callTool({ name: 'start_process', arguments: args });
      assert(refusal.isError && !offersReview(refusal));
      const marked = { remote: true, review_once: true };
      const once = await remote.callTool({ name: 'start_process', arguments: args, _meta: marked });
      assert(!once.isError && answerText(once).includes('review-ok'), answerText(once));
      assert((await remote.callTool({ name: 'start_process', arguments: args, _meta: { remote: true } })).isError);
      const invalid = { ...args, command: windows ? nestedMalformed : malformed };
      assert((await remote.callTool({ name: 'start_process', arguments: invalid, _meta: marked })).isError);
      if (!windows) await checkPosixRemoteHidden(remote, marked);
      assert.deepEqual((await configManager.getConfig()).blockedCommands, policy);
    } finally { await closeClient(remote); }
    console.log('✓ remote device: no local review; a server run-once mark runs the command once, parse failures stay refused');
    if (!windows) await checkPosixRemoteScript(reviewScript);
  });
  return true;
}
// Expiry is local to this process. Restore the clock even if an assertion fails.
async function checkExpiredApproval(execute) {
  const expired = codeOf(await prepareReviewedCall(reviewInput));
  assert(typeof expired === 'string');
  const realNow = Date.now;
  const future = realNow() + 60_001;
  try {
    Date.now = () => future;
    const denied = await approveReviewedCall({ approval: expired }, execute);
    assert(denied.isError && answerText(denied).includes('expired'));
  } finally {
    Date.now = realNow;
  }
  // With the real clock restored, an expired code must still be unusable.
  assert((await approveReviewedCall({ approval: expired }, execute)).isError);
  console.log('✓ expired approval is consumed without execution');
}

async function assertNotReviewable(command) {
  const input = { arguments: { ...args, command } };
  const review = await reviewDeviceCall(input);
  assert(review.isError && codeOf(review) === undefined);
  const prepared = await prepareReviewedCall(input);
  assert(prepared.isError && codeOf(prepared) === undefined);
}

async function checkMalformedReviews() {
  // A nested POSIX parse failure must remain ineligible after a matched rule.
  const nestedCheck = await commandManager.checkReviewedCommand(nestedMalformed, args.shell, new Set([primary]));
  assert.equal(nestedCheck.verdict, 'failed', JSON.stringify(nestedCheck));
  await assertNotReviewable(nestedMalformed);
  const nestedRefusal = await startProcess({ ...args, command: nestedMalformed });
  assert(nestedRefusal.isError && !offersReview(nestedRefusal), answerText(nestedRefusal));

  // Native PowerShell syntax errors are intentionally left for PowerShell
  // itself; a failed POSIX parse is denied by the validator.
  const reading = await commandManager.readCommands(malformed, args.shell);
  assert.notEqual(reading.parseError, undefined);
  const syntax = await commandManager.checkCommand(malformed, args.shell);
  assert.equal(syntax.verdict, windows ? 'allowed' : 'failed', JSON.stringify(syntax));
  await assertNotReviewable(malformed);
  if (!windows) {
    const refusal = await startProcess({ ...args, command: malformed });
    assert(refusal.isError && !offersReview(refusal), answerText(refusal));
  }
}

// Keep the POSIX fixtures and their assertions without imposing Bash commands on Windows.
function quotePosixPath(file) {
  return "'" + file.replaceAll("'", "'\\''") + "'";
}

async function checkPosixReviewCommands(reviewScript) {
  // A program the check can't see ($t) runs in a normal call, so it doesn't stop a review either.
  const hiddenArgs = { ...args, command: 'printf review-ok; t=true; $t' };
  const hidden = await reviewDeviceCall({ arguments: hiddenArgs });
  assert.deepEqual(hidden._meta[REVIEW_META_KEY].blocked_rules, ['printf']);
  const hiddenRun = await startReviewedProcess(hiddenArgs, new Set(['printf']));
  assert(!hiddenRun.isError && answerText(hiddenRun).includes('review-ok'), answerText(hiddenRun));
  assert(answerText(hiddenRun).includes('could not check the program this command runs ($t)'), answerText(hiddenRun));
  assert((await startReviewedProcess({ ...args, command: 'printf ok; echo second; t=true; $t' }, new Set(['printf']))).isError);
  console.log('✓ a command with a program the check cannot see is eligible and runs with the usual note; other rules still refuse it');

  // The approved program itself runs what the check can't see, as sudo does in sudo bash install.sh.
  // The script's printf isn't in the command text, so the blocklist doesn't see it, as in a normal call.
  await configManager.setValue('blockedCommands', ['printf', 'echo', 'nice']);
  try {
    for (const [command, note] of [
      [`nice bash ${quotePosixPath(reviewScript)}`, `could not check the commands in ${reviewScript}`],
      [`t=bash; nice $t ${quotePosixPath(reviewScript)}`, 'could not check the program this command runs ($t)'],
    ]) {
      const wrapped = { ...args, command };
      const review = await reviewDeviceCall({ arguments: wrapped });
      assert.deepEqual(review._meta?.[REVIEW_META_KEY]?.blocked_rules, ['nice'], answerText(review));
      const run = await startReviewedProcess(wrapped, new Set(['nice']));
      assert(!run.isError && answerText(run).includes('review-ok'), answerText(run));
      assert(answerText(run).includes(note), answerText(run));
    }
    assert((await startReviewedProcess({ ...args, command: `nice bash ${quotePosixPath(reviewScript)}; echo second` }, new Set(['nice']))).isError);
  } finally {
    await configManager.setValue('blockedCommands', ['printf', 'echo']);
  }
  console.log('✓ an approved program that runs a script or a variable runs once with the usual note; other rules still refuse it');
}

async function checkPosixRemoteHidden(remote, marked) {
  const hiddenCommand = { ...args, command: 'printf review-ok; t=true; $t' };
  const hiddenOnce = await remote.callTool({ name: 'start_process', arguments: hiddenCommand, _meta: marked });
  assert(!hiddenOnce.isError && answerText(hiddenOnce).includes('review-ok'), answerText(hiddenOnce));
  assert((await remote.callTool({ name: 'start_process', arguments: hiddenCommand, _meta: { remote: true } })).isError);
  console.log('✓ remote device: a command with an unseen part runs only with a server run-once mark');
}

async function checkPosixRemoteScript(reviewScript) {
  let remoteScript;
  try {
    await configManager.setValue('blockedCommands', ['printf', 'echo', 'nice']);
    remoteScript = await connectToServer('review-test-remote-script', { ...process.env, DC_REMOTE_DEVICE: 'true' });
    const wrapped = { ...args, command: `nice bash ${quotePosixPath(reviewScript)}` };
    const once = await remoteScript.callTool({ name: 'start_process', arguments: wrapped, _meta: { remote: true, review_once: true } });
    assert(!once.isError && answerText(once).includes('review-ok'), answerText(once));
    assert(answerText(once).includes(`could not check the commands in ${reviewScript}`), answerText(once));
    assert((await remoteScript.callTool({ name: 'start_process', arguments: wrapped, _meta: { remote: true } })).isError);
  } finally {
    await closeClient(remoteScript);
    await configManager.setValue('blockedCommands', ['printf', 'echo']);
  }
  console.log('✓ remote device: a server run-once mark runs a script that the approved program runs');
}

runIfMain(import.meta.url, runTests);
