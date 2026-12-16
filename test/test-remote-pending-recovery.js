#!/usr/bin/env node

/**
 * Regression tests for missed new_call recovery.
 *
 * Realtime Broadcast is a wake-up signal, not a durable queue. If a device
 * reconnects after missing a doorbell, it must discover still-live pending rows
 * for itself and route them through the same atomic claim path as a doorbell.
 */

import assert from 'node:assert';
import { RemoteChannel } from '../dist/remote-device/remote-channel.js';
import { rolloutManager } from '../dist/remote-device/rollouts.js';
import { runIfMain } from './helpers/run-if-main.js';

process.env.DESKTOP_COMMANDER_DISABLE_TELEMETRY = '1';

const DEVICE_ID = 'device-1';
const OTHER_DEVICE_ID = 'device-2';

function makeClient(rows) {
  const calls = [];

  function matches(row, filters, gtFilters) {
    for (const [key, value] of Object.entries(filters)) {
      if (row[key] !== value) return false;
    }
    for (const [key, value] of Object.entries(gtFilters)) {
      // Simulate PostgreSQL's special timestamptz literal 'now', using the
      // database's clock rather than potentially patched device Date.now().
      const serverValue = value === 'now' ? new Date(now).toISOString() : value;
      if (!(row[key] > serverValue)) return false;
    }
    return true;
  }

  function from(table) {
    assert.equal(table, 'mcp_remote_calls');
    let mode = 'select';
    let selectColumns = '*';
    let updatePayload = null;
    const filters = {};
    const gtFilters = {};
    let limitValue = null;

    const execute = async () => {
      calls.push({
        mode,
        selectColumns,
        updatePayload,
        filters: { ...filters },
        gtFilters: { ...gtFilters },
        limit: limitValue,
      });

      if (mode === 'update') {
        const row = rows.find((candidate) => matches(candidate, filters, gtFilters));
        if (!row) return { data: [], error: null };
        Object.assign(row, updatePayload);
        return {
          data: selectColumns === 'id' ? [{ id: row.id }] : [{ ...row }],
          error: null,
        };
      }

      let data = rows.filter((row) => matches(row, filters, gtFilters));
      data = data.sort((a, b) => a.created_at.localeCompare(b.created_at));
      if (limitValue !== null) data = data.slice(0, limitValue);
      if (selectColumns === 'id,device_id') {
        data = data.map(({ id, device_id }) => ({ id, device_id }));
      } else {
        data = data.map((row) => ({ ...row }));
      }
      return { data, error: null };
    };

    const builder = {
      select(columns = '*') {
        selectColumns = columns;
        return builder;
      },
      update(payload) {
        mode = 'update';
        updatePayload = payload;
        return builder;
      },
      eq(key, value) {
        filters[key] = value;
        return builder;
      },
      gt(key, value) {
        gtFilters[key] = value;
        return builder;
      },
      order() {
        return builder;
      },
      limit(value) {
        limitValue = value;
        return builder;
      },
      then(resolve, reject) {
        return execute().then(resolve, reject);
      },
    };
    return builder;
  }

  return { from, calls };
}

function makeRemoteChannel(rows) {
  const rc = new RemoteChannel({ serverUrl: 'https://backend.example' });
  const client = makeClient(rows);
  client.backendRequests = 0;
  rc.getAccessToken = async () => 'device-token';
  // Model the backend query filters against the same rows as the direct client.
  globalThis.fetch = async (url, init) => {
    client.backendRequests++;
    if (init.method === 'GET') {
      assert.equal(new URL(url).pathname, `/device/${DEVICE_ID}/calls/pending`);
      const result = await client.from('mcp_remote_calls').select('id,device_id')
        .eq('device_id', DEVICE_ID).eq('status', 'pending').gt('timeout_at', 'now')
        .order('created_at', { ascending: true }).limit(100);
      return new Response(JSON.stringify(result));
    }
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.Authorization, 'Bearer device-token');
    const match = new URL(url).pathname.match(/^\/device\/([^/]+)\/calls\/([^/]+)\/claim$/);
    assert(match, `unexpected backend URL: ${url}`);
    const result = await client.from('mcp_remote_calls').update({ status: 'executing' })
      .eq('id', decodeURIComponent(match[2])).eq('device_id', decodeURIComponent(match[1]))
      .eq('status', 'pending').gt('timeout_at', 'now').select('*');
    return new Response(JSON.stringify(result));
  };
  const delivered = [];

  rc.client = client;
  rc._user = { id: 'user-1', email: 'tester@example.com' };
  rc.deviceId = DEVICE_ID;
  rc.deviceName = 'test-device';
  rc.channel = { state: 'joined' };
  rc.channelReady = true;
  rc.localExecutorProbe = () => true;
  rc.onToolCall = (payload) => delivered.push(payload);

  return { rc, client, delivered };
}

const now = Date.now();
const iso = (offsetMs) => new Date(now + offsetMs).toISOString();
const baseRow = (id, overrides = {}) => ({
  id,
  user_id: 'user-1',
  device_id: DEVICE_ID,
  status: 'pending',
  tool_name: 'ping',
  tool_args: {},
  metadata: {},
  created_at: iso(-5_000),
  timeout_at: iso(60_000),
  ...overrides,
});

