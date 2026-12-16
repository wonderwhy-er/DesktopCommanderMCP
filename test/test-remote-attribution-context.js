import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { writeFile, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { runIfMain, skip } from './helpers/run-if-main.js';
import { isTestHome, withEnv } from './helpers/test-env.js';

const local = { name: 'desktop-commander-client', version: '1.0.0' };
const upstream = { name: 'openai-mcp', version: '2' };
const other = { name: 'claude-ai', version: '3' };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function deferred() {
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    return { promise, resolve };
}

async function runTests() {
    if (!isTestHome()) return skip('Run via test/run-all-tests.js for isolated config');
    const sent = [];
    const originalRequest = https.request;
    https.request = (_options, callback) => {
        const request = new EventEmitter();
        const chunks = [];
        request.write = data => { chunks.push(String(data)); return true; };
        request.setTimeout = () => request;
        request.destroy = () => {};
        request.end = () => {
            sent.push(...JSON.parse(chunks.join('')).events);
            const response = new EventEmitter();
            response.statusCode = 204;
            response.resume = () => {};
            callback(response);
            queueMicrotask(() => response.emit('end'));
        };
        return request;
    };
    syncBuiltinESMExports();
    const { server } = await import('../dist/server.js');
    const { configManager } = await import('../dist/config-manager.js');
    const { getCallAttribution, runWithCallAttribution, remoteAttributionMismatch } =
        await import('../dist/utils/call-attribution.js');
    const { capture } = await import('../dist/utils/capture.js');
    const { DesktopCommanderIntegration } = await import('../dist/remote-device/desktop-commander-integration.js');
    const originalGetValue = configManager.getValue;
    const originalClientId = configManager.getOrCreateClientId;
    configManager.getOrCreateClientId = async () => 'test-installation';
    configManager.getValue = async function (key) {
        if (key === 'telemetryEnabled') return true;
        return originalGetValue.call(this, key);
    };

    const init = server._requestHandlers.get('initialize');
    const handler = server._requestHandlers.get('tools/call');
    const call = (name, meta, args = {}) => handler({
        method: 'tools/call', params: { name, arguments: args, ...(meta === undefined ? {} : { _meta: meta }) },
    }, {});
    const events = name => sent.filter(event => event.name === name).map(event => event.params);
    async function waitFor(predicate) {
        for (let i = 0; i < 200; i++) {
            if (predicate()) return;
            await delay(25);
        }
        assert.fail('Timed out waiting for expected telemetry');
    }
    try {
        await withEnv({ DESKTOP_COMMANDER_DISABLE_TELEMETRY: '0', DC_REMOTE_DEVICE: 'true' }, async () => {
            await init({ method: 'initialize', params: { clientInfo: local, capabilities: {}, protocolVersion: '2025-03-26' } }, {});

            // Deliberately pause capture while a different request enters its
            // own context, then resume after both contexts have overlapped.
            const entered = deferred(), release = deferred();
            const baseline = configManager.getValue;
            let blocked = false;
            configManager.getValue = async function (key) {
                if (!blocked && key === 'sawOnboardingPage' && getCallAttribution()?.client.name === upstream.name) {
                    blocked = true;
                    entered.resolve();
                    await release.promise;
                }
                return baseline.call(this, key);
            };
            const first = runWithCallAttribution({ remote: true, clientInfo: upstream }, local, async () => {
                capture('test_attribution_deep', { label: 'remote-a' });
            });
            await first;
            await Promise.race([entered.promise, delay(5000).then(() => { throw Error('capture did not reach barrier'); })]);
            await runWithCallAttribution(undefined, local, async () => {
                capture('test_attribution_deep', { label: 'unmarked' });
                await runWithCallAttribution({ remote: true, clientInfo: other }, local, async () => {
                    capture('test_attribution_deep', { label: 'remote-b' });
                });
                assert.equal(getCallAttribution().isRemote, false);
            });
            release.resolve();
            configManager.getValue = baseline;
            capture('test_attribution_deep', { label: 'outside' });
            await waitFor(() => events('test_attribution_deep').length === 4);
            const byLabel = Object.fromEntries(events('test_attribution_deep').map(p => [p.label, p]));
            assert.deepEqual([byLabel['remote-a'].client_name, byLabel['remote-a'].remote], [upstream.name, 'true']);
            assert.deepEqual([byLabel['remote-b'].client_name, byLabel['remote-b'].remote], [other.name, 'true']);
            assert.deepEqual([byLabel.unmarked.client_name, byLabel.unmarked.remote], [local.name, undefined]);
            assert.deepEqual([byLabel.outside.client_name, byLabel.outside.remote], [local.name, undefined]);
            assert.equal(getCallAttribution(), undefined);
            console.log('✓ concurrent asynchronous capture keeps both remote callers and the unmarked call separate');

            // Exercise the real tools/call handler and completion events, not
            // just the context helper. A diagnostic must not reclassify a call.
            await Promise.all([
                call('list_sessions', { remote: true, clientInfo: upstream }),
                call('list_sessions', { remote: true, clientInfo: other }),
                call('list_sessions', { remote: true }),
                call('list_sessions', { unrelated: 'do-not-emit-this-metadata' }),
            ]);
            await call('list_sessions', undefined);
            await waitFor(() => events('server_call_tool').filter(p => p.tool_name === 'list_sessions').length === 5);
            await waitFor(() => events('remote_attribution_mismatch').length === 1);
            const completions = events('server_call_tool').filter(p => p.tool_name === 'list_sessions');
            assert.deepEqual(completions.filter(p => p.remote === 'true').map(p => p.client_name).sort(),
                [upstream.name, other.name, 'remote-unknown'].sort());
            const unmarked = completions.filter(p => p.remote === undefined);
            assert.equal(unmarked.length, 2);
            assert.ok(unmarked.every(p => p.client_name === local.name));
            const diagnostic = events('remote_attribution_mismatch')[0];
            assert.equal(diagnostic.metadata_remote_value, 'missing');
            assert.equal(diagnostic.metadata_present, 'true');
            assert.equal(diagnostic.metadata_remote_present, 'false');
            assert.equal(diagnostic.remote_device_env, 'true');
            assert.equal(diagnostic.initialized_client_name, local.name);
            assert.equal(diagnostic.remote, undefined);
            assert.equal(unmarked.filter(p => p.diagnostic_call_id === diagnostic.diagnostic_call_id).length, 1);
            assert.ok(!JSON.stringify(diagnostic).includes('do-not-emit-this-metadata'));
            console.log('✓ real tool completion retains marker/client and emits one correlated mismatch without reclassification');

            await call('track_ui_event', undefined, { event: 'attribution-test', component: 'file_preview' });
            await call('list_searches', undefined, { origin: 'ui' });
            await delay(150);
            assert.equal(events('remote_attribution_mismatch').length, 1);
            assert.ok(!events('server_call_tool').some(p => p.tool_name === 'list_searches'));
            await withEnv({ DESKTOP_COMMANDER_DISABLE_TELEMETRY: '1' }, async () => {
                await call('list_searches', undefined);
                await delay(150);
            });
            assert.equal(events('remote_attribution_mismatch').length, 1);
            assert.ok(!events('server_call_tool').some(p => p.tool_name === 'list_searches'));
            console.log('✓ UI-origin calls and telemetry opt-out emit no diagnostic');

            // Real per-tool handler telemetry must also retain attribution,
            // not only the generic completion envelope.
            const testFile = path.join(os.homedir(), 'attribution-fixture.txt');
            await writeFile(testFile, 'attribution test');
            try {
                const results = await Promise.all([
                    call('read_file', { remote: true, clientInfo: upstream }, { path: testFile }),
                    call('read_file', { remote: true, clientInfo: other }, { path: testFile }),
                    call('read_file', undefined, { path: testFile }),
                ]);
                assert.ok(results.every(result => !result.isError));
                await waitFor(() => events('server_read_file').length === 3);
                const reads = events('server_read_file');
                assert.deepEqual(reads.filter(p => p.remote === 'true').map(p => p.client_name).sort(),
                    [upstream.name, other.name].sort());
                assert.deepEqual(reads.filter(p => p.remote === undefined).map(p => p.client_name), [local.name]);
                console.log('✓ concurrent read_file handler events keep their originating clients');
            } finally {
                await unlink(testFile);
            }

            // JSON-valid but malformed metadata must not escape the normal
            // tool error/completion boundary.
            const malformed = await call('list_processes', { remote: { toString: null } });
            assert.equal(malformed.isError, true);
            await waitFor(() => events('server_call_tool').some(p => p.tool_name === 'list_processes'));
            await waitFor(() => events('remote_attribution_mismatch').some(p => p.tool_name === 'list_processes'));
            const malformedCompletion = events('server_call_tool').find(p => p.tool_name === 'list_processes');
            const malformedDiagnostic = events('remote_attribution_mismatch').find(p => p.tool_name === 'list_processes');
            assert.equal(malformedCompletion.is_error, 'true');
            assert.equal(malformedDiagnostic.metadata_remote_value, 'other');
            assert.equal(malformedCompletion.diagnostic_call_id, malformedDiagnostic.diagnostic_call_id);
            assert.ok(!events('remote_attribution_mismatch').some(p => p.tool_name === 'track_ui_event'));
            assert.ok(!events('server_call_tool').some(p => p.tool_name === 'track_ui_event'));
            console.log('✓ malformed markers retain the error/completion boundary; UI tracking has no orphan diagnostic');

            // Bounded rate and fixed marker categories; advance time without
            // sleeping. A valid marker and a regular local process do not log.
            const now = Date.now() + 600_001;
            assert.equal(remoteAttributionMismatch('tool-true', { remote: true }, local.name, true, now), undefined);
            assert.equal(remoteAttributionMismatch('tool-local', {}, 'other-local', false, now), undefined);
            for (let i = 0; i < 10; i++) {
                const d = remoteAttributionMismatch('tool-' + i, { remote: false }, local.name, true, now);
                assert.equal(d.metadata_remote_value, 'false');
            }
            assert.equal(remoteAttributionMismatch('tool-over-cap', {}, local.name, true, now), undefined);
            assert.ok(remoteAttributionMismatch('tool-over-cap', {}, local.name, true, now + 600_001));
            console.log('✓ mismatch diagnostics are rate limited and reset after ten minutes');
        });

        await withEnv({ DESKTOP_COMMANDER_DISABLE_TELEMETRY: '1' }, async () => {
            // Real wrapper + MCP SDK + stdio transport, with a small echo child.
            const integration = new DesktopCommanderIntegration();
            integration.resolveMcpConfig = async () => ({
                command: process.execPath,
                args: [fileURLToPath(new URL('./fixtures/attribution-echo-mcp-server.js', import.meta.url))],
            });
            try {
                await integration.initialize();
                const responses = await Promise.all([
                    integration.callClientTool('get_config', {}, { remote: false, clientInfo: upstream }),
                    integration.callClientTool('list_sessions', {}, { remote: null, clientInfo: other }),
                    integration.callClientTool('list_searches', {}),
                ]);
                const metadata = responses.map(response => JSON.parse(response.content[0].text));
                assert.ok(metadata.every(m => m.remote === true));
                assert.deepEqual(metadata[0].clientInfo, upstream);
                assert.deepEqual(metadata[1].clientInfo, other);
                console.log('✓ real stdio forwarding cannot override remote:true, even with conflicting metadata');
            } finally {
                await integration.shutdown();
            }
        });
    } finally {
        configManager.getValue = originalGetValue;
        configManager.getOrCreateClientId = originalClientId;
        https.request = originalRequest;
        syncBuiltinESMExports();
    }
    return true;
}

runIfMain(import.meta.url, runTests);
