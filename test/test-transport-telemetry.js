#!/usr/bin/env node
import assert from 'node:assert/strict';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { MCPDevice } from '../dist/remote-device/device.js';
import { RemoteChannel } from '../dist/remote-device/remote-channel.js';
import { rolloutManager } from '../dist/remote-device/rollouts.js';
import { makeChannel } from './helpers/remote-calls-table.js';
import { waitUntil } from './helpers/wait.js';
import { configManager } from '../dist/config-manager.js';
import { observeTransport } from '../dist/remote-device/transport-telemetry.js';
import { capture } from '../dist/utils/capture.js';

process.env.DESKTOP_COMMANDER_DISABLE_TELEMETRY = '1';
const received = (callId, payload) => observeTransport({ stage: 'received_from_backend', callId, payload, deviceId: 'device-1',
    userId: 'user-1', transport: 'broadcast' });
const receipt = received('call-1');
assert.deepEqual({
    call_id: receipt.call_id,
    device_id: receipt.device_id,
    transport: receipt.transport,
    stage: receipt.stage,
    notification_id: receipt.notification_id,
    attempt_number: receipt.attempt_number,
    schema_version: receipt.schema_version,
}, {
    call_id: 'call-1', device_id: 'device-1', transport: 'broadcast',
    stage: 'received_from_backend', notification_id: 'call-1:broadcast:1',
    attempt_number: 1, schema_version: 1,
});
assert.ok(!Number.isNaN(Date.parse(receipt.timestamp_utc)));
assert.equal('monotonic_ms' in receipt, false);
assert.match(receipt.observation_id, /^[0-9a-f-]{36}$/);
assert.match(receipt.source_process_id, /^[0-9a-f-]{36}$/);
assert.equal('tool_name' in receipt, false);
assert.equal('execute_via_mqtt' in receipt, false);
assert.notEqual(received('call-1').observation_id, receipt.observation_id);
assert.equal(received('call-1', { call_id: 'other-call', device_id: 'device-1' }), null);
assert.equal(received('bad id'), null);
assert.equal(received({ unsafe: true }), null);
const start = observeTransport({ stage: 'operation_start', callId: 'call-1', deviceId: 'device-1',
    userId: 'user-1', toolName: 'read_file', operation: 'result_write' });
const end = observeTransport({ stage: 'operation_end', callId: 'call-1', deviceId: 'device-1',
    userId: 'user-1', toolName: 'read_file', operation: 'result_write', operationId: start.operation_id,
    fields: { duration_ms: 12, outcome: 'success', tool_name: 'injected' } });
assert.equal(start.operation_id, start.observation_id);
assert.equal(end.operation_id, start.operation_id);
assert.equal(end.call_id, receipt.call_id);
assert.equal(end.stage, 'operation_end');
assert.equal(end.operation, 'result_write');
assert.equal(start.tool_name, 'read_file');
assert.equal(end.tool_name, 'read_file');
assert.equal('monotonic_ms' in start, false);
assert.equal('monotonic_ms' in end, false);
assert.equal('transport' in start, false);
assert.equal('notification_id' in start, false);
assert.equal('attempt_number' in start, false);
const mqtt = observeTransport({ stage: 'execution_start', callId: 'call-1', deviceId: 'device-1',
    userId: 'user-1', toolName: 'read_file', transport: 'mqtt' });
assert.equal(mqtt.transport, 'mqtt');
assert.equal('notification_id' in mqtt, false);
assert.equal('attempt_number' in mqtt, false);
assert.equal('duration_ms' in end, false);
assert.equal('outcome' in end, false);
assert.equal('outcome' in observeTransport({ stage: 'tool_call_completed', callId: 'call-1', deviceId: 'device-1',
    userId: 'user-1', outcome: 'untrusted error text' }), false);
assert.equal('tool_name' in observeTransport({ stage: 'execution_start', callId: 'call-1', deviceId: 'device-1',
    userId: 'user-1', toolName: 'x'.repeat(129) }), false);
