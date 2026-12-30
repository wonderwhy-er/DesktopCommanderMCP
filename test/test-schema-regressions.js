import assert from 'node:assert/strict';
import { StartProcessArgsSchema } from '../dist/tools/schemas.js';

for (const command of ['echo ok', 'node:local']) {
  const request = StartProcessArgsSchema.parse({ command });
  assert.equal(request.timeout_ms, undefined, 'let the selected runtime apply its default');
  assert.equal(StartProcessArgsSchema.parse({ command, timeout_ms: 250 }).timeout_ms, 250);
}
