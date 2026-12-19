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
const ids = { call_id: 'call-1', user_id: 'owner', device_id: 'device' };
const routed = { ...ids, execute_via_mqtt: true };
const invalid = [
    'null', 'true', '42', '""', '[]', '{}', '{',
    JSON.stringify(ids),
    JSON.stringify({ ...routed, call_id: '../bad' }),
    JSON.stringify({ ...routed, extra: 'unexpected' }),
    JSON.stringify({ ...ids, extra: true }),
    JSON.stringify({ ...routed, execute_via_mqtt: null }),
    JSON.stringify({ ...routed, execute_via_mqtt: 'true' }),
    JSON.stringify({ ...routed, execute_via_mqtt: 1 }),
    JSON.stringify({ ...routed, tool_name: 'unexpected' }),
    JSON.stringify({ ...routed, user_id: 'foreign' }),
    JSON.stringify({ ...routed, device_id: 'foreign' }),
];
for (const raw of invalid) {
    assert.doesNotThrow(() => client.emit('message', topic, Buffer.from(raw), { retain: false }), raw);
    assert.equal(deliveries.length, 0, 'invalid payload must not reach the handler');
}
for (const [target, retain] of [[`${topic}/foreign`, false], [topic, true]]) {
    client.emit('message', target, Buffer.from(JSON.stringify(routed)), { retain });
}
assert.equal(malformed, invalid.length + 2);
assert.equal(deliveries.length, 0);
const accepted = [routed, { ...ids, execute_via_mqtt: false }];
for (const payload of accepted) {
    client.emit('message', topic, Buffer.from(JSON.stringify(payload)), { retain: false });
}
assert.deepEqual(structuredClone(deliveries), accepted);
await receiver.stop();
console.log('PASS: only valid MQTT messages reach the receipt handler.');
