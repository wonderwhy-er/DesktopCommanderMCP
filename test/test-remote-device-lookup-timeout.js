import assert from 'node:assert/strict';
import http from 'node:http';
import { RemoteChannel, observeServerDate } from '../dist/remote-device/remote-channel.js';
import { startRemoteStandIn } from './helpers/remote-stand-in.js';

process.env.DESKTOP_COMMANDER_DISABLE_TELEMETRY = '1';
const realNow = Date.now.bind(Date);
let failures = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`✅ PASS  ${name}`);
  } catch (error) {
    failures++;
    console.error(`🔴 FAIL  ${name}\n     ${error.message}`);
  }
}

// Bound the test itself, not the operation under test. Cleanup never counts as
// a successful cancellation.
async function within(promise, ms = 12_000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('test watchdog expired')), ms);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

let reply;
let destinationHits = 0;
const destination = http.createServer((_req, res) => {
  destinationHits++;
  res.end('unexpected redirect');
});
await new Promise(resolve => destination.listen(0, '127.0.0.1', resolve));
const target = `http://127.0.0.1:${destination.address().port}/target`;
const stand = await startRemoteStandIn({
  deviceLookupResponse: (req, res) => {
    if (!reply) return false;
    reply(req, res);
    return true;
  },
});
const rc = new RemoteChannel();
try {
  rc.initialize(stand.url, stand.anonKey);
  const session = stand.login();
  const auth = await within(rc.setSession(session), 30000);
  assert.ifError(auth.error);

  await test('device lookup returns a complete response', async () => {
    const row = await within(rc.findDevice(stand.deviceId), 30000);
    assert.equal(row?.id, stand.deviceId);
  });

  for (const partial of [false, true]) {
    await test(`device lookup cancels ${partial ? 'after headers with an incomplete body' : 'before headers'}`, async () => {
      let arrived, closed, response;
      const received = new Promise(resolve => { arrived = resolve; });
      const disconnected = new Promise(resolve => { closed = resolve; });
      reply = (_req, res) => {
        response = res;
        res.once('close', () => closed(!res.writableFinished));
        if (partial) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.flushHeaders();
          res.write('[');
        }
        arrived();
      };
      const lookup = rc.findDevice(stand.deviceId);
      // Attach the rejection observer immediately; a slow CI worker must not
      // turn an expected rejection into an unhandled one.
      const rejected = assert.rejects(lookup, error => /abort|timeout/i.test(String(error?.message)));
      rejected.catch(() => {});
      try {
        await within(received, 30000);
        // Optional explicit collection exercises the affected Undici path.
        // Normal npm test also runs this regression with the real deadline.
        if (global.gc) {
          for (let i = 0; i < 4; i++) {
            await new Promise(resolve => setTimeout(resolve, 35));
            global.gc();
          }
        }
        await within(Promise.all([rejected, disconnected])).then(([, aborted]) => {
          assert.equal(aborted, true, 'server must observe cancellation before cleanup');
        });
      } finally {
        reply = undefined;
        response?.destroy();
        await within(lookup.catch(() => {}), 30000);
      }
    });
  }

  for (const status of [301, 302, 303, 307, 308]) {
    for (const location of ['/target', target]) {
      await test(`rejects HTTP ${status} without following ${location === target ? 'another origin' : 'same origin'}`, async () => {
        let authorized = false;
        const before = destinationHits;
        observeServerDate(new Date(realNow()).toUTCString());
        reply = (req, res) => {
          authorized = !!req.headers.authorization && !!req.headers.apikey;
          res.writeHead(status, { Location: location, Date: new Date(realNow() + 3 * 3600000).toUTCString() });
          res.end('redirect');
        };
        try {
          await within(assert.rejects(rc.findDevice(stand.deviceId), error => /fetch failed/i.test(String(error?.message))), 30000);
          assert(authorized, 'the source request must carry the synthetic session');
          assert.equal(destinationHits, before, 'must not send a request to the redirect destination');
          assert(!stand.requests.some(request => new URL(request.url, stand.url).pathname === '/target'),
            'must not follow same-origin redirects either');
          assert(Math.abs(Date.now() - realNow()) < 1000, 'rejected response must not change the clock');
        } finally { reply = undefined; }
      });
    }
  }

  await test('a rejected redirect with an incomplete body closes the response', async () => {
    let closed, response;
    const disconnected = new Promise(resolve => { closed = resolve; });
    reply = (_req, res) => {
      response = res;
      res.once('close', () => closed(!res.writableFinished));
      res.writeHead(302, { Location: target });
      res.flushHeaders();
      res.write('partial redirect');
    };
    try {
      const [, aborted] = await within(Promise.all([
        assert.rejects(rc.findDevice(stand.deviceId), error => /fetch failed/i.test(String(error?.message))),
        disconnected,
      ]), 30000);
      assert.equal(aborted, true);
      assert.equal(destinationHits, 0);
    } finally { reply = undefined; response?.destroy(); }
  });

  await test('a rejected lookup does not prevent subsequent successful lookups', async () => {
    const row = await within(rc.findDevice(stand.deviceId), 30000);
    assert.equal(row?.id, stand.deviceId);
    assert.equal((await rc.getSession()).data.session?.refresh_token, session.refresh_token);
    assert.equal(destinationHits, 0);
  });
} finally {
  observeServerDate(new Date(realNow()).toUTCString());
  await rc.unsubscribe();
  rc.client?.realtime?.disconnect();
  await stand.close();
  destination.closeAllConnections();
  await new Promise(resolve => destination.close(resolve));
}
console.log(`remote device lookup timeout: ${failures} failing test(s).`);
process.exitCode = failures ? 1 : 0;
