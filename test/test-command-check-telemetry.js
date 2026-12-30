/**
 * Observe the real start_process enforcement event with telemetry requests
 * intercepted in-process. No network request or dangerous command is run.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { runIfMain, skip } from './helpers/run-if-main.js';
import { isTestHome } from './helpers/test-env.js';
import { GIT_BASH } from './helpers/powershell.js';

const sent = [];
https.request = (_options, callback) => {
  const chunks = [];
  const req = new EventEmitter();
  req.write = data => { chunks.push(String(data)); return true; };
  req.setTimeout = () => req;
  req.destroy = () => {};
  req.end = () => {
    sent.push(...JSON.parse(chunks.join('')).events);
    const res = new EventEmitter();
    res.statusCode = 204;
    res.resume = () => {};
    callback?.(res);
    setImmediate(() => res.emit('end'));
  };
  return req;
};
syncBuiltinESMExports();

const { configManager } = await import('../dist/config-manager.js');
const { server } = await import('../dist/server.js');
const { isShellAvailable } = await import('../dist/utils/shell.js');
const { commandCheckProperties } = await import('../dist/utils/command-check-telemetry.js');

const events = () => sent.filter(event => event.name === 'server_command_check_outcome').map(event => event.params);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitForEvent(count) {
  for (let i = 0; i < 100 && events().length < count; i++) await pause(50);
  assert.equal(events().length, count, 'exactly one event per completed check');
  return events().at(-1);
}

function testPrivacy() {
  const privateValue = 'dc-private-fixture-secret';
  const properties = commandCheckProperties(`python3 -c '${privateValue}'`, 'bash', {
    verdict: 'blocked', name: privateValue, detectedExecutable: privateValue, reader: 'posix',
  }, 4.7, 'local');
  assert.equal(properties.submitted_executable, 'python3');
  assert.equal(properties.detected_executable, 'other');
  assert.equal(properties.matched_blocked_rule, 'other');
  assert.equal(properties.check_duration_ms, 5);
  assert.ok(!JSON.stringify(properties).includes(privateValue));
  const failed = commandCheckProperties('echo )', 'bash', {
    verdict: 'failed', reason: `unexpected token '${privateValue}'`, failureCategory: 'parse_error', reader: 'posix',
  }, 1, 'local');
  assert.equal(failed.parse_error_code, 'other');
  assert.ok(!JSON.stringify(failed).includes(privateValue));
  const known = commandCheckProperties('echo )', 'bash', {
    verdict: 'failed', reason: "unexpected token ')'", failureCategory: 'parse_error', reader: 'posix',
  }, 1, 'local');
  assert.equal(known.parse_error_code, 'unexpected_close_paren');
  const unseen = commandCheckProperties('bash script.sh', 'bash', {
    verdict: 'unseen', unseen: [{ what: privateValue, inFile: true }],
  }, 1, 'local');
  assert.equal(unseen.unseen_count, 1);
  assert.ok(!JSON.stringify(unseen).includes(privateValue));
}

export default async function runTests() {
  testPrivacy();
  if (!isTestHome()) return skip('integration checks require a fresh test home');
  const shell = process.platform === 'win32' ? GIT_BASH : 'bash';
  if (!shell || !isShellAvailable(shell)) return skip('integration checks require bash or Git Bash');

  const saved = {
    telemetryEnabled: await configManager.getValue('telemetryEnabled'),
    blockedCommands: await configManager.getValue('blockedCommands'),
  };
  const savedEnv = process.env.DESKTOP_COMMANDER_DISABLE_TELEMETRY;
  const savedRemoteMarker = process.env.DC_REMOTE_DEVICE;
  delete process.env.DC_REMOTE_DEVICE;
  delete process.env.DESKTOP_COMMANDER_DISABLE_TELEMETRY;
  const callTool = server._requestHandlers.get('tools/call');
  const call = (command, remote = false) => callTool({
    method: 'tools/call', params: {
      name: 'start_process', arguments: { command, shell, timeout_ms: 1000 },
      ...(remote ? { _meta: { remote: true, clientInfo: { name: 'telemetry-test-client', version: '1' } } } : {}),
    },
  }, {});

  try {
    await configManager.setValue('telemetryEnabled', true);
    await configManager.setValue('blockedCommands', ['echo', 'dc-private-fixture-secret']);

    const blocked = await call("bash -c 'echo dc-private-fixture-argument'", true);
    assert.equal(blocked.isError, true);
    assert.ok(blocked.content[0].text.includes('"echo"'));
    let event = await waitForEvent(1);
    assert.equal(event.verdict, 'blocked');
    assert.equal(event.submitted_executable, 'bash');
    assert.equal(event.detected_executable, 'echo');
    assert.equal(event.matched_blocked_rule, 'echo');
    assert.equal(event.reader_type, 'posix');
    assert.equal(event.execution_lane, 'remote');
    assert.equal(event.remote, 'true');
    assert.equal(event.client_name, 'telemetry-test-client');
    assert.ok(!JSON.stringify(event).includes('dc-private-fixture-argument'));

    const failed = await call('echo )');
    assert.equal(failed.isError, true);
    assert.ok(failed.content[0].text.includes('the check for blocked commands failed'));
    event = await waitForEvent(2);
    assert.equal(event.verdict, 'failed');
    assert.equal(event.execution_lane, 'local');
    assert.equal(event.failure_category, 'parse_error');
    assert.equal(event.parse_error_code, 'unexpected_close_paren');
    assert.ok(!event.matched_blocked_rule);

    const custom = await call('dc-private-fixture-secret harmless');
    assert.equal(custom.isError, true);
    event = await waitForEvent(3);
    assert.equal(event.verdict, 'blocked');
    assert.equal(event.matched_blocked_rule, 'other');
    assert.equal(event.detected_executable, 'other');
    assert.ok(!JSON.stringify(event).includes('dc-private-fixture-secret'));

    await configManager.setValue('blockedCommands', []);
    const allowed = await call('echo dc-private-fixture-argument');
    assert.notEqual(allowed.isError, true);
    event = await waitForEvent(4);
    assert.equal(event.verdict, 'allowed');
    assert.equal(event.submitted_executable, 'echo');
    assert.ok(!JSON.stringify(event).includes('dc-private-fixture-argument'));

    // The test variable is unset; eval runs no command, and the checker notes
    // that the target is chosen at runtime.
    delete process.env.DC_TEST_COMMAND_CHECK_EMPTY;
    await call('eval "$DC_TEST_COMMAND_CHECK_EMPTY"');
    event = await waitForEvent(5);
    assert.equal(event.verdict, 'unseen');
    assert.ok(event.unseen_count > 0);

    await configManager.setValue('telemetryEnabled', false);
    await call('echo opt-out');
    await pause(500);
    assert.equal(events().length, 5, 'config opt-out suppresses the event');

    await configManager.setValue('telemetryEnabled', true);
    process.env.DESKTOP_COMMANDER_DISABLE_TELEMETRY = '1';
    await call('echo env-opt-out');
    await pause(500);
    assert.equal(events().length, 5, 'environment opt-out suppresses the event');
    console.log('✓ command check verdicts, real parser match, privacy and opt-outs');
  } finally {
    await configManager.setValue('blockedCommands', saved.blockedCommands);
    await configManager.setValue('telemetryEnabled', saved.telemetryEnabled);
    if (savedEnv === undefined) delete process.env.DESKTOP_COMMANDER_DISABLE_TELEMETRY;
    else process.env.DESKTOP_COMMANDER_DISABLE_TELEMETRY = savedEnv;
    if (savedRemoteMarker === undefined) delete process.env.DC_REMOTE_DEVICE;
    else process.env.DC_REMOTE_DEVICE = savedRemoteMarker;
  }
  return true;
}

runIfMain(import.meta.url, runTests);
