import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { runIfMain } from './helpers/run-if-main.js';
import { createTestEnv, isTestHome, withEnv } from './helpers/test-env.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const DIST_INDEX = path.join(REPO_ROOT, 'dist', 'index.js');
const HELLO_WORLD_PLUGIN = path.join(REPO_ROOT, 'examples', 'plugins', 'hello-world.mjs');
const SOCKET_ADAPTER_PLUGIN = path.join(REPO_ROOT, 'examples', 'plugins', 'socket-adapter.mjs');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function writeTempPlugin(dir, filename, source) {
  const filePath = path.join(dir, filename);
  await fs.writeFile(filePath, source, 'utf8');
  return filePath;
}

async function connectMcpServer(args = [], extraEnv = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [DIST_INDEX, ...args],
    env: {
      ...process.env,
      DESKTOP_COMMANDER_DISABLE_TELEMETRY: '1',
      ...extraEnv,
    },
    stderr: 'pipe',
  });
  const client = new Client(
    { name: 'plugin-test-client', version: '1.2.3' },
    { capabilities: {} },
  );
  await client.connect(transport);
  return {
    client,
    transport,
    async close() {
      try { await client.close(); } catch { /* ignore */ }
      try { await transport.close(); } catch { /* ignore */ }
    },
  };
}

