#!/usr/bin/env node
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

// The validated callback is where RemoteChannel records receipt and selects the route.
const client = new EventEmitter();
client.connected = true;
client.subscribe = (topic, options, callback) => callback(null, [{ topic, qos: 1 }]);
client.end = () => {};
const deliveries = [];
let malformed = 0;
const exports = {};
const source = readFileSync(new URL('../src/remote-device/mqtt/mqtt-transport.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
});
runInNewContext(outputText, {
    exports, URL, setTimeout, clearTimeout, console: { debug() {} },
    require(name) {
        if (name === 'mqtt') return { connect: () => client };
        throw new Error(`Unexpected import: ${name}`);
    },
});
const { MqttTransport, mqttDoorbellTopic } = exports;
const receiver = new MqttTransport(
    { url: 'mqtts://example.invalid', options: {} }, 'owner', 'device',
    async payload => deliveries.push(payload), async () => {}, () => malformed++,
);
const started = receiver.start();
client.emit('connect');
await started;
const topic = mqttDoorbellTopic('owner', 'device');
const valid = { call_id: 'call-1', user_id: 'owner', device_id: 'device' };
const routed = { ...valid, execute_via_broadcast: false, execute_via_mqtt: true };
const invalid = [
    'null', 'true', '42', '""', '[]', '{}', '{',
    JSON.stringify({ ...valid, user_id: 'foreign' }),
    JSON.stringify({ ...valid, device_id: 'foreign' }),
    JSON.stringify({ ...valid, call_id: '../bad' }),
    JSON.stringify({ ...valid, extra: 'unexpected' }),
    JSON.stringify({ ...valid, IS_MQTT_EXECUTION_ENABLED: 'true' }),
    JSON.stringify({ ...valid, IS_MQTT_EXECUTION_ENABLED: null }),
    JSON.stringify({ ...valid, execute_via_mqtt: true }),
    JSON.stringify({ ...valid, execute_via_broadcast: false }),
    JSON.stringify({ ...routed, execute_via_broadcast: null }),
    JSON.stringify({ ...routed, execute_via_mqtt: 'true' }),
    JSON.stringify({ ...routed, execute_via_broadcast: true }),
    JSON.stringify({ ...routed, execute_via_mqtt: false }),
    JSON.stringify({ ...routed, IS_MQTT_EXECUTION_ENABLED: false }),
    JSON.stringify({ ...routed, tool_name: 'unexpected' }),
    JSON.stringify({ ...routed, user_id: 'foreign' }),
    JSON.stringify({ ...routed, device_id: 'foreign' }),
];
for (const raw of invalid) {
    assert.doesNotThrow(() => client.emit('message', topic, Buffer.from(raw), { retain: false }), raw);
    assert.equal(deliveries.length, 0, 'invalid payload must not reach the handler');
}
for (const [target, retain] of [[`${topic}/foreign`, false], [topic, true]]) {
    client.emit('message', target, Buffer.from(JSON.stringify(valid)), { retain });
}
assert.equal(malformed, invalid.length + 2);
assert.equal(deliveries.length, 0);
const accepted = [
    valid, { ...valid, IS_MQTT_EXECUTION_ENABLED: false }, { ...valid, IS_MQTT_EXECUTION_ENABLED: true },
    routed, { ...valid, execute_via_broadcast: true, execute_via_mqtt: false },
];
for (const payload of accepted) {
    client.emit('message', topic, Buffer.from(JSON.stringify(payload)), { retain: false });
}
assert.deepEqual(structuredClone(deliveries), accepted);
await receiver.stop();
console.log('PASS: only valid MQTT messages reach the receipt handler.');
