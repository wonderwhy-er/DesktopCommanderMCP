#!/usr/bin/env node
// The server selects the execution route per call.
import assert from 'node:assert/strict';
import { test, afterEach } from 'node:test';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { waitUntil } from './helpers/wait.js';
import { doorbell, makeChannel } from './helpers/remote-calls-table.js';

process.env.DESKTOP_COMMANDER_DISABLE_TELEMETRY = '1';
const { RemoteChannel } = await import('../dist/remote-device/remote-channel.js');
const { rolloutManager } = await import('../dist/remote-device/rollouts.js');
const { configManager } = await import('../dist/config-manager.js');

const setMqttTransport = enabled => rolloutManager.update({ DEVICE_MQTT_V2_TRANSPORT_ENABLED: enabled });
afterEach(() => rolloutManager.update({}));

const setFlags = (transport, execution) =>
    rolloutManager.update({ DEVICE_MQTT_V2_TRANSPORT_ENABLED: transport, MQTT_V2_ON_DEVICE_EXECUTION_ENABLED: execution });

const broadcast = id => ({ call_id: id, device_id: 'device', tool_name: 'read_file' });

test('only the stored route can claim, even when the device cached the opposite mode', async () => {
    for (const mqtt of [false, true]) {
        setFlags(true, !mqtt);
        const f = makeChannel(RemoteChannel, ['switch']);
        f.rows[0].metadata.execute_via_mqtt = mqtt;
        const notifyBroadcast = () => f.channel.onBroadcastDoorbell(broadcast('switch'));
        const notifyMqtt = () => f.channel.onMqttDoorbell({ ...doorbell('switch'), execute_via_mqtt: true });

        // Force even a conflicting MQTT packet to try the wrong route first.
        await (mqtt ? notifyBroadcast() : notifyMqtt());
        assert.equal(f.rows[0].status, 'pending');
        assert.deepEqual(f.delivered, []);
        await (mqtt ? notifyMqtt() : notifyBroadcast());
        assert.deepEqual(f.table.claimRequests, ['switch', 'switch']);
        assert.deepEqual(f.delivered, ['switch']);
    }
});

test('MQTT requires an explicit true boolean even with cached execution enabled', async () => {
    setFlags(true, true);
    const f = makeChannel(RemoteChannel, ['invalid']);
    f.rows[0].metadata.execute_via_mqtt = true;
    const mqtt = doorbell('invalid');
    await f.channel.onMqttDoorbell(mqtt);
    for (const invalid of [false, null, 'true', 'false', 1]) {
        await f.channel.onMqttDoorbell({ ...mqtt, execute_via_mqtt: invalid });
    }
    assert.deepEqual(f.table.claimRequests, []);
});

test('only Broadcast claims a missing or null route, even with cached MQTT execution enabled', async () => {
    setFlags(true, true);
    for (const metadata of [{ transport: 'broadcast_v1' }, { execute_via_mqtt: null }]) {
        const f = makeChannel(RemoteChannel, ['unrouted']);
        f.rows[0].metadata = metadata;
        await f.channel.onMqttDoorbell({ ...doorbell('unrouted'), execute_via_mqtt: true });
        assert.equal(f.rows[0].status, 'pending');
        assert.deepEqual(f.delivered, []);

        await f.channel.onBroadcastDoorbell(broadcast('unrouted'));
        assert.equal(f.rows[0].status, 'executing');
        await f.channel.onBroadcastDoorbell(broadcast('unrouted'));
        assert.deepEqual(f.delivered, ['unrouted']);
        assert.deepEqual(f.table.claimRequests, ['unrouted', 'unrouted', 'unrouted']);
        assert.deepEqual(f.table.scans, []);
    }
});

test('only new_call on the private user topic delivers Broadcast commands', async () => {
    const f = makeChannel(RemoteChannel, ['broadcast']);
    f.rows[0].metadata.execute_via_mqtt = false;
    const listeners = new Map();
    f.channel.client.channel = (topic, { config }) => {
        assert.equal(topic, 'user:owner');
        assert.equal(config.private, true);
        return {
            on(type, { event }, handler) {
                assert.equal(type, 'broadcast');
                listeners.set(event, handler);
                return this;
            },
            subscribe(callback) {
                queueMicrotask(() => callback('SUBSCRIBED'));
                return this;
            },
        };
    };
    f.channel.markChannelReady = async () => true;
    f.channel.trackPresence = async () => {};
    await f.channel.createChannel();
    assert.deepEqual([...listeners.keys()], ['new_call']);
    listeners.get('new_call')({ payload: broadcast('broadcast') });
    await waitUntil(() => f.delivered.length === 1, 1000, 'Broadcast delivers the call');
    assert.deepEqual(f.delivered, ['broadcast']);
});