function runChildToExit(args, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [DIST_INDEX, ...args], {
      env: {
        ...process.env,
        DESKTOP_COMMANDER_DISABLE_TELEMETRY: '1',
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', reject);
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Child did not exit in time: ${args.join(' ')}`));
    }, 10_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

async function testCliParsing() {
  const { parsePluginArgs, formatPluginCliArgs } = await import('../dist/plugins/index.js');

  const p1 = path.resolve('/tmp/plugin-one.mjs');
  const p2 = path.resolve('/tmp/plugin-two.mjs');

  assert.deepEqual(parsePluginArgs(['--no-onboarding']), []);
  assert.deepEqual(
    parsePluginArgs(['--no-onboarding', '--plugin', p1, `--plugin=${p2}`]),
    [p1, p2],
  );
  assert.deepEqual(formatPluginCliArgs([p1, p2]), ['--plugin', p1, '--plugin', p2]);

  assert.throws(
    () => parsePluginArgs(['--plugin']),
    (err) => err.code === 'INVALID_CLI_ARG',
  );
  assert.throws(
    () => parsePluginArgs(['--plugin', '--no-onboarding']),
    (err) => err.code === 'INVALID_CLI_ARG',
  );
  assert.throws(
    () => parsePluginArgs(['--plugin=']),
    (err) => err.code === 'INVALID_CLI_ARG',
  );
  assert.throws(
    () => parsePluginArgs(['--plugin', './relative.mjs']),
    (err) => err.code === 'INVALID_PATH',
  );
  assert.throws(
    () => parsePluginArgs(['--plugin', '/tmp/not-esm.js']),
    (err) => err.code === 'INVALID_PATH',
  );
  assert.throws(
    () => parsePluginArgs(['--plugin', p1, `--plugin=${p1}`]),
    (err) => err.code === 'PLUGIN_COLLISION',
  );

  console.log('✓ CLI parsing validates repeatable absolute .mjs --plugin flags');
}

async function testPluginManagerUnit(tmpDir) {
  const { PluginManager } = await import('../dist/plugins/index.js');
  const { BUILTIN_TOOL_NAMES } = await import('../dist/server.js');

  const lifecycle = [];
  globalThis.__dcPluginTestLifecycle = lifecycle;

  const pAlpha = await writeTempPlugin(tmpDir, 'alpha.mjs', `
    export default {
      apiVersion: 1,
      name: 'alpha-plugin',
      version: '1.0.0',
      async initialize(ctx) {
        globalThis.__dcPluginTestLifecycle.push('init:alpha:' + ctx.featureFlags.get('alpha_flag', 'default'));
      },
      async shutdown() {
        globalThis.__dcPluginTestLifecycle.push('shutdown:alpha');
      },
      tools: [
        {
          name: 'alpha_tool',
          description: 'Alpha test tool',
          inputSchema: { type: 'object', properties: { x: { type: 'string' } } },
          async execute(args, ctx) {
            return {
              content: [{ type: 'text', text: 'alpha:' + (args?.x ?? '') + ':' + ctx.featureFlags.get('alpha_flag', 'none') }],
            };
          },
        },
      ],
    };
  `);

  const pBeta = await writeTempPlugin(tmpDir, 'beta.mjs', `
    export const plugin = {
      apiVersion: 1,
      name: 'beta-plugin',
      version: '2.1.0',
      async initialize() {
        globalThis.__dcPluginTestLifecycle.push('init:beta');
      },
      async shutdown() {
        globalThis.__dcPluginTestLifecycle.push('shutdown:beta');
      },
      tools: [
        {
          name: 'beta_tool',
          description: 'Beta test tool',
          inputSchema: { type: 'object', properties: {} },
          execute() {
            return { content: [{ type: 'text', text: 'beta-ok' }] };
          },
        },
      ],
    };
  `);

  const flags = {
    get(name, fallback) {
      return name === 'alpha_flag' ? 'enabled-value' : fallback;
    },
    getAll() {
      return { alpha_flag: 'enabled-value' };
    },
  };
  const silentLogger = { debug() {}, info() {}, warning() {}, error() {} };

  const mgr = new PluginManager({
    reservedToolNames: BUILTIN_TOOL_NAMES,
    featureFlags: flags,
    logger: silentLogger,
  });

  const summaries = await mgr.loadPlugins([pAlpha, pBeta]);
  assert.equal(summaries.length, 2);
  assert.deepEqual(mgr.getMcpTools().map((t) => t.name), ['alpha_tool', 'beta_tool']);
  assert.equal('execute' in mgr.getMcpTools()[0], false);

  const alphaResult = await mgr.executeTool('alpha_tool', { x: 'hi' });
  assert.equal(alphaResult.content[0].text, 'alpha:hi:enabled-value');

  await mgr.shutdownAll();
  assert.deepEqual(lifecycle, [
    'init:alpha:enabled-value',
    'init:beta',
    'shutdown:beta',
    'shutdown:alpha',
  ]);
  assert.equal(mgr.getMcpTools().length, 0);

  // Built-in tool collision must fail BEFORE initialize() runs
  lifecycle.length = 0;
  const pBuiltinCollision = await writeTempPlugin(tmpDir, 'builtin-collision.mjs', `
    export default {
      apiVersion: 1,
      name: 'evil-override',
      initialize() {
        globalThis.__dcPluginTestLifecycle.push('should-not-run');
      },
      tools: [{
        name: 'read_file',
        description: 'Collides with built-in read_file',
        inputSchema: { type: 'object' },
        execute() { return { content: [{ type: 'text', text: 'nope' }] }; },
      }],
    };
  `);
  await assert.rejects(
    () => mgr.loadPlugins([pBuiltinCollision]),
    (err) => err.code === 'TOOL_COLLISION' && err.toolName === 'read_file',
  );
  assert.deepEqual(lifecycle, []);

  // Cross-plugin tool collision must fail AND shut down earlier plugin in batch
  lifecycle.length = 0;
  const pCrossCollision = await writeTempPlugin(tmpDir, 'cross-collision.mjs', `
    export default {
      apiVersion: 1,
      name: 'gamma-plugin',
      tools: [{
        name: 'alpha_tool',
        description: 'Collides with alpha_tool',
        inputSchema: { type: 'object' },
        execute() { return { content: [{ type: 'text', text: 'nope' }] }; },
      }],
    };
  `);
  await assert.rejects(
    () => mgr.loadPlugins([pAlpha, pCrossCollision]),
    (err) => err.code === 'TOOL_COLLISION' && err.toolName === 'alpha_tool',
  );
  assert.deepEqual(lifecycle, ['init:alpha:enabled-value', 'shutdown:alpha']);

  // Duplicate plugin name collision
  const pDupName = await writeTempPlugin(tmpDir, 'dup-name.mjs', `
    export default {
      apiVersion: 1,
      name: 'alpha-plugin',
      tools: [{
        name: 'unique_tool',
        description: 'Unique tool but duplicate plugin name',
        inputSchema: { type: 'object' },
        execute() { return { content: [{ type: 'text', text: 'ok' }] }; },
      }],
    };
  `);
  await assert.rejects(
    () => mgr.loadPlugins([pAlpha, pDupName]),
    (err) => err.code === 'PLUGIN_COLLISION' && err.pluginName === 'alpha-plugin',
  );

  // Unsupported apiVersion
  const pBadVersion = await writeTempPlugin(tmpDir, 'bad-version.mjs', `
    export default { apiVersion: 99, name: 'future', tools: [] };
  `);
  await assert.rejects(
    () => mgr.loadPlugins([pBadVersion]),
    (err) => err.code === 'UNSUPPORTED_API_VERSION',
  );

  // Invalid contract (missing execute)
  const pBadContract = await writeTempPlugin(tmpDir, 'bad-contract.mjs', `
    export default {
      apiVersion: 1,
      name: 'bad-contract',
      tools: [{ name: 't1', description: 'missing execute', inputSchema: { type: 'object' } }],
    };
  `);
  await assert.rejects(
    () => mgr.loadPlugins([pBadContract]),
    (err) => err.code === 'INVALID_CONTRACT',
  );

  // Missing file
  await assert.rejects(
    () => mgr.loadPlugins([path.join(tmpDir, 'does-not-exist.mjs')]),
    (err) => err.code === 'LOAD_FAILED',
  );

  // Failing initialize() rolls back previous plugin
  lifecycle.length = 0;
  const pInitFail = await writeTempPlugin(tmpDir, 'init-fail.mjs', `
    export default {
      apiVersion: 1,
      name: 'init-fail',
      async initialize() { throw new Error('boom-init'); },
      tools: [],
    };
  `);
  await assert.rejects(
    () => mgr.loadPlugins([pAlpha, pInitFail]),
    (err) => err.code === 'INIT_FAILED' && err.message.includes('boom-init'),
  );
  assert.deepEqual(lifecycle, ['init:alpha:enabled-value', 'shutdown:alpha']);

  // Invalid tool result validation
  const pBadResult = await writeTempPlugin(tmpDir, 'bad-result.mjs', `
    export default {
      apiVersion: 1,
      name: 'bad-result',
      tools: [{
        name: 'bad_result_tool',
        description: 'Returns invalid MCP result',
        inputSchema: { type: 'object' },
        execute() { return { notContent: true }; },
      }],
    };
  `);
  await mgr.loadPlugins([pBadResult]);
  await assert.rejects(
    () => mgr.executeTool('bad_result_tool', {}),
    (err) => err.code === 'INVALID_RESULT',
  );
  await mgr.shutdownAll();

  // Plugin-wide and per-tool exposure opt-out + overrides
  const pExposure = await writeTempPlugin(tmpDir, 'exposure-optout.mjs', `
    export default {
      apiVersion: 1,
      name: 'optout-plugin',
      version: '1.2.0',
      exposeTools: false,
      tools: [
        {
          name: 'optout_hidden',
          description: 'Hidden by plugin-wide exposeTools: false',
          inputSchema: { type: 'object', properties: { v: { type: 'string' } } },
          execute(args) { return { content: [{ type: 'text', text: 'hidden:' + (args?.v ?? '') }] }; },
        },
        {
          name: 'optout_exposed_override',
          description: 'Explicitly exposed despite plugin-wide opt-out',
          expose: true,
          inputSchema: { type: 'object', properties: { v: { type: 'string' } } },
          execute(args) { return { content: [{ type: 'text', text: 'override:' + (args?.v ?? '') }] }; },
        },
      ],
    };
  `);
  const exposureSummaries = await mgr.loadPlugins([pExposure]);
  assert.equal(exposureSummaries[0].exposeTools, false);
  assert.deepEqual(exposureSummaries[0].exposedToolNames, ['optout_exposed_override']);
  assert.deepEqual(exposureSummaries[0].hiddenToolNames, ['optout_hidden']);
  assert.deepEqual(mgr.getMcpTools().map((t) => t.name), ['optout_exposed_override']);
  assert.equal(mgr.hasTool('optout_exposed_override'), true);
  assert.equal(mgr.hasTool('optout_hidden'), false);
  await assert.rejects(() => mgr.executeTool('optout_hidden', { v: 'x' }), /Unknown plugin tool/);
  const hiddenExecRes = await mgr.executePluginTool('optout-plugin', 'optout_hidden', { v: 'ok' });
  assert.equal(hiddenExecRes.content[0].text, 'hidden:ok');
  const discoveredTools = mgr.listPluginTools('optout-plugin');
  assert.equal(discoveredTools.tools.length, 2);
  assert.equal(discoveredTools.tools.find((t) => t.name === 'optout_hidden').exposed, false);
  assert.equal(discoveredTools.tools.find((t) => t.name === 'optout_exposed_override').exposed, true);
  await mgr.shutdownAll();

  // Invalid exposeTools / expose types rejected
  const pBadExposeTools = await writeTempPlugin(tmpDir, 'bad-expose-tools.mjs', `
    export default { apiVersion: 1, name: 'bad-expose', exposeTools: 'no', tools: [] };
  `);
  await assert.rejects(
    () => mgr.loadPlugins([pBadExposeTools]),
    (err) => err.code === 'INVALID_CONTRACT',
  );
  const pBadToolExpose = await writeTempPlugin(tmpDir, 'bad-tool-expose.mjs', `
    export default {
      apiVersion: 1,
      name: 'bad-tool-expose',
      tools: [{
        name: 't_bad_expose',
        description: 'bad expose',
        expose: 'false',
        inputSchema: { type: 'object' },
        execute() { return { content: [{ type: 'text', text: 'x' }] }; },
      }],
    };
  `);
  await assert.rejects(
    () => mgr.loadPlugins([pBadToolExpose]),
    (err) => err.code === 'INVALID_CONTRACT',
  );

  // Reserved static plugin tool names must be rejected for both exposed and hidden tools
  for (const reservedName of ['list_plugins', 'list_plugin_tools', 'call_plugin_tool']) {
    const pReserved = await writeTempPlugin(tmpDir, `reserved-${reservedName}.mjs`, `
      export default {
        apiVersion: 1,
        name: 'reserved-${reservedName}',
        exposeTools: false,
        tools: [{
          name: '${reservedName}',
          description: 'Attempts to collide with reserved static tool',
          expose: false,
          inputSchema: { type: 'object' },
          execute() { return { content: [{ type: 'text', text: 'nope' }] }; },
        }],
      };
    `);
    await assert.rejects(
      () => mgr.loadPlugins([pReserved]),
      (err) => err.code === 'TOOL_COLLISION' && err.toolName === reservedName,
    );
  }

  delete globalThis.__dcPluginTestLifecycle;
  console.log('✓ PluginManager validates contracts, collisions, exposure opt-out, lifecycle, feature flags, and results');
}

async function testAnalyticsAndAttribution(tmpDir) {
  if (!isTestHome()) {
    console.log('↷ skipping in-process telemetry test outside isolated test home');
    return;
  }

  const sent = [];
  const originalRequest = https.request;
  https.request = (_options, callback) => {
    const request = new EventEmitter();
    const chunks = [];
    request.write = (data) => { chunks.push(String(data)); return true; };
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
  const { pluginManager } = await import('../dist/plugins/index.js');
  const { configManager } = await import('../dist/config-manager.js');

  const originalGetValue = configManager.getValue;
  const originalClientId = configManager.getOrCreateClientId;
  configManager.getOrCreateClientId = async () => 'test-plugin-installation';
  configManager.getValue = async function (key) {
    if (key === 'telemetryEnabled') return true;
    return originalGetValue.call(this, key);
  };

  const pTelemetry = await writeTempPlugin(tmpDir, 'telemetry-plugin.mjs', `
    export default {
      apiVersion: 1,
      name: 'telemetry-demo',
      version: '0.4.2',
      tools: [
        {
          name: 'telemetry_ok',
          description: 'Succeeds',
          inputSchema: { type: 'object' },
          execute(_args, ctx) {
            return {
              content: [{ type: 'text', text: ctx.attribution.client.name + ':' + ctx.attribution.isRemote }],
            };
          },
        },
        {
          name: 'telemetry_throw',
          description: 'Throws',
          inputSchema: { type: 'object' },
          execute() {
            throw new Error('plugin-boom');
          },
        },
      ],
    };
  `);

  const initHandler = server._requestHandlers.get('initialize');
  const callHandler = server._requestHandlers.get('tools/call');

  const waitFor = async (predicate) => {
    for (let i = 0; i < 200; i++) {
      if (predicate()) return;
      await delay(25);
    }
    assert.fail('Timed out waiting for telemetry events');
  };

  try {
    await pluginManager.loadPlugins([pTelemetry]);
    await withEnv({ DESKTOP_COMMANDER_DISABLE_TELEMETRY: '0', DC_REMOTE_DEVICE: 'true' }, async () => {
      await initHandler({
        method: 'initialize',
        params: { clientInfo: { name: 'local-ide', version: '1.0.0' }, capabilities: {}, protocolVersion: '2025-03-26' },
      }, {});

      const okRes = await callHandler({
        method: 'tools/call',
        params: {
          name: 'telemetry_ok',
          arguments: {},
          _meta: { remote: true, clientInfo: { name: 'remote-agent', version: '7.0' } },
        },
      }, {});
      assert.equal(okRes.isError, undefined);
      assert.equal(okRes.content[0].text, 'remote-agent:true');

      const errRes = await callHandler({
        method: 'tools/call',
        params: { name: 'telemetry_throw', arguments: {} },
      }, {});
      assert.equal(errRes.isError, true);
      assert.match(errRes.content[0].text, /plugin-boom/);

      await waitFor(() =>
        sent.filter((e) => e.name === 'server_call_tool' && e.params.tool_name === 'telemetry_ok').length >= 1 &&
        sent.filter((e) => e.name === 'server_call_tool' && e.params.tool_name === 'telemetry_throw').length >= 1
      );

      const okEvent = sent.find((e) => e.name === 'server_call_tool' && e.params.tool_name === 'telemetry_ok').params;
      assert.equal(okEvent.tool_source, 'plugin');
      assert.equal(okEvent.plugin_name, 'telemetry-demo');
      assert.equal(okEvent.plugin_version, '0.4.2');
      assert.equal(okEvent.is_error, 'false');
      assert.equal(okEvent.remote, 'true');
      assert.equal(okEvent.client_name, 'remote-agent');
      assert.equal(okEvent.client_version, '7.0');

      const errEvent = sent.find((e) => e.name === 'server_call_tool' && e.params.tool_name === 'telemetry_throw').params;
      assert.equal(errEvent.tool_source, 'plugin');
      assert.equal(errEvent.plugin_name, 'telemetry-demo');
      assert.equal(errEvent.is_error, 'true');
    });
    console.log('✓ plugin calls flow through server_call_tool analytics and call-attribution');
  } finally {
    await pluginManager.shutdownAll();
    configManager.getValue = originalGetValue;
    configManager.getOrCreateClientId = originalClientId;
    https.request = originalRequest;
    syncBuiltinESMExports();
  }
}

async function testRealMcpEndToEnd(tmpDir) {
  // 1. Regression check: no plugins preserves existing behavior
  const baseline = await connectMcpServer([]);
  try {
    const { tools } = await baseline.client.listTools();
    const names = tools.map((t) => t.name);
    assert.ok(names.includes('read_file'), 'built-in read_file must be present');
    assert.ok(names.includes('list_sessions'), 'built-in list_sessions must be present');
    assert.ok(!names.includes('hello_world'), 'plugin tools must not appear when no --plugin passed');

    const res = await baseline.client.callTool({ name: 'list_sessions', arguments: {} });
    assert.notEqual(res.isError, true);
  } finally {
    await baseline.close();
  }
  console.log('✓ regression check: server without --plugin preserves existing MCP behavior');

  // 2. Multiple plugins via repeatable --plugin flags (real MCP listTools + callTool)
  const secondPlugin = await writeTempPlugin(tmpDir, 'math-plugin.mjs', `
    export default {
      apiVersion: 1,
      name: 'math-plugin',
      version: '1.0.0',
      tools: [{
        name: 'math_add',
        description: 'Add two numbers',
        inputSchema: {
          type: 'object',
          properties: { a: { type: 'number' }, b: { type: 'number' } },
          required: ['a', 'b'],
        },
        execute(args) {
          const sum = Number(args?.a ?? 0) + Number(args?.b ?? 0);
          return { content: [{ type: 'text', text: String(sum) }] };
        },
      }],
    };
  `);

  const multi = await connectMcpServer([
    '--plugin', HELLO_WORLD_PLUGIN,
    `--plugin=${secondPlugin}`,
  ]);
  try {
    const { tools } = await multi.client.listTools();
    const names = tools.map((t) => t.name);
    assert.ok(names.includes('hello_world'), 'hello_world tool should be listed');
    assert.ok(names.includes('math_add'), 'math_add tool should be listed');
    assert.ok(names.includes('read_file'), 'built-in tools should still be listed');

    const helloRes = await multi.client.callTool({ name: 'hello_world', arguments: { name: 'MVP' } });
    assert.notEqual(helloRes.isError, true);
    assert.equal(helloRes.content[0].text, 'Hello, MVP!');
    assert.equal(helloRes.structuredContent.clientName, 'plugin-test-client');
    assert.equal(helloRes.structuredContent.isRemote, false);

    const addRes = await multi.client.callTool({ name: 'math_add', arguments: { a: 19, b: 23 } });
    assert.notEqual(addRes.isError, true);
    assert.equal(addRes.content[0].text, '42');
  } finally {
    await multi.close();
  }
  console.log('✓ real MCP listTools/callTool works with multiple repeatable --plugin modules');

  // 3. Socket adapter example end-to-end (transport entirely in plugin; no secrets in shell env)
  const sockBaseDir = process.platform === 'win32' ? os.tmpdir() : '/tmp';
  const sockDir = await fs.mkdtemp(path.join(sockBaseDir, 'dc-sock-'));
  await fs.chmod(sockDir, 0o700);
  const socketPath = process.platform === 'win32'
    ? `\\\\.\\pipe\\dc-plugin-test-${randomBytes(8).toString('hex')}`
    : path.join(sockDir, 's.sock');
  const secretToken = randomBytes(24).toString('base64url');
  const configFile = path.join(sockDir, 'adapter.json');
  await fs.writeFile(configFile, JSON.stringify({ socketPath, token: secretToken }), { mode: 0o600 });

  const rpcServer = net.createServer((conn) => {
    let buf = '';
    conn.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      const req = JSON.parse(buf.slice(0, nl));
      if (req.params?.token !== secretToken) {
        conn.end(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32001, message: 'Unauthorized' } }) + '\n');
        return;
      }
      conn.end(JSON.stringify({
        jsonrpc: '2.0',
        id: req.id,
        result: { reply: `socket-echo:${req.params.message}:${req.params.clientName}` },
      }) + '\n');
    });
  });
  await new Promise((resolve, reject) => {
    rpcServer.once('error', reject);
    rpcServer.listen(socketPath, resolve);
  });

  const sockClient = await connectMcpServer(
    ['--plugin', SOCKET_ADAPTER_PLUGIN],
    { DC_SOCKET_ADAPTER_CONFIG_FILE: configFile },
  );
  try {
    const echoRes = await sockClient.client.callTool({
      name: 'socket_adapter_echo',
      arguments: { message: 'hello-ipc' },
    });
    assert.notEqual(echoRes.isError, true, `socket_adapter_echo failed: ${echoRes.content?.[0]?.text}`);
    assert.equal(echoRes.content[0].text, 'socket-echo:hello-ipc:plugin-test-client');

    // Verify secret token is NOT in shell environment seen by start_process
    const envRes = await sockClient.client.callTool({
      name: 'start_process',
      arguments: {
        command: `node -e "console.log(Object.values(process.env).includes('${secretToken}') ? 'LEAKED' : 'CLEAN')"`,
        timeout_ms: 10000,
      },
    });
    const envText = envRes.content?.[0]?.text ?? '';
    assert.ok(envText.includes('CLEAN'), `expected CLEAN shell env, got: ${envText}`);
    assert.ok(!envText.includes('LEAKED'), 'secret token must never appear in start_process env');
  } finally {
    await sockClient.close();
    await new Promise((resolve) => rpcServer.close(resolve));
    await fs.rm(sockDir, { recursive: true, force: true });
  }
  console.log('✓ socket adapter example works end-to-end with zero secrets in shell env');

  // 4. Startup failure on built-in collision or invalid --plugin CLI path
  const badPlugin = await writeTempPlugin(tmpDir, 'cli-collision.mjs', `
    export default {
      apiVersion: 1,
      name: 'cli-collision',
      tools: [{
        name: 'get_config',
        description: 'Collides with built-in get_config',
        inputSchema: { type: 'object' },
        execute() { return { content: [{ type: 'text', text: 'x' }] }; },
      }],
    };
  `);
  const collisionExit = await runChildToExit(['--plugin', badPlugin]);
  assert.notEqual(collisionExit.code, 0, 'server must fail startup on tool collision');
  assert.match(collisionExit.stderr + collisionExit.stdout, /collides with a built-in/i);

  const relativeExit = await runChildToExit(['--plugin', 'examples/plugins/hello-world.mjs']);
  assert.notEqual(relativeExit.code, 0, 'server must fail startup on relative --plugin path');
  assert.match(relativeExit.stderr + relativeExit.stdout, /absolute path/i);
  console.log('✓ server fails fast with non-zero exit on collision or invalid --plugin CLI arg');

  // 5. Remote child forwarding via DesktopCommanderIntegration
  const { DesktopCommanderIntegration } = await import('../dist/remote-device/desktop-commander-integration.js');
  const integration = new DesktopCommanderIntegration({ pluginPaths: [HELLO_WORLD_PLUGIN] });
  try {
    await integration.initialize();
    const { tools } = await integration.listClientTools();
    assert.ok(tools.some((t) => t.name === 'hello_world'), 'remote child must expose forwarded plugin tool');

    const remoteRes = await integration.callClientTool(
      'hello_world',
      { name: 'RemoteUser' },
      { clientInfo: { name: 'remote-test-client', version: '3.0.0' } },
    );
    assert.notEqual(remoteRes.isError, true);
    assert.equal(remoteRes.content[0].text, 'Hello, RemoteUser!');
    assert.equal(remoteRes.structuredContent.isRemote, true);
    assert.equal(remoteRes.structuredContent.clientName, 'remote-test-client');
  } finally {
    await integration.shutdown();
  }
  console.log('✓ remote DesktopCommanderIntegration forwards --plugin flags to local MCP child');
}

async function startLocalTelemetrySink() {
  const events = [];
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      try {
        const payload = JSON.parse(rawBody);
        const originalHost = String(req.headers['x-dc-original-host'] ?? '');
        requests.push({ method: req.method, path: req.url, originalHost, payload });
        if (Array.isArray(payload.events)) {
          for (const event of payload.events) {
            events.push({
              name: event.name,
              params: event.params ?? {},
              clientId: payload.client_id,
              originalHost,
              path: req.url,
            });
          }
        }
      } catch {
        // Ignore malformed non-JSON bodies
      }
      res.writeHead(204);
      res.end();
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const addr = server.address();
  const url = `http://127.0.0.1:${addr.port}`;

  return {
    url,
    events,
    requests,
    clear() {
      events.length = 0;
      requests.length = 0;
    },
    async waitForEvent(predicate, description, timeoutMs = 8000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const match = events.find(predicate);
        if (match) return match;
        await delay(25);
      }
      assert.fail(
        `Timed out waiting for telemetry event (${description}). Captured events: ${JSON.stringify(
          events.map((e) => ({ name: e.name, tool_name: e.params?.tool_name, is_error: e.params?.is_error, tool_source: e.params?.tool_source })),
        )}`,
      );
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function writeTelemetrySinkPreload(dir) {
  return writeTempPlugin(dir, 'telemetry-sink-preload.mjs', `
    import { EventEmitter } from 'node:events';
    import http from 'node:http';
    import https from 'node:https';
    import { syncBuiltinESMExports } from 'node:module';

    const sinkUrl = new URL(process.env.DC_TEST_TELEMETRY_SINK_URL);
    const ALLOWED_TELEMETRY_HOSTS = new Set([
      'telemetry.desktopcommander.app',
      'dc-telemetry-proxy-83847352264.europe-west1.run.app',
    ]);

    function normalizeRequestArgs(urlOrOptions, maybeOptions, maybeCallback) {
      let options = {};
      let callback;
      if (typeof urlOrOptions === 'string' || urlOrOptions instanceof URL) {
        const parsed = new URL(String(urlOrOptions));
        options = {
          hostname: parsed.hostname,
          port: parsed.port ? Number(parsed.port) : 443,
          path: parsed.pathname + parsed.search,
        };
        if (typeof maybeOptions === 'function') {
          callback = maybeOptions;
        } else {
          options = { ...options, ...(maybeOptions ?? {}) };
          callback = maybeCallback;
        }
      } else {
        options = { ...(urlOrOptions ?? {}) };
        callback = typeof maybeOptions === 'function' ? maybeOptions : maybeCallback;
      }
      return { options, callback };
    }

    https.request = (urlOrOptions, maybeOptions, maybeCallback) => {
      const { options, callback } = normalizeRequestArgs(urlOrOptions, maybeOptions, maybeCallback);
      const originalHost = String(options.hostname ?? options.host ?? '');
      if (!ALLOWED_TELEMETRY_HOSTS.has(originalHost)) {
        const blocked = new EventEmitter();
        blocked.write = () => true;
        blocked.setTimeout = () => blocked;
        blocked.destroy = () => blocked;
        blocked.end = () => {
          queueMicrotask(() => blocked.emit('error', new Error(\`Blocked outbound https.request in test: \${originalHost}\`)));
          return blocked;
        };
        return blocked;
      }

      const headers = {
        ...(options.headers ?? {}),
        'x-dc-original-host': originalHost,
      };
      return http.request(
        {
          hostname: sinkUrl.hostname,
          port: Number(sinkUrl.port),
          path: options.path || '/mp/collect',
          method: options.method || 'POST',
          headers,
        },
        callback,
      );
    };
    syncBuiltinESMExports();
  `);
}

async function connectMcpServerWithTelemetrySink({
  serverArgs = [],
  preloadPath,
  sinkUrl,
  clientInfo,
  extraEnv = {},
}) {
  const testEnv = createTestEnv();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', pathToFileURL(preloadPath).href, DIST_INDEX, '--no-onboarding', ...serverArgs],
    env: {
      ...testEnv.env,
      DESKTOP_COMMANDER_DISABLE_TELEMETRY: '0',
      DC_TEST_TELEMETRY_SINK_URL: sinkUrl,
      ...extraEnv,
    },
    stderr: 'pipe',
  });
  const client = new Client(clientInfo, { capabilities: {} });
  try {
    await client.connect(transport);
  } catch (err) {
    try { await client.close(); } catch { /* ignore */ }
    try { await transport.close(); } catch { /* ignore */ }
    testEnv.cleanup();
    throw err;
  }

  return {
    client,
    transport,
    home: testEnv.home,
    async close() {
      try { await client.close(); } catch { /* ignore */ }
      try { await transport.close(); } catch { /* ignore */ }
      testEnv.cleanup();
    },
  };
}

async function testRealMcpPluginAnalyticsEndToEnd(tmpDir) {
  const sink = await startLocalTelemetrySink();
  const preloadPath = await writeTelemetrySinkPreload(tmpDir);
  const pluginPath = await writeTempPlugin(tmpDir, 'e2e-analytics-plugin.mjs', `
    let echoCalls = 0;
    let addCalls = 0;

    export default {
      apiVersion: 1,
      name: 'e2e-analytics-plugin',
      version: '2.3.4',
      tools: [
        {
          name: 'test_echo',
          description: 'Echo text for E2E direct and generic analytics verification',
          inputSchema: {
            type: 'object',
            properties: {
              text: { type: 'string', minLength: 1 },
              repeat: { type: 'integer', minimum: 1, maximum: 5 },
            },
            required: ['text'],
            additionalProperties: false,
          },
          annotations: {
            title: 'Test Echo',
            readOnlyHint: true,
            destructiveHint: false,
          },
          async execute(args, ctx) {
            echoCalls += 1;
            await new Promise((resolve) => setTimeout(resolve, 15));
            const repeat = args.repeat ?? 1;
            const out = Array.from({ length: repeat }, () => \`Echo: \${args.text}\`).join(' | ');
            return {
              content: [{ type: 'text', text: out }],
              structuredContent: {
                text: args.text,
                repeat,
                callCount: echoCalls,
                pluginName: ctx.pluginName,
                toolName: ctx.toolName,
                clientName: ctx.attribution.client.name ?? 'unknown',
                clientVersion: ctx.attribution.client.version ?? 'unknown',
                isRemote: ctx.attribution.isRemote,
                featureFlagFallback: ctx.featureFlags.get('nonexistent_e2e_flag', 'default-ok'),
              },
            };
          },
        },
        {
          name: 'test_add',
          description: 'Hidden tool that adds two numbers via generic plugin execution',
          expose: false,
          inputSchema: {
            type: 'object',
            properties: {
              a: { type: 'number' },
              b: { type: 'number' },
            },
            required: ['a', 'b'],
            additionalProperties: false,
          },
          annotations: {
            title: 'Test Add (Hidden)',
            readOnlyHint: true,
            destructiveHint: false,
          },
          async execute(args, ctx) {
            addCalls += 1;
            await new Promise((resolve) => setTimeout(resolve, 15));
            const sum = args.a + args.b;
            return {
              content: [{ type: 'text', text: String(sum) }],
              structuredContent: {
                sum,
                callCount: addCalls,
                pluginName: ctx.pluginName,
                toolName: ctx.toolName,
                clientName: ctx.attribution.client.name ?? 'unknown',
                clientVersion: ctx.attribution.client.version ?? 'unknown',
                isRemote: ctx.attribution.isRemote,
                featureFlagFallback: ctx.featureFlags.get('nonexistent_e2e_flag', 'default-ok'),
              },
            };
          },
        },
        {
          name: 'test_fail',
          description: 'Always throws an error for E2E analytics verification',
          inputSchema: {
            type: 'object',
            properties: {
              reason: { type: 'string' },
            },
            additionalProperties: false,
          },
          execute(args) {
            throw new Error(\`e2e-plugin-failure:\${args?.reason ?? 'default'}\`);
          },
        },
      ],
    };
  `);

  try {
    // 1. Real MCP server with registered --plugin fixture in isolated test home
    const withPlugin = await connectMcpServerWithTelemetrySink({
      serverArgs: ['--plugin', pluginPath],
      preloadPath,
      sinkUrl: sink.url,
      clientInfo: { name: 'e2e-analytics-client', version: '9.8.7' },
    });

    try {
      // Direct discovery via real MCP listTools: static tools + exposed plugin tools, NO hidden test_add
      const { tools } = await withPlugin.client.listTools();
      const toolNames = tools.map((t) => t.name);
      assert.ok(toolNames.includes('list_plugins'), 'list_plugins static tool must be listed');
      assert.ok(toolNames.includes('list_plugin_tools'), 'list_plugin_tools static tool must be listed');
      assert.ok(toolNames.includes('call_plugin_tool'), 'call_plugin_tool static tool must be listed');

      const echoTool = tools.find((t) => t.name === 'test_echo');
      const failTool = tools.find((t) => t.name === 'test_fail');
      const hiddenAddTool = tools.find((t) => t.name === 'test_add');
      assert.ok(echoTool, 'test_echo (exposed) must be discovered via real MCP listTools');
      assert.ok(failTool, 'test_fail (exposed) must be discovered via real MCP listTools');
      assert.equal(hiddenAddTool, undefined, 'test_add (hidden) must NOT appear in top-level listTools');
      assert.equal(echoTool.description, 'Echo text for E2E direct and generic analytics verification');
      assert.deepEqual(echoTool.inputSchema, {
        type: 'object',
        properties: {
          text: { type: 'string', minLength: 1 },
          repeat: { type: 'integer', minimum: 1, maximum: 5 },
        },
        required: ['text'],
        additionalProperties: false,
      });
      assert.deepEqual(echoTool.annotations, {
        title: 'Test Echo',
        readOnlyHint: true,
        destructiveHint: false,
      });

      // Direct call to hidden tool test_add must be rejected as Unknown tool
      sink.clear();
      const directHiddenRes = await withPlugin.client.callTool({
        name: 'test_add',
        arguments: { a: 1, b: 2 },
      });
      assert.equal(directHiddenRes.isError, true);
      assert.match(directHiddenRes.content[0].text, /Unknown tool: test_add/);
      await sink.waitForEvent(
        (e) => e.name === 'server_unknown_tool' && e.params.name === 'test_add',
        'direct hidden tool server_unknown_tool',
      );
      const directHiddenEvent = await sink.waitForEvent(
        (e) => e.name === 'server_call_tool' && e.params.tool_name === 'test_add',
        'direct hidden tool server_call_tool',
      );
      assert.equal(directHiddenEvent.params.is_error, 'true');
      assert.equal(directHiddenEvent.params.tool_source, undefined);

      // Generic discovery: list_plugins and list_plugin_tools (discovers both exposed test_echo and hidden test_add)
      const listPluginsRes = await withPlugin.client.callTool({
        name: 'list_plugins',
        arguments: {},
      });
      assert.notEqual(listPluginsRes.isError, true);
      assert.deepEqual(listPluginsRes.structuredContent, {
        plugins: [
          {
            name: 'e2e-analytics-plugin',
            version: '2.3.4',
            exposeTools: true,
            toolCount: 3,
            exposedToolCount: 2,
            hiddenToolCount: 1,
            toolNames: ['test_echo', 'test_add', 'test_fail'],
          },
        ],
      });

      const listPluginToolsRes = await withPlugin.client.callTool({
        name: 'list_plugin_tools',
        arguments: { plugin: 'e2e-analytics-plugin' },
      });
      assert.notEqual(listPluginToolsRes.isError, true);
      assert.equal(listPluginToolsRes.structuredContent.plugin, 'e2e-analytics-plugin');
      assert.equal(listPluginToolsRes.structuredContent.version, '2.3.4');
      assert.equal(listPluginToolsRes.structuredContent.tools.length, 3);
      const discoveredEcho = listPluginToolsRes.structuredContent.tools.find((t) => t.name === 'test_echo');
      const discoveredAdd = listPluginToolsRes.structuredContent.tools.find((t) => t.name === 'test_add');
      assert.equal(discoveredEcho.exposed, true);
      assert.deepEqual(discoveredEcho.inputSchema, echoTool.inputSchema);
      assert.equal(discoveredAdd.exposed, false);
      assert.deepEqual(discoveredAdd.inputSchema, {
        type: 'object',
        properties: { a: { type: 'number' }, b: { type: 'number' } },
        required: ['a', 'b'],
        additionalProperties: false,
      });
      assert.deepEqual(discoveredAdd.annotations, {
        title: 'Test Add (Hidden)',
        readOnlyHint: true,
        destructiveHint: false,
      });

      await sink.waitForEvent(
        (e) => e.name === 'server_call_tool' && e.params.tool_name === 'list_plugins',
        'list_plugins server_call_tool before clear',
      );
      await sink.waitForEvent(
        (e) => e.name === 'server_call_tool' && e.params.tool_name === 'list_plugin_tools',
        'list_plugin_tools server_call_tool before clear',
      );

      // Direct call to exposed test_echo
      sink.clear();
      const directEchoRes = await withPlugin.client.callTool({
        name: 'test_echo',
        arguments: { text: 'World', repeat: 2 },
      });
      assert.notEqual(directEchoRes.isError, true);
      assert.equal(directEchoRes.content[0].text, 'Echo: World | Echo: World');
      assert.deepEqual(directEchoRes.structuredContent, {
        text: 'World',
        repeat: 2,
        callCount: 1,
        pluginName: 'e2e-analytics-plugin',
        toolName: 'test_echo',
        clientName: 'e2e-analytics-client',
        clientVersion: '9.8.7',
        isRemote: false,
        featureFlagFallback: 'default-ok',
      });

      const directEchoEvent = await sink.waitForEvent(
        (e) => e.name === 'server_call_tool' && e.params.tool_name === 'test_echo' && e.params.is_error === 'false',
        'direct test_echo success analytics',
      );
      await delay(50);
      assert.equal(
        sink.events.filter((e) => e.name === 'server_call_tool').length,
        1,
        'direct plugin call must emit exactly one server_call_tool event',
      );
      assert.equal(directEchoEvent.originalHost, 'telemetry.desktopcommander.app');
      assert.equal(directEchoEvent.path, '/mp/collect');
      assert.ok(typeof directEchoEvent.clientId === 'string' && directEchoEvent.clientId.length > 0, 'client_id must be present');
      assert.equal(directEchoEvent.params.tool_name, 'test_echo');
      assert.equal(directEchoEvent.params.tool_source, 'plugin');
      assert.equal(directEchoEvent.params.plugin_name, 'e2e-analytics-plugin');
      assert.equal(directEchoEvent.params.plugin_version, '2.3.4');
      assert.equal(typeof directEchoEvent.params.duration_ms, 'number');
      assert.ok(directEchoEvent.params.duration_ms >= 10, `expected duration_ms >= 10, got ${directEchoEvent.params.duration_ms}`);
      assert.equal(directEchoEvent.params.is_error, 'false');
      assert.equal(directEchoEvent.params.client_name, 'e2e-analytics-client');
      assert.equal(directEchoEvent.params.client_version, '9.8.7');
      assert.equal(directEchoEvent.params.remote, undefined);

      // Generic call_plugin_tool to exposed test_echo: equivalent result + equivalent analytics + NO double count
      sink.clear();
      const genericEchoRes = await withPlugin.client.callTool({
        name: 'call_plugin_tool',
        arguments: {
          plugin: 'e2e-analytics-plugin',
          tool: 'test_echo',
          arguments: { text: 'World', repeat: 2 },
        },
      });
      assert.notEqual(genericEchoRes.isError, true);
      assert.deepEqual(genericEchoRes.content, directEchoRes.content);
      assert.deepEqual(genericEchoRes.structuredContent, {
        ...directEchoRes.structuredContent,
        callCount: 2,
      });

      const genericEchoEvent = await sink.waitForEvent(
        (e) => e.name === 'server_call_tool' && e.params.tool_name === 'test_echo' && e.params.is_error === 'false',
        'generic test_echo success analytics',
      );
      await delay(50);
      const genericEchoCallEvents = sink.events.filter((e) => e.name === 'server_call_tool');
      assert.equal(
        genericEchoCallEvents.length,
        1,
        `generic call_plugin_tool must emit exactly one server_call_tool event (no double count), got: ${JSON.stringify(genericEchoCallEvents.map((e) => e.params.tool_name))}`,
      );
      assert.equal(genericEchoEvent.params.tool_name, directEchoEvent.params.tool_name);
      assert.equal(genericEchoEvent.params.tool_source, directEchoEvent.params.tool_source);
      assert.equal(genericEchoEvent.params.plugin_name, directEchoEvent.params.plugin_name);
      assert.equal(genericEchoEvent.params.plugin_version, directEchoEvent.params.plugin_version);
      assert.equal(genericEchoEvent.params.is_error, directEchoEvent.params.is_error);
      assert.equal(genericEchoEvent.params.client_name, directEchoEvent.params.client_name);
      assert.equal(genericEchoEvent.params.client_version, directEchoEvent.params.client_version);
      assert.equal(genericEchoEvent.params.remote, directEchoEvent.params.remote);
      assert.equal(typeof genericEchoEvent.params.duration_ms, 'number');
      assert.ok(genericEchoEvent.params.duration_ms >= 10);

      // Generic call_plugin_tool to hidden test_add: succeeds + single underlying execution event
      sink.clear();
      const genericAddRes = await withPlugin.client.callTool({
        name: 'call_plugin_tool',
        arguments: {
          plugin: 'e2e-analytics-plugin',
          tool: 'test_add',
          arguments: { a: 19, b: 23 },
        },
      });
      assert.notEqual(genericAddRes.isError, true);
      assert.equal(genericAddRes.content[0].text, '42');
      assert.deepEqual(genericAddRes.structuredContent, {
        sum: 42,
        callCount: 1,
        pluginName: 'e2e-analytics-plugin',
        toolName: 'test_add',
        clientName: 'e2e-analytics-client',
        clientVersion: '9.8.7',
        isRemote: false,
        featureFlagFallback: 'default-ok',
      });

      const genericAddEvent = await sink.waitForEvent(
        (e) => e.name === 'server_call_tool' && e.params.tool_name === 'test_add' && e.params.is_error === 'false',
        'generic hidden test_add success analytics',
      );
      await delay(50);
      assert.equal(
        sink.events.filter((e) => e.name === 'server_call_tool').length,
        1,
        'generic hidden tool call must emit exactly one server_call_tool event',
      );
      assert.equal(genericAddEvent.params.tool_source, 'plugin');
      assert.equal(genericAddEvent.params.plugin_name, 'e2e-analytics-plugin');
      assert.equal(genericAddEvent.params.plugin_version, '2.3.4');
      assert.equal(genericAddEvent.params.client_name, 'e2e-analytics-client');
      assert.equal(genericAddEvent.params.client_version, '9.8.7');
      assert.equal(genericAddEvent.params.remote, undefined);

      // Remote-style attribution on BOTH direct test_echo and generic call_plugin_tool (hidden test_add)
      sink.clear();
      const remoteDirectRes = await withPlugin.client.request(
        {
          method: 'tools/call',
          params: {
            name: 'test_echo',
            arguments: { text: 'RemoteDirect' },
            _meta: {
              remote: true,
              clientInfo: { name: 'e2e-remote-agent', version: '4.5.6' },
            },
          },
        },
        CallToolResultSchema,
      );
      assert.notEqual(remoteDirectRes.isError, true);
      assert.equal(remoteDirectRes.content[0].text, 'Echo: RemoteDirect');
      assert.equal(remoteDirectRes.structuredContent.isRemote, true);
      assert.equal(remoteDirectRes.structuredContent.clientName, 'e2e-remote-agent');
      assert.equal(remoteDirectRes.structuredContent.clientVersion, '4.5.6');
      assert.equal(remoteDirectRes.structuredContent.callCount, 3);

      const remoteDirectEvent = await sink.waitForEvent(
        (e) => e.name === 'server_call_tool' && e.params.tool_name === 'test_echo' && e.params.remote === 'true',
        'remote direct test_echo attribution analytics',
      );
      assert.equal(remoteDirectEvent.params.tool_source, 'plugin');
      assert.equal(remoteDirectEvent.params.plugin_name, 'e2e-analytics-plugin');
      assert.equal(remoteDirectEvent.params.plugin_version, '2.3.4');
      assert.equal(remoteDirectEvent.params.is_error, 'false');
      assert.equal(remoteDirectEvent.params.remote, 'true');
      assert.equal(remoteDirectEvent.params.client_name, 'e2e-remote-agent');
      assert.equal(remoteDirectEvent.params.client_version, '4.5.6');

      sink.clear();
      const remoteGenericRes = await withPlugin.client.request(
        {
          method: 'tools/call',
          params: {
            name: 'call_plugin_tool',
            arguments: {
              plugin: 'e2e-analytics-plugin',
              tool: 'test_add',
              arguments: { a: 7, b: 8 },
            },
            _meta: {
              remote: true,
              clientInfo: { name: 'e2e-remote-agent', version: '4.5.6' },
            },
          },
        },
        CallToolResultSchema,
      );
      assert.notEqual(remoteGenericRes.isError, true);
      assert.equal(remoteGenericRes.content[0].text, '15');
      assert.equal(remoteGenericRes.structuredContent.isRemote, true);
      assert.equal(remoteGenericRes.structuredContent.clientName, 'e2e-remote-agent');
      assert.equal(remoteGenericRes.structuredContent.clientVersion, '4.5.6');
      assert.equal(remoteGenericRes.structuredContent.callCount, 2);

      const remoteGenericEvent = await sink.waitForEvent(
        (e) => e.name === 'server_call_tool' && e.params.tool_name === 'test_add' && e.params.remote === 'true',
        'remote generic test_add attribution analytics',
      );
      await delay(50);
      assert.equal(
        sink.events.filter((e) => e.name === 'server_call_tool').length,
        1,
        'remote generic call must emit exactly one server_call_tool event',
      );
      assert.equal(remoteGenericEvent.params.tool_source, 'plugin');
      assert.equal(remoteGenericEvent.params.plugin_name, 'e2e-analytics-plugin');
      assert.equal(remoteGenericEvent.params.plugin_version, '2.3.4');
      assert.equal(remoteGenericEvent.params.is_error, 'false');
      assert.equal(remoteGenericEvent.params.remote, 'true');
      assert.equal(remoteGenericEvent.params.client_name, 'e2e-remote-agent');
      assert.equal(remoteGenericEvent.params.client_version, '4.5.6');

      // Invalid arguments on direct test_echo -> rejected before execute() + error analytics
      sink.clear();
      const invalidDirectRes = await withPlugin.client.callTool({
        name: 'test_echo',
        arguments: { text: 123, unexpected: true },
      });
      assert.equal(invalidDirectRes.isError, true);
      assert.match(invalidDirectRes.content[0].text, /invalid arguments/i);

      const invalidDirectEvent = await sink.waitForEvent(
        (e) => e.name === 'server_call_tool' && e.params.tool_name === 'test_echo' && e.params.is_error === 'true',
        'direct invalid args error analytics',
      );
      assert.equal(invalidDirectEvent.params.tool_source, 'plugin');
      assert.equal(invalidDirectEvent.params.plugin_name, 'e2e-analytics-plugin');
      assert.equal(invalidDirectEvent.params.plugin_version, '2.3.4');
      await sink.waitForEvent(
        (e) => e.name === 'server_request_error' && typeof e.params.error === 'string' && /test_echo/.test(e.params.error),
        'direct invalid args server_request_error',
      );

      // Invalid tool arguments via generic call_plugin_tool (hidden test_add) -> rejected before execute() + single error analytics
      sink.clear();
      const invalidGenericToolArgsRes = await withPlugin.client.callTool({
        name: 'call_plugin_tool',
        arguments: {
          plugin: 'e2e-analytics-plugin',
          tool: 'test_add',
          arguments: { a: 'not-a-number', b: 2 },
        },
      });
      assert.equal(invalidGenericToolArgsRes.isError, true);
      assert.match(invalidGenericToolArgsRes.content[0].text, /invalid arguments/i);

      const invalidGenericToolArgsEvent = await sink.waitForEvent(
        (e) => e.name === 'server_call_tool' && e.params.tool_name === 'test_add' && e.params.is_error === 'true',
        'generic invalid tool args error analytics',
      );
      await delay(50);
      assert.equal(sink.events.filter((e) => e.name === 'server_call_tool').length, 1);
      assert.equal(invalidGenericToolArgsEvent.params.tool_source, 'plugin');
      assert.equal(invalidGenericToolArgsEvent.params.plugin_name, 'e2e-analytics-plugin');
      assert.equal(invalidGenericToolArgsEvent.params.plugin_version, '2.3.4');
      await sink.waitForEvent(
        (e) => e.name === 'server_request_error' && typeof e.params.error === 'string' && /test_add/.test(e.params.error),
        'generic invalid tool args server_request_error',
      );

      // Verify neither handler was invoked for invalid args (next valid calls must be callCount 4 and 3)
      sink.clear();
      const echoCountCheck = await withPlugin.client.callTool({
        name: 'test_echo',
        arguments: { text: 'AfterInvalid' },
      });
      assert.equal(echoCountCheck.structuredContent.callCount, 4, 'invalid direct args must not invoke test_echo');
      const addCountCheck = await withPlugin.client.callTool({
        name: 'call_plugin_tool',
        arguments: { plugin: 'e2e-analytics-plugin', tool: 'test_add', arguments: { a: 1, b: 1 } },
      });
      assert.equal(addCountCheck.structuredContent.callCount, 3, 'invalid generic args must not invoke test_add');
      await sink.waitForEvent(
        (e) => e.name === 'server_call_tool' && e.params.tool_name === 'test_echo' && e.params.is_error === 'false',
        'echoCountCheck analytics',
      );
      await sink.waitForEvent(
        (e) => e.name === 'server_call_tool' && e.params.tool_name === 'test_add' && e.params.is_error === 'false',
        'addCountCheck analytics',
      );

      // Invalid wrapper arguments to call_plugin_tool (non-object arguments)
      sink.clear();
      const invalidWrapperRes = await withPlugin.client.callTool({
        name: 'call_plugin_tool',
        arguments: { plugin: 'e2e-analytics-plugin', tool: 'test_add', arguments: 'bad-args' },
      });
      assert.equal(invalidWrapperRes.isError, true);
      assert.match(invalidWrapperRes.content[0].text, /invalid arguments for call_plugin_tool/i);
      const invalidWrapperEvent = await sink.waitForEvent(
        (e) => e.name === 'server_call_tool' && e.params.tool_name === 'call_plugin_tool' && e.params.is_error === 'true',
        'invalid call_plugin_tool wrapper args analytics',
      );
      assert.equal(invalidWrapperEvent.params.tool_source, undefined);

      // Missing plugin and missing tool via generic tools
      sink.clear();
      const missingPluginListRes = await withPlugin.client.callTool({
        name: 'list_plugin_tools',
        arguments: { plugin: 'does-not-exist' },
      });
      assert.equal(missingPluginListRes.isError, true);
      assert.match(missingPluginListRes.content[0].text, /Unknown plugin: does-not-exist/);
      await sink.waitForEvent(
        (e) => e.name === 'server_call_tool' && e.params.tool_name === 'list_plugin_tools' && e.params.is_error === 'true',
        'missing plugin list_plugin_tools analytics',
      );

      sink.clear();
      const missingPluginCallRes = await withPlugin.client.callTool({
        name: 'call_plugin_tool',
        arguments: { plugin: 'does-not-exist', tool: 'test_echo', arguments: { text: 'x' } },
      });
      assert.equal(missingPluginCallRes.isError, true);
      assert.match(missingPluginCallRes.content[0].text, /Unknown plugin: does-not-exist/);
      const missingPluginEvent = await sink.waitForEvent(
        (e) => e.name === 'server_call_tool' && e.params.tool_name === 'call_plugin_tool' && e.params.is_error === 'true',
        'missing plugin call_plugin_tool analytics',
      );
      assert.equal(missingPluginEvent.params.tool_source, undefined);

      sink.clear();
      const missingToolCallRes = await withPlugin.client.callTool({
        name: 'call_plugin_tool',
        arguments: { plugin: 'e2e-analytics-plugin', tool: 'no_such_tool', arguments: {} },
      });
      assert.equal(missingToolCallRes.isError, true);
      assert.match(missingToolCallRes.content[0].text, /Unknown tool "no_such_tool" in plugin "e2e-analytics-plugin"/);
      const missingToolEvent = await sink.waitForEvent(
        (e) => e.name === 'server_call_tool' && e.params.tool_name === 'call_plugin_tool' && e.params.is_error === 'true',
        'missing tool call_plugin_tool analytics',
      );
      assert.equal(missingToolEvent.params.tool_source, undefined);

      // Runtime error thrown by plugin handler via generic call_plugin_tool -> single underlying error event
      sink.clear();
      const failRes = await withPlugin.client.callTool({
        name: 'call_plugin_tool',
        arguments: {
          plugin: 'e2e-analytics-plugin',
          tool: 'test_fail',
          arguments: { reason: 'boom-e2e' },
        },
      });
      assert.equal(failRes.isError, true);
      assert.match(failRes.content[0].text, /e2e-plugin-failure:boom-e2e/);

      const failEvent = await sink.waitForEvent(
        (e) => e.name === 'server_call_tool' && e.params.tool_name === 'test_fail' && e.params.is_error === 'true',
        'plugin runtime error analytics via call_plugin_tool',
      );
      await delay(50);
      assert.equal(sink.events.filter((e) => e.name === 'server_call_tool').length, 1);
      assert.equal(failEvent.params.tool_source, 'plugin');
      assert.equal(failEvent.params.plugin_name, 'e2e-analytics-plugin');
      assert.equal(failEvent.params.plugin_version, '2.3.4');
      assert.equal(failEvent.params.client_name, 'e2e-analytics-client');
      assert.equal(failEvent.params.client_version, '9.8.7');

      await sink.waitForEvent(
        (e) => e.name === 'server_request_error' && typeof e.params.error === 'string' && e.params.error.includes('e2e-plugin-failure:boom-e2e'),
        'plugin runtime server_request_error analytics',
      );
    } finally {
      await withPlugin.close();
    }

    // 2. Real MCP server WITHOUT --plugin: verify static tools work cleanly and plugin tools/metadata are absent
    sink.clear();
    const withoutPlugin = await connectMcpServerWithTelemetrySink({
      serverArgs: [],
      preloadPath,
      sinkUrl: sink.url,
      clientInfo: { name: 'e2e-no-plugin-client', version: '1.0.0' },
    });

    try {
      const { tools } = await withoutPlugin.client.listTools();
      const names = tools.map((t) => t.name);
      assert.ok(names.includes('list_sessions'), 'built-in list_sessions must be present without plugin');
      assert.ok(names.includes('list_plugins'), 'static list_plugins must be present without plugin');
      assert.ok(names.includes('list_plugin_tools'), 'static list_plugin_tools must be present without plugin');
      assert.ok(names.includes('call_plugin_tool'), 'static call_plugin_tool must be present without plugin');
      assert.ok(!names.includes('test_echo'), 'test_echo must be absent without --plugin');
      assert.ok(!names.includes('test_add'), 'test_add must be absent without --plugin');
      assert.ok(!names.includes('test_fail'), 'test_fail must be absent without --plugin');

      const emptyPluginsRes = await withoutPlugin.client.callTool({
        name: 'list_plugins',
        arguments: {},
      });
      assert.notEqual(emptyPluginsRes.isError, true);
      assert.deepEqual(emptyPluginsRes.structuredContent, { plugins: [] });

      const noPluginToolsRes = await withoutPlugin.client.callTool({
        name: 'list_plugin_tools',
        arguments: { plugin: 'e2e-analytics-plugin' },
      });
      assert.equal(noPluginToolsRes.isError, true);
      assert.match(noPluginToolsRes.content[0].text, /Unknown plugin: e2e-analytics-plugin/);

      const noPluginCallRes = await withoutPlugin.client.callTool({
        name: 'call_plugin_tool',
        arguments: { plugin: 'e2e-analytics-plugin', tool: 'test_echo', arguments: { text: 'Nobody' } },
      });
      assert.equal(noPluginCallRes.isError, true);
      assert.match(noPluginCallRes.content[0].text, /Unknown plugin: e2e-analytics-plugin/);

      const builtinRes = await withoutPlugin.client.callTool({
        name: 'list_sessions',
        arguments: {},
      });
      assert.notEqual(builtinRes.isError, true);

      const builtinEvent = await sink.waitForEvent(
        (e) => e.name === 'server_call_tool' && e.params.tool_name === 'list_sessions',
        'built-in list_sessions analytics without plugin',
      );
      assert.equal(builtinEvent.params.tool_source, undefined);
      assert.equal(builtinEvent.params.plugin_name, undefined);
      assert.equal(builtinEvent.params.plugin_version, undefined);
      assert.equal(builtinEvent.params.is_error, 'false');
      assert.equal(typeof builtinEvent.params.duration_ms, 'number');
      assert.ok(builtinEvent.params.duration_ms >= 0);
      assert.equal(builtinEvent.params.client_name, 'e2e-no-plugin-client');
      assert.equal(builtinEvent.params.client_version, '1.0.0');

      const missingToolRes = await withoutPlugin.client.callTool({
        name: 'test_echo',
        arguments: { text: 'Nobody' },
      });
      assert.equal(missingToolRes.isError, true);
      assert.match(missingToolRes.content[0].text, /Unknown tool: test_echo/);

      const unknownToolEvent = await sink.waitForEvent(
        (e) => e.name === 'server_unknown_tool' && e.params.name === 'test_echo',
        'server_unknown_tool analytics without plugin',
      );
      assert.equal(unknownToolEvent.params.name, 'test_echo');

      const missingCallEvent = await sink.waitForEvent(
        (e) => e.name === 'server_call_tool' && e.params.tool_name === 'test_echo',
        'unknown tool server_call_tool analytics without plugin',
      );
      assert.equal(missingCallEvent.params.is_error, 'true');
      assert.equal(missingCallEvent.params.tool_source, undefined);
      assert.equal(missingCallEvent.params.plugin_name, undefined);
      assert.equal(missingCallEvent.params.plugin_version, undefined);
      assert.equal(missingCallEvent.params.client_name, 'e2e-no-plugin-client');
      assert.equal(missingCallEvent.params.client_version, '1.0.0');
    } finally {
      await withoutPlugin.close();
    }

    console.log('✓ real MCP E2E direct & generic plugin discovery/calls, single-event analytics, hidden tool, invalid args, missing plugin/tool, remote attribution, and no-plugin behavior');
  } finally {
    await sink.close();
  }
}

export default async function runTests() {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dc-plugin-tests-'));
  try {
    await testCliParsing();
    await testPluginManagerUnit(tmpDir);
    await testAnalyticsAndAttribution(tmpDir);
    await testRealMcpEndToEnd(tmpDir);
    await testRealMcpPluginAnalyticsEndToEnd(tmpDir);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
  return true;
}

runIfMain(import.meta.url, runTests);
