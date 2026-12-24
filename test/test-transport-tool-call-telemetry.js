#!/usr/bin/env node
// Each executed tool reports one outcome. A later result-write error does not change it.
import assert from 'node:assert/strict';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { mock } from 'node:test';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { configManager } from '../dist/config-manager.js';
import { MCPDevice } from '../dist/remote-device/device.js';

const DEVICE_ID = 'device-1';

// Every telemetry body this process would send
const sent = [];
const eventsOf = callId => sent.flatMap(body => body.events)
    .filter(event => event.params?.call_id === callId);

async function handle(callId, { toolError, saveThrows = false, toolResult = { content: [{ type: 'text', text: 'ok' }] } } = {}) {
    const expectedResult = structuredClone(toolResult);
    const writes = [];
    const beforeWrite = Date.now();
    const device = new MCPDevice();
    device.deviceId = DEVICE_ID;
    device.desktop = {
        callClientTool: async () => {
            if (toolError !== undefined) throw toolError;
            return toolResult;
        },
    };
    device.remoteChannel = {
        user: { id: 'user-1' },
        updateCallResult: async (id, status, result) => {
            mock.timers.tick(1); // Give each result write a distinct timestamp from the tool finishing.
            writes.push({ id, status, result: structuredClone(result) });
            if (status === 'completed' && saveThrows) throw new Error('the result write failed');
            return 'confirmed';
        },
    };
    await device.handleNewToolCall({
        claimed: true,
        new: { id: callId, tool_name: 'read_file', tool_args: {}, device_id: DEVICE_ID,
            metadata: { transport: 'broadcast_v1', execute_via_mqtt: false } },
    });
    // Transport delivery is asynchronous even though the device timestamps each event immediately.
    for (let waited = 0; waited < 3000 && !eventsOf(callId).some(event => event.name === 'tool_call_completed'); waited += 20) {
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    await new Promise(resolve => setTimeout(resolve, 200));
    const events = eventsOf(callId);
    for (const event of events) {
        assert.equal('execute_via_mqtt' in event.params, false);
    }
    for (const body of sent.filter(body => body.events.some(event => event.params?.call_id === callId))) {
        assert.equal(body.telemetry_type, 'transport');
        assert.equal(body.user_id, 'user-1');
    }
    const terminalEvents = events.filter(event => event.name.startsWith('tool_call_'));
    assert.deepEqual(terminalEvents.map(event => event.name), ['tool_call_completed']);
    const { stage, operation, outcome, timestamp_utc, device_id } = terminalEvents[0].params;
    assert.equal(stage, 'tool_call_completed');
    assert.equal(device_id, DEVICE_ID);
    assert.equal(operation, 'call_tool');
    assert.doesNotMatch(JSON.stringify(terminalEvents), /private detail/);
    assert.equal(Date.parse(timestamp_utc), beforeWrite, 'tool completion must precede the result write that publishes it');
    return { outcome, writes, toolResult: expectedResult };
}

const originalRequest = https.request;
const originalGetValue = configManager.getValue;
const originalGetOrCreateClientId = configManager.getOrCreateClientId;
const originalDisableTelemetry = process.env.DESKTOP_COMMANDER_DISABLE_TELEMETRY;
try {
    mock.timers.enable({ apis: ['Date'], now: Date.now() });
    process.env.DESKTOP_COMMANDER_DISABLE_TELEMETRY = '0';
    configManager.getValue = async key => key === 'telemetryEnabled' ? true : undefined;
    configManager.getOrCreateClientId = async () => 'installation-1';
    https.request = (options, onResponse) => {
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

    const saveFails = await handle('call-save-fails', { saveThrows: true });
    assert.equal(saveFails.outcome, 'success');
    assert.deepEqual(saveFails.writes.map(({ id, status }) => `${id}:${status}`), ['call-save-fails:completed'],
        'after a successful tool execution, an uncertain result save must not overwrite it with failed');
    assert.deepEqual(saveFails.writes[0].result, saveFails.toolResult,
        'the completed result must be persisted unchanged even when the save later rejects');

    const toolFails = await handle('call-tool-fails', { toolError: new Error('timeout in private detail') });
    assert.equal(toolFails.outcome, 'exception');
    assert.deepEqual(toolFails.writes.map(({ id, status }) => `${id}:${status}`), ['call-tool-fails:failed']);
    assert.equal(toolFails.writes[0].result, null);

    const emptyError = await handle('empty-error', { toolError: null });
    assert.equal(emptyError.outcome, 'exception');
    assert.deepEqual(emptyError.writes.map(({ id, status }) => `${id}:${status}`), ['empty-error:failed']);
    assert.equal(emptyError.writes[0].result, null);

    const sdkTimeout = await handle('sdk-timeout', { toolError: new McpError(ErrorCode.RequestTimeout, 'private detail') });
    assert.equal(sdkTimeout.outcome, 'timeout');
    assert.deepEqual(sdkTimeout.writes.map(({ id, status }) => `${id}:${status}`), ['sdk-timeout:failed']);
    assert.equal(sdkTimeout.writes[0].result, null);
    const networkTimeout = await handle('network-timeout', { toolError: Object.assign(new Error('private detail'), { code: 'ETIMEDOUT' }) });
    assert.equal(networkTimeout.outcome, 'timeout');
    assert.deepEqual(networkTimeout.writes.map(({ id, status }) => `${id}:${status}`), ['network-timeout:failed']);
    assert.equal(networkTimeout.writes[0].result, null);

    const errorReply = await handle('call-error-reply', {
        toolResult: { isError: true, content: [{ type: 'text', text: 'file not found' }] },
    });
    assert.equal(errorReply.outcome, 'tool_error');
    assert.deepEqual(errorReply.writes.map(({ id, status }) => `${id}:${status}`), ['call-error-reply:completed']);
    assert.deepEqual(errorReply.writes[0].result, errorReply.toolResult);

    const works = await handle('call-works');
    assert.equal(works.outcome, 'success');
    assert.deepEqual(works.writes.map(({ id, status }) => `${id}:${status}`), ['call-works:completed']);
    assert.deepEqual(works.writes[0].result, works.toolResult,
        'the successful-call assertion must inspect the recorded result after the handler returns');
} finally {
    mock.timers.reset();
    https.request = originalRequest;
    syncBuiltinESMExports();
    configManager.getValue = originalGetValue;
    configManager.getOrCreateClientId = originalGetOrCreateClientId;
    process.env.DESKTOP_COMMANDER_DISABLE_TELEMETRY = originalDisableTelemetry;
}
console.log('PASS device tool completion reports one execution outcome per call');