assert.equal(observeTransport({ stage: 'operation_end', callId: 'bad id', deviceId: 'device-1', userId: 'user-1' }), null);
assert.equal(observeTransport({ stage: '', callId: 'call-1', deviceId: 'device-1', userId: 'user-1' }), null);
assert.equal(observeTransport({ stage: 42, callId: 'call-1', deviceId: 'device-1', userId: 'user-1' }), null);
for (const userId of [undefined, '', ' ', 'x'.repeat(129)]) {
    assert.equal(observeTransport({ stage: 'execution_start', callId: 'call-1', deviceId: 'device-1', userId }), null);
}

// Capture the actual /mp/collect body without making a network request.
const originalRequest = https.request;
const originalGetValue = configManager.getValue;
const originalGetOrCreateClientId = configManager.getOrCreateClientId;
const originalDisableTelemetry = process.env.DESKTOP_COMMANDER_DISABLE_TELEMETRY;
const sent = [];
try {
    process.env.DESKTOP_COMMANDER_DISABLE_TELEMETRY = '0';
    configManager.getValue = async key => key === 'telemetryEnabled' ? true : undefined;
    configManager.getOrCreateClientId = async () => 'installation-1';
    https.request = (options, onResponse) => {
        assert.equal(options.path, '/mp/collect');
        const request = new EventEmitter();
        request.setTimeout = () => request;
        request.write = body => { sent.push(JSON.parse(body)); };
        request.end = () => {
            const response = new EventEmitter();
            response.statusCode = 204;
            response.resume = () => {};
            onResponse(response);
            queueMicrotask(() => response.emit('end'));
        };
        return request;
    };
    syncBuiltinESMExports();

    const channel = new RemoteChannel();
    channel.deviceId = 'device-1';
    channel._user = { id: 'user-1' };
    const broadcast = { device_id: 'device-1', tool_name: 'read_file' };
    await channel.onBroadcastDoorbell({ ...broadcast, call_id: 'wrong-device', device_id: 'other-device' });
    await channel.onBroadcastDoorbell({ ...broadcast, call_id: 'wrong-user', user_id: 'other-user' });
    await channel.onBroadcastDoorbell(broadcast);
    await channel.onBroadcastDoorbell({ ...broadcast, call_id: 'call-wire' });
    void capture('ordinary_event', { custom_field: 'kept' });
    await waitUntil(() => sent.some(body => body.events[0].params.call_id === 'call-wire') &&
        sent.some(body => body.events[0].name === 'ordinary_event'), 3000, 'Broadcast receipt and ordinary event');

    const transportBodies = sent.filter(body => body.telemetry_type === 'transport');
    assert.equal(transportBodies.length, 1, 'only the targeted Broadcast receipt with a call ID is sent');
    const [transportBody] = transportBodies;
    assert.equal(transportBody.events[0].name, 'received_from_backend');
    assert.equal(transportBody.events[0].params.operation, 'broadcast_command');
    assert.equal(transportBody.events[0].params.outcome, 'observed');
    assert.equal(transportBody.user_id, 'user-1');
    assert.equal(transportBody.events[0].params.notification_id, 'call-wire:broadcast:1');
    assert.equal(transportBody.events[0].params.device_id, 'device-1');
    assert.equal('platform' in transportBody.events[0].params, false);
    assert.equal(transportBody.client_id, 'installation-1');
    assert.equal(transportBody.events[0].params.call_id, 'call-wire');
    assert.equal('payload' in transportBody.events[0].params, false);
    assert.equal(transportBody.events[0].params.stage, transportBody.events[0].name);
    assert.ok(!Number.isNaN(Date.parse(transportBody.events[0].params.timestamp_utc)));
    assert.equal(transportBody.events[0].params.monotonic_ms, undefined);
    assert.equal('execute_via_mqtt' in transportBody.events[0].params, false);

    const ordinaryBody = sent.find(body => body.events[0].name === 'ordinary_event');
    assert.equal('telemetry_type' in ordinaryBody, false);
    assert.equal('user_id' in ordinaryBody, false);
    assert.equal(ordinaryBody.events[0].params.custom_field, 'kept');
    assert.equal(typeof ordinaryBody.events[0].params.platform, 'string');

    const recovery = makeChannel(RemoteChannel, ['lost-race', 'recovered', 'skipped']);
    recovery.channel.localExecutorProbe = () => recovery.delivered.length === 0;
    const attempts = () => sent.filter(body => body.telemetry_type === 'transport' &&
        body.events[0].name === 'call_recovery_started').map(body => body.events[0].params);
    const releaseClaim = recovery.table.holdClaims();
    const scan = recovery.channel.recoverPendingCalls();
    await waitUntil(() => attempts().length > 0, 3000, 'recovery event before the first claim finishes');
    recovery.rows[0].status = 'executing'; // Another process claimed this call after the scan.
    releaseClaim();
    await scan;
    await waitUntil(() => sent.some(body => body.events[0].params.claimed_by === 'recovery'), 3000, 'recovery claim');
    assert.deepEqual(recovery.delivered, ['recovered']);
    const claim = sent.find(body => body.events[0].params.claimed_by === 'recovery').events[0].params;
    assert.equal(claim.call_id, 'recovered');
    assert.equal(claim.operation, 'claim_call');
    assert.equal(claim.outcome, 'recovery');
    assert.deepEqual(attempts().map(event => event.call_id), ['lost-race', 'recovered']);
    for (const event of attempts()) {
        assert.equal(event.stage, 'call_recovery_started');
        assert.equal(event.operation, 'recovery_scan');
        assert.equal(event.outcome, 'started');
        assert.equal(event.device_id, recovery.channel.deviceId);
        assert.ok(Number.isFinite(Date.parse(event.timestamp_utc)));
        assert.equal('transport' in event, false);
        assert.equal('claimed_by' in event, false);
    }

    const writes = [];
    const writePayloads = [];
    channel.client = { from: () => ({ update: (payload, options) => ({ eq: async (_, id) => {
        assert.equal(options?.count, 'exact');
        writes.push([id, payload.status]);
        writePayloads.push({ id, payload: { ...payload } });
        if (id === 'write-error') return { error: { code: 'private code text', message: 'private error text' }, count: null, status: 400 };
        if (id === 'fallback' && payload.status === 'completed') {
            return { error: { code: '22P05', message: 'invalid JSONB input' }, count: null, status: 400 };
        }
        if (id === 'too-large' && payload.status === 'completed') {
            return { error: { message: 'private oversized payload details' }, count: null, status: 413 };
        }
        if (id === 'missing') return { error: null, count: 0, status: 204 };
        if (id === 'unconfirmed') return { error: null, count: null, status: 204 };
        return { error: null, count: 1, status: 204 };
    } }) }) };
    rolloutManager.update({ DEVICE_MQTT_V2_TRANSPORT_ENABLED: false });
    const device = new MCPDevice();
    device.deviceId = channel.deviceId;
    device.remoteChannel = channel;
    await device.handleNewToolCall({
        claimed: true,
        new: { id: 'broadcast', device_id: channel.deviceId, tool_name: 'ping', tool_args: {},
            metadata: { transport: 'broadcast_v1', execute_via_mqtt: false, origin_instance: 'backend' } },
    });
    await channel.updateCallResult('tool-error', 'completed', { isError: true });
    assert.deepEqual(writePayloads.find(write => write.id === 'tool-error').payload.result, { isError: true },
        'completed tool result content must be preserved in the persisted payload');
    await channel.updateCallResult('failed-result', 'failed', null, 'private error text');
    assert.equal(writePayloads.find(write => write.id === 'failed-result').payload.error_message, 'private error text',
        'genuine failed-result detail must remain in the database payload');
    const persistenceLogs = [];
    const originalConsoleError = console.error;
    console.error = (...args) => persistenceLogs.push(args.join(' '));
    try {
        await channel.updateCallResult('write-error', 'failed', null, 'fixture error');
    } finally {
        console.error = originalConsoleError;
    }
    assert.equal(persistenceLogs.join(' ').includes('private error text'), false);
    assert.equal(persistenceLogs.join(' ').includes('private code text'), false);
    await waitUntil(() => sent.some(body => body.events.some(event => event.name === 'remote_channel_update_call_result_error')),
        3000, 'result-write error telemetry');
    const writeErrorEvent = sent.flatMap(body => body.events)
        .find(event => event.name === 'remote_channel_update_call_result_error');
    assert.equal(writeErrorEvent.params.httpStatus, 400);
    assert.equal(writeErrorEvent.params.outcome, 'unknown');
    assert.equal('errorMessage' in writeErrorEvent.params, false);
    assert.equal('errorCode' in writeErrorEvent.params, false);
    assert.equal(JSON.stringify(writeErrorEvent.params).includes('private error text'), false);
    assert.equal(JSON.stringify(writeErrorEvent.params).includes('private code text'), false);
    assert.equal(JSON.stringify(writeErrorEvent.params).includes('fixture error'), false);

    // Caller-level persistence exceptions must not send arbitrary exception text
    // through telemetry either.
    const originalUpdateCallResult = channel.updateCallResult.bind(channel);
    channel.updateCallResult = async () => { throw new TypeError('private persistence details'); };
    await device.handleNewToolCall({
        claimed: true,
        new: { id: 'caller-write-error', device_id: channel.deviceId, tool_name: 'ping', tool_args: {},
            metadata: { transport: 'broadcast_v1', execute_via_mqtt: false, origin_instance: 'backend' } },
    });
    channel.updateCallResult = originalUpdateCallResult;
    await waitUntil(() => sent.some(body => body.events.some(event => event.name === 'remote_device_tool_result_persistence_uncertain')),
        3000, 'caller persistence uncertainty telemetry');
    const callerErrorEvent = sent.flatMap(body => body.events)
        .find(event => event.name === 'remote_device_tool_result_persistence_uncertain');
    assert.equal(callerErrorEvent.params.outcome, 'unknown');
    assert.equal('errorMessage' in callerErrorEvent.params, false);
    assert.equal(JSON.stringify(callerErrorEvent.params).includes('private persistence details'), false);
    assert.equal(await channel.updateCallResult('missing', 'completed', {}), 'not_applied');
    assert.equal(await channel.updateCallResult('unconfirmed', 'completed', {}), 'unconfirmed');
    assert.equal(await channel.updateCallResult('fallback', 'completed', {}), 'rejection_reported');
    assert.equal(await channel.updateCallResult('too-large', 'completed', { payload: 'large' }), 'rejection_reported');
    const fallbackFailedWrite = writePayloads.find(write => write.id === 'fallback' && write.payload.status === 'failed');
    assert.equal('result' in fallbackFailedWrite.payload, false, 'the 22P05 fallback must not resend the rejected result');
    assert.equal(fallbackFailedWrite.payload.error_message, 'Result could not be stored (PostgreSQL 22P05)');
    const tooLargeFailedWrite = writePayloads.find(write => write.id === 'too-large' && write.payload.status === 'failed');
    assert.equal('result' in tooLargeFailedWrite.payload, false, 'the 413 fallback must not resend the rejected result');
    assert.equal(tooLargeFailedWrite.payload.error_message, 'Result too large to store');
    assert.deepEqual(writes, [
        ['broadcast', 'completed'],
        ['tool-error', 'completed'],
        ['failed-result', 'failed'],
        ['write-error', 'failed'],
        ['missing', 'completed'],
        ['unconfirmed', 'completed'],
        ['fallback', 'completed'],
        ['fallback', 'failed'],
        ['too-large', 'completed'],
        ['too-large', 'failed'],
    ]);

    // A response can be lost after the server commits. The client must not
    // overwrite that successful result with a second terminal PATCH.
    const ambiguousWrites = [];
    const ambiguousPayloads = [];
    let persistedStatus = 'executing';
    channel.client = { from: () => ({ update: (payload, options) => ({ eq: async () => {
        assert.equal(options?.count, 'exact');
        ambiguousWrites.push(payload.status);
        ambiguousPayloads.push({ ...payload });
        persistedStatus = payload.status;
        return { error: { message: 'fetch failed' }, count: null, status: 0 };
    } }) }) };
    assert.equal(await channel.updateCallResult('lost-response', 'completed', { ok: true }), 'unknown');
    assert.deepEqual(ambiguousWrites, ['completed']);
    assert.deepEqual(ambiguousPayloads[0].result, { ok: true },
        'a lost acknowledgement must not alter the original completed result payload');
    assert.equal(persistedStatus, 'completed');

    // A rejected fetch promise is also ambiguous and must not trigger fallback.
    const rejectedWrites = [];
    channel.client = { from: () => ({ update: ({ status }) => ({ eq: async () => {
        rejectedWrites.push(status);
        throw new TypeError('fetch failed');
    } }) }) };
    assert.equal(await channel.updateCallResult('rejected-fetch', 'completed', { ok: true }), 'unknown');
    assert.deepEqual(rejectedWrites, ['completed']);
    await waitUntil(() => sent.some(body => body.events.some(event => event.name === 'remote_channel_update_call_result_unknown')),
        3000, 'ambiguous result-write telemetry');
    const unknownWriteEvent = sent.flatMap(body => body.events)
        .find(event => event.name === 'remote_channel_update_call_result_unknown');
    assert.equal(unknownWriteEvent.params.outcome, 'unknown');
    assert.equal('errorMessage' in unknownWriteEvent.params, false);
    assert.equal(JSON.stringify(unknownWriteEvent.params).includes('fetch failed'), false);

    // A completed HTTP 5xx response is also ambiguous: the backend may have
    // committed before an intermediary failed the response.
    const serverErrorWrites = [];
    channel.client = { from: () => ({ update: ({ status }) => ({ eq: async () => {
        serverErrorWrites.push(status);
        return { error: { message: 'bad gateway' }, count: null, status: 502 };
    } }) }) };
    assert.equal(await channel.updateCallResult('server-error', 'completed', { ok: true }), 'unknown');
    assert.deepEqual(serverErrorWrites, ['completed']);

    // A status=0 response with no commit must also remain a single ambiguous
    // attempt; the client cannot infer non-commit from the missing response.
    const noCommitWrites = [];
    channel.client = { from: () => ({ update: ({ status }) => ({ eq: async () => {
        noCommitWrites.push(status);
        return { error: { message: 'fetch failed' }, count: null, status: 0 };
    } }) }) };
    assert.equal(await channel.updateCallResult('no-commit-response', 'completed', { ok: true }), 'unknown');
    assert.deepEqual(noCommitWrites, ['completed']);

    // If the deterministic-rejection fallback itself loses its response,
    // do not recurse or issue a third terminal write.
    const fallbackWrites = [];
    channel.client = { from: () => ({ update: ({ status }) => ({ eq: async () => {
        fallbackWrites.push(status);
        if (status === 'completed') {
            return { error: { code: '22P05', message: 'invalid JSONB input' }, count: null, status: 400 };
        }
        return { error: { message: 'fetch failed' }, count: null, status: 0 };
    } }) }) };
    assert.equal(await channel.updateCallResult('fallback-lost', 'completed', { ok: true }), 'unknown');
    assert.deepEqual(fallbackWrites, ['completed', 'failed']);

    // Wait for a later receipt because transport events are sent asynchronously.
    received('after-writes');
    await waitUntil(() => sent.some(body => body.events[0].params.call_id === 'after-writes'), 3000, 'receipt after result writes');
    const events = sent.flatMap(body => body.events);
    assert.ok(events.some(event => event.name === 'tool_call_completed' && event.params.call_id === 'broadcast'));
    assert.ok(!events.some(event => event.name === 'publish_from_device'));
} finally {
    rolloutManager.update({});
    https.request = originalRequest;
    syncBuiltinESMExports();
    configManager.getValue = originalGetValue;
    configManager.getOrCreateClientId = originalGetOrCreateClientId;
    process.env.DESKTOP_COMMANDER_DISABLE_TELEMETRY = originalDisableTelemetry;
}
console.log('PASS transport observations: required wire fields and identity retained; ordinary capture unchanged');
