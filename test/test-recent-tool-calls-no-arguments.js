/** MCP makes `arguments` optional in tools/call, so a tool without required parameters answers without it. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { handleGetRecentToolCalls } from '../dist/handlers/history-handlers.js';

test('get_recent_tool_calls answers a call without arguments', async () => {
  const answer = await handleGetRecentToolCalls(undefined);
  assert.notEqual(answer.isError, true, answer.content[0].text);
  assert.match(answer.content[0].text, /^Tool Call History \(\d+ results, \d+ total in memory\)/);
});

test('get_recent_tool_calls still refuses a parameter of the wrong type', async () => {
  const answer = await handleGetRecentToolCalls({ maxResults: 'many' });
  assert.equal(answer.isError, true);
  assert.match(answer.content[0].text, /maxResults/);
});
