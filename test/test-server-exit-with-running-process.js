/**
 * The server ends once its client is gone: a process it started, and that still
 * runs, does not keep it. The client here only closes the pipe, as one that
 * crashed does; the SDK client also sends a signal, which would hide a server
 * that stays.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { cleanUpProcesses, createPidDir, isRunning, processTreeCommand, readTreePids } from './helpers/process-tree.js';
import { ROOT } from './helpers/node-test-runner.js';
import { waitUntil } from './helpers/wait.js';

// The server ends about a second after stdin closes; a loaded machine gets more
const EXIT_DEADLINE_MS = 30_000;

/** Starts the built server and returns it with a function that sends one request and waits for its answer */
async function startServer() {
  const server = spawn(process.execPath, [path.join(ROOT, 'dist/index.js'), '--no-onboarding'], {
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const answers = new Map();
  readline.createInterface({ input: server.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    if (message.id !== undefined) answers.set(message.id, message.result);
  });
  const send = (message) => server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const request = async (id, method, params) => {
    send({ id, method, params });
    await waitUntil(() => answers.has(id), EXIT_DEADLINE_MS, `the server answers ${method}`);
    return answers.get(id);
  };
  try {
    await request(1, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'exit-test', version: '1.0.0' },
    });
  } catch (error) {
    cleanUpProcesses([server.pid]);
    throw error;
  }
  send({ method: 'notifications/initialized' });
  return { server, request };
}

test('the server ends when stdin closes while a started process runs', async () => {
  const pidDir = createPidDir();
  const { server, request } = await startServer();
  let treePids = [];
  try {
    const started = await request(2, 'tools/call', {
      name: 'start_process',
      arguments: { command: processTreeCommand(pidDir, 1), timeout_ms: 1000 },
    });
    assert.notEqual(started.isError, true, started.content[0].text);
    treePids = await readTreePids(pidDir, 1);

    server.stdin.end();
    await waitUntil(() => server.exitCode !== null, EXIT_DEADLINE_MS, 'the server exits');
    assert.equal(server.exitCode, 0);
    assert.ok(isRunning(treePids[0]), 'the started process is left alone');
  } finally {
    cleanUpProcesses([server.pid, ...treePids], [pidDir]);
  }
});

test('a call in progress when stdin closes is still answered', async () => {
  const { server, request } = await startServer();
  try {
    const answer = request(2, 'tools/call', {
      name: 'start_process',
      arguments: { command: 'node -e "setTimeout(() => console.log(\'late-line\'), 1500)"', timeout_ms: 20_000 },
    });
    server.stdin.end();
    assert.match((await answer).content[0].text, /late-line/);
  } finally {
    cleanUpProcesses([server.pid]);
  }
});