test('Broadcast cannot take over a call assigned to MQTT when MQTT is down', async () => {
    const f = makeChannel(RemoteChannel, ['mqtt-down']);
    f.rows[0].metadata.execute_via_mqtt = true;
    f.channel.mqttReady = false;
    await f.channel.onBroadcastDoorbell(broadcast('mqtt-down'));
    assert.deepEqual(f.table.claimRequests, ['mqtt-down']);
    assert.equal(f.rows[0].status, 'pending');
    assert.deepEqual(f.delivered, []);
});

test('concurrent notifications dispatch exactly once through the selected route', async () => {
    const f = makeChannel(RemoteChannel, ['both']);
    f.rows[0].metadata.execute_via_mqtt = true;
    await Promise.all([
        f.channel.onBroadcastDoorbell(broadcast('both')),
        f.channel.onMqttDoorbell({ ...doorbell('both'), execute_via_mqtt: true }),
    ]);
    assert.deepEqual(f.table.claimRequests, ['both', 'both']);
    assert.deepEqual(f.delivered, ['both']);
});

test('in shadow mode a fresh MQTT subscription can scan while Broadcast is ready', async () => {
    setFlags(true, false);
    const fixture = makeChannel(RemoteChannel, ['missed-1', 'missed-2']);
    fixture.channel.recoverAfterMqttChange('after MQTT connected');
    await waitUntil(() => fixture.delivered.length === 2, 10_000, 'both missed calls are delivered');
    assert.deepEqual(fixture.delivered, ['missed-1', 'missed-2']);
});

test('MQTT retries ten times at 10 seconds, then every 5 minutes until it recovers', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    setMqttTransport(true);
    const { channel } = makeChannel(RemoteChannel, []);
    let starts = 0;
    let brokerAvailable = false;
    channel.prepareMqttConfig = async () => ({});
    channel.startMqttTransport = async () => {
        starts++;
        if (!brokerAvailable) throw new Error('broker down');
        channel.mqttReceiver = { stop: async () => {} };
    };
    async function expectRetryAfter(delayMs) {
        const before = starts;
        t.mock.timers.tick(delayMs - 1); // Just before the retry deadline, no new attempt should have started.
        await channel.mqttLifecycle;
        assert.equal(starts, before, `retry ${before} started before ${delayMs} ms`);
        t.mock.timers.tick(1); // Reach the deadline exactly.
        await channel.mqttLifecycle;
        assert.equal(starts, before + 1, `retry ${before} should start at ${delayMs} ms`);
    }

    await channel.updateMqttTransport(true);
    assert.equal(starts, 1, 'the initial connection starts immediately');
    for (let retry = 1; retry <= 10; retry++) { // The MQTT retry policy allows ten fast retries after the initial failure.
        await expectRetryAfter(10_000); // The fast retry interval is ten seconds.
    }
    const startsBeforeRefresh = starts;
    await channel.updateMqttTransport(true);
    assert.equal(starts, startsBeforeRefresh, 'another request to start MQTT respects the pending five-minute wait');
    await expectRetryAfter(300_000); // Five minutes between attempts during a prolonged outage.
    brokerAvailable = true;
    await expectRetryAfter(300_000); // The device can still recover on a later five-minute retry.
    assert.equal(channel.mqttRestartTimer, null);

    brokerAvailable = false;
    await channel.onMqttReceiverFailed(channel.mqttReceiver);
    await expectRetryAfter(10_000); // A fresh outage after a successful connection starts with the ten-second interval.
    setMqttTransport(false);
    const startsBeforeDisable = starts;
    await channel.updateMqttTransport(false);
    t.mock.timers.tick(300_000);
    await channel.mqttLifecycle;
    assert.equal(starts, startsBeforeDisable, 'disabling MQTT cancels the pending retry');
});

test('a receiver that stopped itself is replaced; a failure from an old receiver is ignored', async () => {
    setMqttTransport(true);
    const fixture = makeChannel(RemoteChannel, []);
    const current = { stop: async () => {} };
    fixture.channel.mqttReceiver = current;
    await fixture.channel.onMqttReceiverFailed({ stop: async () => {} });
    assert.equal(fixture.channel.mqttReceiver, current, 'an old receiver changes nothing');
    assert.equal(fixture.channel.mqttRestartTimer, null);

    await fixture.channel.onMqttReceiverFailed(current);
    assert.equal(fixture.channel.mqttReceiver, null, 'the broken receiver is removed');
    assert.ok(fixture.channel.mqttRestartTimer, 'a restart is planned');
    clearTimeout(fixture.channel.mqttRestartTimer);
});

const broadcastDown = fixture => Object.assign(fixture.channel, { channel: { state: 'errored' }, channelReady: false });

