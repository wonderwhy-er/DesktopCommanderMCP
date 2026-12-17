import http from 'http';
import { WebSocketServer } from 'ws';

/**
 * A local stand-in for the services a remote device talks to, so a real
 * device process (dist/remote-device/device.js) can be started, restarted and
 * watched without the network:
 *
 * - mcp.desktopcommander.app: /api/mcp-info points the device at this server
 *   as its Supabase; /device/start refuses, so a device that falls back to the
 *   device-code flow fails at once instead of opening a browser. Each such
 *   request is counted: it is the flow a headless host cannot complete.
 *   /device/rollouts answers `rollouts` to a live access token, 401 otherwise.
 * - GoTrue (/auth/v1): refresh tokens rotate on every refresh and are checked
 *   the way GoTrue checks them (supabase/auth, internal/tokens/service.go,
 *   RefreshTokenGrant):
 *     - the session's current token: a new one is issued, the old one is spent
 *     - the token just before the current one: the current one is handed back,
 *       nothing new is issued ("the client was not able to store the result")
 *     - any older token: "Invalid Refresh Token: Already Used", and the
 *       session is revoked
 *   GoTrue can also accept older tokens for a few seconds after a refresh
 *   (security.refresh_token_reuse_interval, set per project). That window is
 *   0 here unless a test sets it, so a quick restart cannot hide a token that
 *   is too old.
 *   Access tokens are JWTs that live `accessTtlSec` seconds.
 * - PostgREST (/rest/v1): the device's mcp_devices row and the mcp_remote_calls
 *   rows in `calls` (none unless a test adds them), behind the access token. A
 *   claim or a result write is kept on the row, and a claim is answered with
 *   the whole row.
 * - Realtime: the websocket is refused. The device then reports itself
 *   registered but not reachable, which is enough for the session under test.
 *   With `channel`, the websocket opens and every channel message (the join,
 *   presence, a new access token) is acknowledged, so the device becomes
 *   reachable and claims the pending rows in `calls`.
 *
 * For `remote --report`, which only probes these services and uploads a zip,
 * options that are all off by default:
 * - serverAheadSec: every answer's Date header runs that many seconds ahead
 * - diagnostics: /api/mcp-info names this stand-in's POST /diagnostics as the
 *   upload address (diagnosticsUrl), and each upload there is kept in
 *   `uploads` and answered with `reportId`, as the diagnostics Worker does
 * - realtime: the websocket opens and phoenix heartbeats are answered
 * A test can also point mcp-info at another Supabase (supabaseUrl) and set the
 * REST root's status (restRootStatus). Every request is kept in `requests`.
 */

const USER = {
  id: '6b1a4a5e-0000-4000-8000-000000000695',
  aud: 'authenticated',
  role: 'authenticated',
  email: 'device-owner@example.com',
  app_metadata: { provider: 'email' },
  user_metadata: {},
  created_at: '2026-01-01T00:00:00Z',
};

const base64url = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

