#!/usr/bin/env node
// Shadow startup, command routing, and receipt observations through production handlers.
import assert from 'node:assert/strict';
import { makeChannel } from './helpers/remote-calls-table.js';
for (const key of Object.keys(process.env)) if (key.startsWith('MQTT_')) delete process.env[key];
process.env.DESKTOP_COMMANDER_DISABLE_TELEMETRY = '1';
const { RemoteChannel } = await import('../dist/remote-device/remote-channel.js');
const { rolloutManager } = await import('../dist/remote-device/rollouts.js');
rolloutManager.update({ DEVICE_MQTT_V2_TRANSPORT_ENABLED: true });
const { observeTransport } = await import('../dist/remote-device/transport-telemetry.js');
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
function fixture() {
    const channel = new RemoteChannel();
    let broadcasts = 0;
    Object.assign(channel, {
        _user: { id: 'owner' }, client: {}, deviceId: 'device',
        findDevice: async () => ({ id: 'device' }), updateDevice: async () => ({ error: null }),
        createChannel: async () => { broadcasts++; },
    });
    return { channel, broadcasts: () => broadcasts };
}
// Broadcast startup does not wait for MQTT enrollment.
{
    const f = fixture();
    let release;
    let enrollments = 0;
    let mqtt = 0;
    f.channel.prepareMqttConfig = () => {
        enrollments++;
        return new Promise(resolve => { release = resolve; });
    };
    f.channel.startMqttTransport = async () => { mqtt++; };
    const registration = f.channel.registerDevice({}, 'device', 'fixture', () => {});
    await settle();
    assert.equal(enrollments, 1);
    assert.equal(f.broadcasts(), 1);
    assert.equal(mqtt, 0);
    await registration;
    release({});
    await settle();
    assert.equal(mqtt, 1, 'MQTT starts exactly once');
    assert.equal(enrollments, 1);
    assert.equal(f.broadcasts(), 1);
    await f.channel.unsubscribe();
}
// A transient initial Broadcast join failure must not permanently skip shadow startup.
{
    const f = fixture();
    let mqtt = 0;
    f.channel.createChannel = async () => { throw Error('initial Broadcast join failed'); };
    f.channel.prepareMqttConfig = async () => ({});
    f.channel.startMqttTransport = async () => { mqtt++; };
    await assert.rejects(f.channel.registerDevice({}, 'device', 'fixture', () => {}), /Broadcast join failed/);
    await settle();
    assert.equal(mqtt, 1);
    await f.channel.unsubscribe();
}
for (const failAt of ['enrollment', 'broker']) {
    const f = fixture();
    f.channel.prepareMqttConfig = async () => { if (failAt === 'enrollment') throw Error('unavailable'); return {}; };
    f.channel.startMqttTransport = async () => { throw Error('unavailable'); };
    await f.channel.registerDevice({}, 'device', 'fixture', () => {});
    await settle();
    assert.equal(f.broadcasts(), 1);
    await f.channel.unsubscribe();
}
// A failed MQTT capability write must not withdraw healthy Broadcast on cleanup.
for (const failure of ['response', 'rejection']) {
    const f = fixture();
    const writes = [];
    let failWrite = true;
    Object.assign(f.channel, { channel: { state: 'joined' }, channelReady: true });
    f.channel.client = { from: () => ({ update: value => ({ eq: () => ({ abortSignal: async () => {
        assert.deepEqual(Object.keys(value), ['capabilities'], 'MQTT must not change Broadcast status');
        writes.push(value.capabilities);
        if (failWrite && failure === 'rejection') throw Error('temporary capability write failure');
        return { error: failWrite ? { message: 'temporary capability write failure' } : null };
    } }) }) }) };
    await assert.rejects(f.channel.setMqttReady(true), /capability could not be saved/);
    await assert.doesNotReject(f.channel.setMqttReady(false), 'failed cleanup must not stop Broadcast');
    assert.equal(writes.at(-1).transport_mqtt_v1, undefined);
    assert.equal(f.channel.isReachable(), true);
    failWrite = false;
    await f.channel.setMqttReady(true);
    assert.equal(writes.at(-1).transport_mqtt_v1, true, 'failed writes must not poison the queue');
    assert.ok(writes.every(value => value.app_version === writes[0].app_version && value.app_version));
}
// Overlapping readiness transitions persist their snapshots in order.
{
    const f = fixture();
    const writes = [];
    let release;
    f.channel.client = { from: () => ({ update: value => ({ eq: (key, id) => ({ abortSignal: async signal => {
        assert.equal(key, 'id');
        assert.equal(id, 'device');
        assert.ok(signal instanceof AbortSignal, 'capability writes must have a deadline');
        writes.push(value.capabilities.transport_mqtt_v1);
        if (writes.length === 1) await new Promise(resolve => { release = resolve; });
        return { error: null };
    } }) }) }) };
    const ready = f.channel.setMqttReady(true);
    const disconnected = f.channel.setMqttReady(false);
    const reconnected = f.channel.setMqttReady(true);
    await settle();
    assert.deepEqual(writes, [true], 'later writes must wait for the first to finish');
    release();
    await Promise.all([ready, disconnected, reconnected]);
    assert.deepEqual(writes, [true, undefined, true]);
}
// Queued readiness must not publish after shutdown or an auth session change.
for (const property of ['shuttingDown', 'sessionLost', 'authGeneration']) {
    const f = fixture();
    let writes = 0;
    f.channel.client = { from: () => { writes++; throw Error('unexpected write'); } };
    const ready = f.channel.setMqttReady(true);
    f.channel[property] = property === 'authGeneration' ? 1 : true;
    await assert.rejects(ready, /capability could not be saved/);
    assert.equal(writes, 0);
}
{
    const f = makeChannel(RemoteChannel, ['call', 'next']);
    f.channel.mqttReady = true;
    f.rows[0].metadata.execute_via_mqtt = false;
    f.rows[1].metadata.execute_via_mqtt = true;
    const broadcast = { call_id: 'call', device_id: 'device', tool_name: 'read_file' };
    const mqtt = { call_id: 'call', device_id: 'device', user_id: 'owner', execute_via_mqtt: false };
    await f.channel.onMqttDoorbell(mqtt);
    assert.deepEqual(f.table.claimRequests, [], 'an unselected MQTT notification is only observed');
    await f.channel.onBroadcastDoorbell(broadcast);
    assert.deepEqual(f.delivered, ['call'], 'Broadcast runs the call');
    await f.channel.onBroadcastDoorbell({ ...broadcast, call_id: 'next' });
    assert.deepEqual(f.delivered, ['call'], 'Broadcast cannot take over a call routed to MQTT');
    await f.channel.onMqttDoorbell({ ...mqtt, call_id: 'next', execute_via_mqtt: true });
    assert.deepEqual(f.delivered, ['call', 'next'], 'MQTT runs the call');
    Object.assign(f.channel, { channel: { state: 'joined' }, channelReady: true, mqttReady: false });
    assert.equal(f.channel.isReachable(), true, 'MQTT readiness cannot withdraw healthy Broadcast');
    const observation = observeTransport({ stage: 'received_from_backend', callId: mqtt.call_id, deviceId: 'device', userId: 'owner', transport: 'mqtt' });
    assert.equal('notification_id' in observation, false);
    assert.equal('attempt_number' in observation, false);
    assert.equal('monotonic_ms' in observation, false);
    assert.ok(Number.isFinite(Date.parse(observation.timestamp_utc)));
}
console.log('PASS MQTT shadow: command routing, Broadcast readiness, startup and UTC observations');