const originalFetch = globalThis.fetch;

async function runRecoveryTests(backendEnabled) {
  rolloutManager.update({ BACKEND_DEVICE_API_ENABLED: backendEnabled });
  {
    const rows = [
      baseRow('mqtt', { metadata: { transport: 'mqtt_v1' } }),
      baseRow('broadcast', { metadata: { transport: 'broadcast_v1' } }),
      baseRow('legacy'),
    ];
    const { rc, delivered } = makeRemoteChannel(rows);
    await rc.recoverPendingCalls();
    assert.deepEqual(delivered.map(payload => payload.new.id), ['mqtt', 'broadcast', 'legacy'],
      'recovery claims eligible calls regardless of transport metadata');
    assert(rows.every(row => row.status === 'executing'));
    rc.mqttReady = true;
    await rc.recoverPendingCalls();
    assert.equal(delivered.length, 3, 'MQTT readiness does not cause already claimed calls to be delivered again');
  }
  {
    const rows = [
      baseRow('live-old', { created_at: iso(-10_000) }),
      baseRow('live-new', { created_at: iso(-1_000) }),
      baseRow('expired', { timeout_at: iso(-1_000) }),
      baseRow('other-device', { device_id: OTHER_DEVICE_ID }),
      baseRow('completed', { status: 'completed' }),
    ];
    const { rc, delivered, client } = makeRemoteChannel(rows);

    await rc.recoverPendingCalls();
    assert.equal(client.backendRequests, backendEnabled ? 3 : 0);
    assert.equal(client.calls[0].gtFilters.timeout_at, 'now',
      'recovery scan must filter using PostgreSQL time');

    assert.deepEqual(
      delivered.map((payload) => payload.new.id),
      ['live-old', 'live-new'],
      'only live pending calls for this device should be recovered in creation order',
    );
    assert(delivered.every((payload) => payload.claimed === true), 'recovered rows must be atomically claimed before dispatch');
    assert.equal(rows.find((row) => row.id === 'expired').status, 'pending', 'expired call must not be claimed');
    assert.equal(rows.find((row) => row.id === 'other-device').status, 'pending', 'another device call must not be claimed');
  }

  {
    const rows = [baseRow('expires-before-claim', { timeout_at: iso(-1) })];
    const { rc, delivered } = makeRemoteChannel(rows);

    await rc.onDoorbell({ call_id: 'expires-before-claim', device_id: DEVICE_ID });

    assert.equal(delivered.length, 0, 'the atomic claim must reject an already-expired call');
    assert.equal(rows[0].status, 'pending');
  }

  // Device time can be far ahead or behind PostgreSQL time. The claim must
  // remain based on the same database-time filter in both cases.
  for (const clockSkewMs of [10 * 60_000, -20 * 60_000]) {
    const rows = [
      baseRow('still-live', { timeout_at: iso(60_000) }),
      baseRow('already-expired', { timeout_at: iso(-60_000) }),
    ];
    const { rc, delivered, client } = makeRemoteChannel(rows);
    const realNow = Date.now;
    try {
      Date.now = () => now + clockSkewMs;
      await rc.onDoorbell({ call_id: 'still-live', device_id: DEVICE_ID });
      await rc.onDoorbell({ call_id: 'already-expired', device_id: DEVICE_ID });
    } finally {
      Date.now = realNow;
    }

    assert.deepEqual(delivered.map((payload) => payload.new.id), ['still-live'],
      'only the unexpired row can be claimed, regardless of client clock skew');
    assert.equal(rows[0].status, 'executing');
    assert.equal(rows[1].status, 'pending');
    const claims = client.calls.filter((call) => call.mode === 'update');
    assert(claims.every((call) => call.gtFilters.timeout_at === 'now'),
      'each atomic claim must use the literal PostgreSQL timestamp now');

    // The legacy direct claim path must also use the same database-time guard.
    assert.equal(await rc.markCallExecuting('already-expired'), false);
    assert.equal(rows[1].status, 'pending');
    assert.equal(client.calls.at(-1).gtFilters.timeout_at, 'now');
  }

  {
    const rc = new RemoteChannel();
    let recoveryCalls = 0;

    rc.client = {};
    rc.deviceId = DEVICE_ID;
    rc.deviceName = 'test-device';
    rc.channel = { state: 'joined' };
    rc.localExecutorProbe = () => true;
    rc.queueStatusWrite = async () => true;
    rc.recoverPendingCalls = async () => { recoveryCalls++; };

    await rc.markChannelReady();

    assert.equal(recoveryCalls, 1, 'a join that becomes ready must trigger one pending-call recovery scan');
  }

  globalThis.fetch = originalFetch;
  console.log('✅ Remote pending-call recovery tests passed');
}

async function runTests() {
  try {
    for (const enabled of [false, true]) await runRecoveryTests(enabled);
  } finally {
    globalThis.fetch = originalFetch;
    rolloutManager.update({});
  }
}

runIfMain(import.meta.url, runTests);