export async function startRemoteStandIn({
  accessTtlSec = 3600, reuseIntervalSec = 0, serverAheadSec = 0, diagnostics = false, realtime = false, channel = false,
  hostedSupabase = false,
} = {}) {
  const deviceId = 'b6f0a1c2-0000-4000-8000-000000000695';
  const anonKey = 'stand-in-anon-key';
  /** Set by failUploads(): { count, status, message } */
  let uploadFailure = null;
  /** session id -> { counter, tokens (by generation), revoked, lastRefreshedAt } */
  const sessions = new Map();
  /** refresh token -> { sessionId, generation } */
  const refreshTokens = new Map();
  let nextSessionId = 1;
  let failDeviceLookups = 0;
  let failRefreshes = 0;
  let failRefreshStatus = 500;
  /** Set by holdDeviceLookups(): { waiting: responders, arrived() } */
  let deviceLookupHold = null;

  const standIn = {
    url: '',
    anonKey,
    deviceId,
    userId: USER.id,
    /** Every refresh request, in order: { generation, outcome } */
    refreshes: [],
    /** Requests for the device-code flow */
    deviceFlowRequests: 0,
    revocations: [],
    revokeStatus: 200,
    confirmMqttRevocation: true,
    /** Requests this stand-in has no answer for */
    unexpected: [],
    /** Every request, in order: { method, url, apikey }; a websocket upgrade has method UPGRADE */
    requests: [],
    accessTtlSec,
    reuseIntervalSec,
    serverAheadSec,
    /** The Supabase address mcp-info names; null: this stand-in */
    supabaseUrl: null,
    /** The status the REST root (/rest/v1/) answers; null: as any table without a session, 401 */
    restRootStatus: null,
    /** The upload address mcp-info names (with `diagnostics`: this stand-in's /diagnostics); undefined: none */
    diagnosticsUrl: undefined,
    /** The report id an upload is answered with */
    reportId: 'R7KQ2M4X',
    /** What /device/rollouts answers for the signed-in user: { name: on/off } */
    rollouts: {},
    deviceBackendApi: false,
    deviceUpdates: [],
    /** The mcp_remote_calls rows, as the server writes them */
    calls: [],
    /** Every upload to /diagnostics: { url, headers, body (a Buffer) } */
    uploads: [],
    /** Phoenix heartbeats answered on the realtime websocket */
    heartbeatsAnswered: 0,

    /**
     * A session as a completed device authorization hands it over.
     * accessExpiresInSec overrides the access token's lifetime; a negative
     * value gives one that has already expired (a device that was down longer
     * than that).
     */
    login({ accessExpiresInSec } = {}) {
      const sessionId = `session-${nextSessionId++}`;
      sessions.set(sessionId, { counter: 0, tokens: [], revoked: false, lastRefreshedAt: 0 });
      const refresh_token = issueRefreshToken(sessionId, 0);
      return { access_token: issueAccessToken(sessionId, accessExpiresInSec), refresh_token };
    },

    /** Generation of a refresh token within its session (0 = the one login issued), or -1 */
    generationOf(refreshToken) {
      return refreshTokens.get(refreshToken)?.generation ?? -1;
    },

    /** The session's current generation: how many times it has rotated */
    currentGeneration(refreshToken) {
      const known = refreshTokens.get(refreshToken);
      return known ? sessions.get(known.sessionId).counter : -1;
    },

    /** Refreshes that issued a new token */
    rotations() {
      return standIn.refreshes.filter((r) => r.outcome === 'rotated').length;
    },

    /** The next `count` device lookups answer with a server error */
    failDeviceLookups(count) {
      failDeviceLookups = count;
    },

    /** The next `count` refreshes answer `status` without rotating anything */
    failRefreshes(count, status = 500) {
      failRefreshes = count;
      failRefreshStatus = status;
    },

    /**
     * The next `count` uploads answer `status`, with the Worker's
     * { code, message } when `message` is given and an empty object when not
     */
    failUploads(count, status, message = null) {
      uploadFailure = { count, status, message };
    },

    /**
     * Device lookups get no answer until release(). A starting device looks its
     * saved device up after loading device.json and before saving it again, so
     * this holds it in between. `reached` resolves at the first held lookup.
     */
    holdDeviceLookups() {
      let reached;
      const hold = { waiting: [], reached: new Promise((resolve) => { reached = resolve; }) };
      hold.arrived = () => reached();
      deviceLookupHold = hold;
      return {
        reached: hold.reached,
        release() {
          if (deviceLookupHold === hold) deviceLookupHold = null;
          for (const respond of hold.waiting.splice(0)) respond();
        },
      };
    },

    /** One line for assertion messages */
    describe() {
      const outcomes = standIn.refreshes.map((r) => `${r.generation}:${r.outcome}`).join(' ') || 'none';
      return `refreshes (generation presented:outcome) ${outcomes}; device-code flow requests ${standIn.deviceFlowRequests}`
        + (standIn.unexpected.length ? `; unanswered ${standIn.unexpected.join(', ')}` : '');
    },

    close() {
      for (const client of sockets?.clients ?? []) client.terminate();
      sockets?.close();
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };

  function issueRefreshToken(sessionId, generation) {
    const token = `rt-${sessionId}-${generation}-${Math.random().toString(36).slice(2, 10)}`;
    sessions.get(sessionId).tokens[generation] = token;
    refreshTokens.set(token, { sessionId, generation });
    return token;
  }

  function issueAccessToken(sessionId, expiresInSec = standIn.accessTtlSec) {
    const iat = Math.floor(Date.now() / 1000);
    return [
      base64url({ alg: 'HS256', typ: 'JWT' }),
      base64url({ sub: USER.id, email: USER.email, aud: 'authenticated', role: 'authenticated', session_id: sessionId, iat, exp: iat + expiresInSec }),
      Buffer.from('stand-in-signature').toString('base64url'),
    ].join('.');
  }

  /** The session of a live access token from an Authorization header, or null */
  function sessionOfBearer(request) {
    const token = (request.headers.authorization || '').replace(/^Bearer /, '');
    try {
      const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
      const session = sessions.get(claims.session_id);
      if (!session || session.revoked || claims.exp * 1000 <= Date.now()) return null;
      return session;
    } catch {
      return null;
    }
  }

  function refresh(presented) {
    const known = refreshTokens.get(presented);
    const session = known && sessions.get(known.sessionId);
    const record = { generation: known ? known.generation : -1, outcome: '' };
    standIn.refreshes.push(record);

    if (!known) {
      record.outcome = 'not-found';
      return [400, { code: 'refresh_token_not_found', message: 'Invalid Refresh Token: Refresh Token Not Found' }];
    }
    if (failRefreshes > 0) {
      failRefreshes--;
      record.outcome = `failed-${failRefreshStatus}`;
      return [failRefreshStatus, { code: 'unexpected_failure', message: 'stand-in: refresh failed on purpose' }];
    }

    const behind = session.counter - known.generation;
    const withinReuseInterval = Date.now() - session.lastRefreshedAt < standIn.reuseIntervalSec * 1000;
    if (session.revoked || (behind > 1 && !withinReuseInterval)) {
      session.revoked = true;
      record.outcome = 'already-used';
      return [400, { code: 'refresh_token_already_used', message: 'Invalid Refresh Token: Already Used' }];
    }
    if (behind === 0) {
      session.counter++;
      issueRefreshToken(known.sessionId, session.counter);
      record.outcome = 'rotated';
    } else {
      record.outcome = behind === 1 ? 'previous-accepted' : 'reuse-interval';
    }
    session.lastRefreshedAt = Date.now();
    const expiresAt = Math.floor(Date.now() / 1000) + standIn.accessTtlSec;
    return [200, {
      access_token: issueAccessToken(known.sessionId),
      token_type: 'bearer',
      expires_in: standIn.accessTtlSec,
      expires_at: expiresAt,
      refresh_token: session.tokens[session.counter],
      user: USER,
    }];
  }

  /** The diagnostics Worker: { id } for a stored report, or its error */
  function upload(request, raw) {
    standIn.uploads.push({ url: request.url, headers: request.headers, body: raw });
    if (uploadFailure?.count > 0) {
      uploadFailure.count--;
      const { status, message } = uploadFailure;
      return [status, message === null ? {} : { code: status, message }];
    }
    return [200, { id: standIn.reportId }];
  }

  function handle(request, body, raw) {
    const url = new URL(request.url, standIn.url);
    const route = `${request.method} ${url.pathname}`;

    if (route === 'GET /api/mcp-info') {
      return [200, {
        supabaseUrl: standIn.supabaseUrl ?? standIn.url,
        supabasePublishableKey: anonKey,
        deviceBackendApi: standIn.deviceBackendApi,
        diagnosticsUrl: standIn.diagnosticsUrl,
      }];
    }
    if (diagnostics && route === 'POST /diagnostics') {
      return upload(request, raw);
    }
    if (standIn.restRootStatus !== null && route === 'GET /rest/v1/') {
      return [standIn.restRootStatus, {}];
    }
    if (route === 'POST /device/start' || route === 'POST /device/poll') {
      standIn.deviceFlowRequests++;
      return [503, { error_description: 'stand-in: the device-code flow needs a person at a browser' }];
    }
    if (route === 'GET /device/rollouts') {
      return sessionOfBearer(request) ? [200, { rollouts: standIn.rollouts }] : [401, { error: 'invalid token' }];
    }
    if (route === 'POST /device/revoke') {
      const session = sessionOfBearer(request);
      if (!session) return [401, { error: 'unauthorized' }];
      if (JSON.parse(body).device_id !== deviceId) return [404, { error: 'not_found' }];
      if (standIn.revokeStatus !== 200) return [standIn.revokeStatus, { error: 'revoke_failed' }];
      if (!standIn.confirmMqttRevocation) return [200, { success: true }];
      standIn.revocations.push(deviceId);
      session.revoked = true;
      return [200, { success: true, mqtt_revoked: true }];
    }
    if ((route === 'POST /auth/v1/token' || route === 'POST /device/auth/v1/token') && url.searchParams.get('grant_type') === 'refresh_token') {
      return refresh(JSON.parse(body || '{}').refresh_token);
    }
    if (route === 'GET /auth/v1/user' || route === 'GET /device/auth/v1/user') {
      return sessionOfBearer(request)
        ? [200, USER]
        : [403, { code: 'bad_jwt', message: 'invalid JWT: token is expired or its session has ended' }];
    }
    if (route === 'GET /device/diagnostics') {
      return [200, { rest: { status: 200, ms: 1 }, realtime: { openedMs: 1, heartbeat: true, heartbeatMs: 2 } }];
    }
    const devicePath = `/device/${deviceId}`;
    if (url.pathname === devicePath || url.pathname.startsWith(devicePath + '/')) {
      if (!sessionOfBearer(request)) return [401, { error: 'invalid token' }];
      const device = { id: deviceId, device_name: 'stand-in-host' };
      if (url.pathname === devicePath) {
        if (request.method === 'GET') return [200, { data: device, error: null }];
        if (request.method === 'PATCH') {
          standIn.deviceUpdates.push(JSON.parse(body));
          return [200, { data: [device], error: null }];
        }
      }
      if (route === `GET ${devicePath}/calls/pending`) {
        standIn.onBackendPending?.();
        standIn.onBackendPending = undefined;
        const data = standIn.calls.filter(call => call.status === 'pending').map(({ id, device_id }) => ({ id, device_id }));
        return [200, { data, error: null }];
      }
      const result = standIn.calls.find(call => route === `POST ${devicePath}/calls/${call.id}/result`);
      if (result && result.status === 'executing') {
        Object.assign(result, JSON.parse(body));
        return [200, { data: null, error: null }];
      }
    }
    const claim = url.pathname.match(/^\/device\/([^/]+)\/calls\/([^/]+)\/claim$/);
    if (request.method === 'POST' && claim) {
      if (!sessionOfBearer(request)) return [401, { error: 'invalid token' }];
      const call = standIn.calls.find((row) => row.id === decodeURIComponent(claim[2]) && row.device_id === decodeURIComponent(claim[1]) && row.status === 'pending');
      if (call) call.status = 'executing';
      return [200, { data: call ? [{ ...call }] : [], error: null }];
    }
    if (url.pathname.startsWith('/rest/v1/')) {
      if (!sessionOfBearer(request)) {
        return [401, { code: 'PGRST301', message: 'JWT expired', details: null, hint: null }];
      }
      const table = url.pathname.slice('/rest/v1/'.length);
      if (table === 'mcp_devices' && request.method === 'GET') {
        if (failDeviceLookups > 0) {
          failDeviceLookups--;
          return [500, { code: 'XX000', message: 'stand-in: device lookup failed on purpose', details: null, hint: null }];
        }
        return [200, [{ id: deviceId, device_name: 'stand-in-host' }]];
      }
      if (table === 'mcp_devices' && request.method === 'PATCH') {
        const representation = /return=representation/.test(request.headers.prefer || '');
        return representation ? [200, [{ id: deviceId, device_name: 'stand-in-host' }]] : [204, null];
      }
      if (table === 'mcp_remote_calls' && request.method === 'GET') {
        // What a device that just became reachable asks for: its pending rows
        return [200, standIn.calls.filter((call) => call.status === 'pending').map(({ id, device_id }) => ({ id, device_id }))];
      }
      if (table === 'mcp_remote_calls' && request.method === 'PATCH') {
        const call = standIn.calls.find((candidate) => url.searchParams.get('id') === `eq.${candidate.id}`);
        if (call) Object.assign(call, JSON.parse(body || '{}'));
        const representation = /return=representation/.test(request.headers.prefer || '');
        return representation ? [200, call ? [{ ...call }] : []] : [204, null];
      }
    }
    standIn.unexpected.push(route);
    return [404, { message: `stand-in: no route for ${route}` }];
  }

  const server = http.createServer((request, response) => {
    standIn.requests.push({ method: request.method, url: request.url, apikey: request.headers.apikey });
    const chunks = [];
    request.on('data', (chunk) => { chunks.push(chunk); });
    request.on('end', () => {
      const raw = Buffer.concat(chunks);
      const respond = () => {
        const [status, payload] = handle(request, raw.toString('utf8'), raw);
        if (standIn.serverAheadSec) {
          response.setHeader('Date', new Date(Date.now() + standIn.serverAheadSec * 1000).toUTCString());
        }
        response.writeHead(status, {
          'Content-Type': 'application/json',
          // Error bodies carry `code`, the shape auth-js reads from API version 2024-01-01 on
          'X-Supabase-Api-Version': '2024-01-01',
        });
        response.end(payload === null ? undefined : JSON.stringify(payload));
      };
      const isDeviceLookup = request.method === 'GET' && new URL(request.url, standIn.url).pathname === '/rest/v1/mcp_devices';
      if (deviceLookupHold && isDeviceLookup) {
        deviceLookupHold.waiting.push(respond);
        deviceLookupHold.arrived();
        return;
      }
      respond();
    });
  });
  // Realtime is out of scope unless asked for: refuse the websocket instead of leaving it hanging
  const sockets = realtime || channel ? new WebSocketServer({ noServer: true }) : null;
  server.on('upgrade', (request, socket, head) => {
    standIn.requests.push({ method: 'UPGRADE', url: request.url, apikey: request.headers.apikey });
    const path = new URL(request.url, standIn.url).pathname;
    const validSocket = path === '/realtime/v1/websocket' ||
      (path === '/device/realtime/v1/websocket' && sessionOfBearer(request));
    if (!sockets || !validSocket) {
      // The http server stops listening for this socket's errors once it hands the socket here. Without
      // a listener, a device that resets the connection while the 503 is on its way stops the test process.
      socket.on('error', () => {});
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      return;
    }
    sockets.handleUpgrade(request, socket, head, (ws) => {
      ws.on('message', (data) => {
        let message;
        try { message = JSON.parse(String(data)); } catch { return; }
        const arrayMessage = Array.isArray(message);
        if (arrayMessage) {
          // Realtime v2 text frames are [join_ref, ref, topic, event, payload]; v1 uses objects.
          // https://supabase.com/docs/guides/realtime/protocol
          const [join_ref, ref, topic, event] = message;
          message = { join_ref, ref, topic, event };
        }
        let reply;
        if (message.topic === 'phoenix' && message.event === 'heartbeat') {
          standIn.heartbeatsAnswered++;
          reply = { topic: 'phoenix', event: 'phx_reply', payload: { status: 'ok', response: {} }, ref: message.ref };
        } else if (channel && message.ref) {
          // A join, a presence track, a new access token: accepted, as the realtime server answers them
          reply = { topic: message.topic, event: 'phx_reply', payload: { status: 'ok', response: {} }, ref: message.ref, join_ref: message.join_ref };
        }
        if (reply) {
          ws.send(JSON.stringify(arrayMessage
            ? [reply.join_ref ?? null, reply.ref, reply.topic, reply.event, reply.payload]
            : reply));
        }
      });
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  standIn.url = `http://127.0.0.1:${server.address().port}`;
  // Device startup validates a hosted Supabase URL; the test-only transport
  // preload routes this exact hostname to this server without changing validation.
  if (hostedSupabase) standIn.supabaseUrl = 'https://xnalhwxchxhthlmzkhal.supabase.co';
  if (diagnostics) standIn.diagnosticsUrl = `${standIn.url}/diagnostics`;
  return standIn;
}
