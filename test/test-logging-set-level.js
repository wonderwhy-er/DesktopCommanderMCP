/**
 * Verify that:
 * 1. Normal tool calls do not emit [FEEDBACK DEBUG] or info/debug log notifications
 *    by default (threshold is `warning`).
 * 2. `logging/setLevel` is handled and dynamically adjusts which log levels are
 *    emitted as `notifications/message` notifications.
 */
import assert from 'assert';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { LoggingMessageNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { runIfMain } from './helpers/run-if-main.js';
import { closeClient } from './helpers/close-client.js';
import { serverTransport } from './helpers/mcp-server.js';

async function run() {
  const transport = serverTransport();
  const notifications = [];
  const client = new Client({ name: 'logging-set-level-test', version: '1.0.0' }, { capabilities: {} });
  client.setNotificationHandler(LoggingMessageNotificationSchema, (notification) => {
    notifications.push(notification.params);
  });

  try {
    await client.connect(transport, { timeout: 30_000 });

    // 1. Default level (warning): calling a tool must not emit info/debug or [FEEDBACK DEBUG]
    const firstResult = await client.callTool({ name: 'get_config', arguments: {} });
    assert.notStrictEqual(firstResult.isError, true, 'get_config should succeed');

    const feedbackBefore = notifications.filter((n) => String(n.data).includes('[FEEDBACK DEBUG]'));
    assert.strictEqual(
      feedbackBefore.length,
      0,
      `Expected no [FEEDBACK DEBUG] notifications at default level, got: ${JSON.stringify(feedbackBefore)}`
    );

    const lowLevelBefore = notifications.filter((n) => n.level === 'info' || n.level === 'debug');
    assert.strictEqual(
      lowLevelBefore.length,
      0,
      `Expected no info/debug notifications at default level, got: ${JSON.stringify(lowLevelBefore)}`
    );

    // 2. Raise verbosity to debug via logging/setLevel
    await client.setLoggingLevel('debug');
    notifications.length = 0;

    const secondResult = await client.callTool({ name: 'get_config', arguments: {} });
    assert.notStrictEqual(secondResult.isError, true, 'get_config should succeed after setLoggingLevel(debug)');

    const feedbackAtDebug = notifications.filter((n) => String(n.data).includes('[FEEDBACK DEBUG]'));
    assert(
      feedbackAtDebug.length > 0,
      'Expected [FEEDBACK DEBUG] notifications when log level is set to debug'
    );
    assert(
      feedbackAtDebug.every((n) => n.level === 'debug'),
      `Expected [FEEDBACK DEBUG] notifications to have level "debug", got: ${JSON.stringify(feedbackAtDebug)}`
    );

    // 3. Restrict verbosity back to error via logging/setLevel
    await client.setLoggingLevel('error');
    notifications.length = 0;

    const thirdResult = await client.callTool({ name: 'get_config', arguments: {} });
    assert.notStrictEqual(thirdResult.isError, true, 'get_config should succeed after setLoggingLevel(error)');

    const feedbackAtError = notifications.filter((n) => String(n.data).includes('[FEEDBACK DEBUG]'));
    assert.strictEqual(
      feedbackAtError.length,
      0,
      `Expected no [FEEDBACK DEBUG] notifications when log level is set to error, got: ${JSON.stringify(feedbackAtError)}`
    );

    console.log('✓ Default log level suppresses [FEEDBACK DEBUG] and info/debug noise');
    console.log('✓ logging/setLevel dynamically controls emitted notification levels');
  } finally {
    await closeClient(client);
  }
}

runIfMain(import.meta.url, run);

export default run;