test('Broadcast reconnect recovers both routes with cached MQTT execution and MQTT offline', async () => {
    setFlags(true, true);
    const f = makeChannel(RemoteChannel, ['missed-mqtt', 'missed-broadcast']);
    f.rows[0].metadata = { execute_via_mqtt: true };
    f.rows[1].metadata = { execute_via_mqtt: false };
    f.channel.mqttReady = false;
    f.channel.queueStatusWrite = async () => true;
    await f.channel.markChannelReady();
    await waitUntil(() => f.delivered.length === 2, 1_000, 'Broadcast reconnect recovers both pending calls');
    assert.deepEqual(f.delivered, ['missed-mqtt', 'missed-broadcast']);
});

test('MQTT reconnect recovers missed calls with Broadcast offline regardless of cached flags', async () => {
    for (const [transport, execution] of [[true, true], [true, false], [false, true], [false, false]]) {
        setFlags(transport, execution);
        const f = makeChannel(RemoteChannel, ['missed']);
        broadcastDown(f);
        f.channel.mqttReady = true;
        f.channel.recoverAfterMqttChange('after MQTT connected');
        await waitUntil(() => f.delivered.length === 1, 1_000, `transport=${transport}, execution=${execution}`);
        assert.deepEqual(f.delivered, ['missed']);
    }
});

test('recovery and both notifications together dispatch the call once', async () => {
    for (const mqtt of [false, true]) {
        setFlags(true, !mqtt);
        const f = makeChannel(RemoteChannel, ['race']);
        f.rows[0].metadata.execute_via_mqtt = mqtt;
        const release = f.table.holdClaims();
        const recovery = f.channel.recoverPendingCalls();
        const notification = f.channel.onBroadcastDoorbell(broadcast('race'));
        const message = f.channel.onMqttDoorbell({ ...doorbell('race'), execute_via_mqtt: mqtt });
        // Let the pending scan see the row before either claim can change its status.
        await new Promise(resolve => setImmediate(resolve));
        release();
        await Promise.all([recovery, notification, message]);
        assert.deepEqual(f.table.claimRequests, mqtt ? ['race', 'race', 'race'] : ['race', 'race']);
        assert.deepEqual(f.delivered, ['race']);
    }
});

test('recovery requires an active session and a live local executor', async () => {
    for (const blocked of [{ localExecutorProbe: () => false }, { shuttingDown: true }, { sessionLost: true }, { handlingSignedOut: true }]) {
        const f = makeChannel(RemoteChannel, ['blocked']);
        Object.assign(f.channel, { mqttReady: true }, blocked);
        await f.channel.recoverPendingCalls();
        assert.deepEqual(f.table.scans, []);
    }
});

test('restart telemetry: a planned restart is reported, and so is the start that works after it', async () => {
    // Catch the telemetry HTTP requests instead of sending them.
    const events = [];
    const originalRequest = https.request;
    https.request = (_options, onResponse) => Object.assign(new EventEmitter(), {
        setTimeout() { return this; },
        write: body => events.push(...JSON.parse(body).events),
        end: () => onResponse(Object.assign(new EventEmitter(), { statusCode: 204, resume() { queueMicrotask(() => this.emit('end')); } })),
    });
    syncBuiltinESMExports();
    configManager.getValue = async key => key === 'telemetryEnabled' ? true : undefined;
    process.env.DESKTOP_COMMANDER_DISABLE_TELEMETRY = '0';
    const sent = name => events.filter(event => event.name === name).map(event => event.params);
    try {
        setMqttTransport(true);
        const fixture = makeChannel(RemoteChannel, []);
        let starts = 0;
        fixture.channel.startMqtt = async () => {
            starts++;
            if (starts === 1) throw new Error('broker down');
            fixture.channel.mqttReceiver = { stop: async () => {} };
        };
        await fixture.channel.updateMqttTransport(true);
        await waitUntil(() => sent('remote_channel_mqtt_restart_scheduled').length === 1, 5_000, 'the restart is reported');
        assert.equal(sent('remote_channel_mqtt_restart_scheduled')[0].failures, 1);
        clearTimeout(fixture.channel.mqttRestartTimer);
        fixture.channel.mqttRestartTimer = null;
        await fixture.channel.updateMqttTransport(true);
        await waitUntil(() => sent('remote_channel_mqtt_restart_succeeded').length === 1, 5_000, 'the recovery is reported');
        assert.equal(sent('remote_channel_mqtt_restart_succeeded')[0].attempts, 1);
    } finally {
        process.env.DESKTOP_COMMANDER_DISABLE_TELEMETRY = '1';
        https.request = originalRequest;
        syncBuiltinESMExports();
    }
});
