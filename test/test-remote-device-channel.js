#!/usr/bin/env node

/**
 * The device's call channel. A real device (dist/remote-device/device.js)
 * runs against the remote stand-in (helpers/remote-stand-in.js), which plays
 * Supabase Realtime: it keeps every channel message and rings a topic the way
 * the server's new_call trigger does.
 *
 * The device listens on its own private channel, user:{user_id}:device:{device_id},
 * so a call rings only the device it is for. It tracks no Presence, and its
 * row says it listens there, so the server knows which topic to ring.
 *
 * Runs as part of `npm test`, or alone:
 *   node test/run-all-tests.js test-remote-device-channel.js
 */
import assert from 'node:assert';
import { STARTED, startDevice, stopHard, tail, waitFor, writeDeviceConfig } from './helpers/remote-device.js';
import { startRemoteStandIn } from './helpers/remote-stand-in.js';
import { createTestEnv } from './helpers/test-env.js';
import { runIfMain } from './helpers/run-if-main.js';

/** A device start (local MCP child, session, registration) takes seconds; this is far above */
const START_DEADLINE_MS = 60_000;
/** A rung call runs within seconds; this is far above */
const CALL_DEADLINE_MS = 30_000;
const READY = /Device ready/;

const json = (value) => JSON.stringify(value);

async function withReadyDevice(check) {
  const standIn = await startRemoteStandIn({ channel: true, hostedSupabase: true });
  const testEnv = createTestEnv();
  let device;
  try {
    writeDeviceConfig(testEnv.home, {
      deviceId: standIn.deviceId,
      session: standIn.login(),
      authContext: { serverOrigin: standIn.url, supabaseUrl: standIn.supabaseUrl ?? standIn.url },
    });
    device = startDevice({ ...testEnv.env, MCP_SERVER_URL: standIn.url });
    await waitFor(device, () => STARTED.test(device.output) && READY.test(device.output), START_DEADLINE_MS);
    assert.ok(READY.test(device.output),
      `the device ${device.exited ? `exited (code ${device.code})` : 'never became ready'}.\n    Its output:\n${tail(device.output)}`);
    await check(standIn, device);
  } finally {
    if (device) await stopHard(device);
    await standIn.close();
    try {
      testEnv.cleanup();
    } catch (error) {
      console.log(`   (could not remove ${testEnv.home}: ${error.message})`);
    }
  }
}

function pendingCall(standIn, id) {
  return {
    id,
    user_id: standIn.userId,
    device_id: standIn.deviceId,
    status: 'pending',
    tool_name: 'ping',
    tool_args: {},
    metadata: { transport: 'broadcast_v1', doorbell: 'device' },
    created_at: new Date().toISOString(),
    timeout_at: new Date(Date.now() + 5 * 60_000).toISOString(),
  };
}

const recoveryQueries = (standIn) => standIn.requests
  .filter((r) => r.method === 'GET' && new URL(r.url, standIn.url).pathname === '/rest/v1/mcp_remote_calls').length;

export async function runTests() {
  const failures = [];

  async function test(name, fn) {
    try {
      await fn();
      console.log(`✅ ${name}`);
    } catch (error) {
      failures.push(name);
      console.log(`❌ ${name}\n   ${error.message}`);
    }
  }

  await test('the device joins only its own private channel, with no Presence', () => withReadyDevice(async (standIn) => {
    const own = `realtime:user:${standIn.userId}:device:${standIn.deviceId}`;
    const joins = standIn.channelMessages.filter((m) => m.event === 'phx_join');
    const problems = [];
    const topics = [...new Set(joins.map((m) => m.topic))];
    if (json(topics) !== json([own])) problems.push(`it joined ${json(topics)}, not only ${own}`);
    for (const { payload } of joins) {
      if (payload?.config?.private !== true) problems.push(`a join was not private: ${json(payload?.config)}`);
      if (payload?.config?.presence?.enabled === true) problems.push(`a join enabled Presence: ${json(payload?.config)}`);
    }
    const presence = standIn.channelMessages.filter((m) => m.event === 'presence');
    if (presence.length) problems.push(`it sent ${presence.length} Presence message(s)`);
    assert.ok(problems.length === 0, problems.join('; '));
  }));

  await test('its device row says it listens on its own channel', () => withReadyDevice(async (standIn) => {
    const capabilities = standIn.deviceWrites.map((w) => w.capabilities).filter(Boolean);
    assert.ok(capabilities.length > 0, 'no write carried capabilities');
    assert.ok(capabilities.every((c) => c.transport_device_channel_v1 === true),
      `a capabilities write left out transport_device_channel_v1: ${json(capabilities)}`);
  }));

  await test('a doorbell on its own channel runs a call that arrived after it joined', () => withReadyDevice(async (standIn, device) => {
    // The join's pending-call recovery has run, so only the doorbell can deliver this call.
    await waitFor(device, () => recoveryQueries(standIn) > 0, CALL_DEADLINE_MS);
    assert.ok(recoveryQueries(standIn) > 0, `the join never looked for pending calls.\n    Its output:\n${tail(device.output)}`);
    const call = pendingCall(standIn, 'd0a1b2c3-0000-4000-8000-000000000695');
    standIn.calls.push(call);
    const reached = standIn.ring(`user:${standIn.userId}:device:${standIn.deviceId}`, 'new_call',
      { call_id: call.id, device_id: standIn.deviceId, tool_name: call.tool_name });
    assert.strictEqual(reached, 1, 'no socket was joined to the device topic');
    await waitFor(device, () => call.status === 'completed', CALL_DEADLINE_MS);
    assert.strictEqual(call.status, 'completed',
      `the rung call is ${call.status}.\n    Its output:\n${tail(device.output)}`);
  }));

  await test('a doorbell on the user channel reaches no device that listens on its own', () => withReadyDevice(async (standIn) => {
    const reached = standIn.ring(`user:${standIn.userId}`, 'new_call',
      { call_id: 'e0a1b2c3-0000-4000-8000-000000000695', device_id: standIn.deviceId, tool_name: 'ping' });
    assert.strictEqual(reached, 0, 'the device is still joined to the user channel');
  }));

  console.log(`\n${failures.length ? '🔴' : '✅'} remote device channel: ${failures.length} failing test(s).`);
  return failures.length === 0;
}

runIfMain(import.meta.url, runTests);
