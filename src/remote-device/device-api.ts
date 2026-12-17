import WebSocket from 'ws';
import { DEVICE_BACKEND_FLAG, rolloutManager } from './rollouts.js';

// Match the device's 30 s limit for /api/mcp-info. Status writes supply a shorter deadline.
const REQUEST_TIMEOUT_MS = 30_000;

export function usesDeviceBackend(): boolean {
    return rolloutManager.get(DEVICE_BACKEND_FLAG);
}

/** Keep the SDK's session rotation and Realtime reconnects. Only auth may
 * use SDK HTTP in backend mode. Database operations have named device routes. */
export function deviceSdkTransport(
    serverUrl: string,
    token: () => string | undefined,
    send: typeof fetch,
) {
    const base = new URL('/device/', serverUrl);
    let socket: { close(): void } | undefined;

    function DeviceSocket(address: string | URL) {
        if (!usesDeviceBackend()) {
            socket = new globalThis.WebSocket(address);
            return socket;
        }
        const target = new URL('realtime/v1/websocket', base);
        target.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
        target.searchParams.set('vsn', new URL(address).searchParams.get('vsn') ?? '1.0.0');
        socket = new WebSocket(target, {
            headers: { Authorization: `Bearer ${token() ?? ''}` },
            followRedirects: false,
        });
        return socket;
    }

    return {
        // realtime-js expects a constructor. Its reconnect timer creates a
        // new socket using the current rollout and the latest rotated token.
        transport: DeviceSocket as unknown as typeof globalThis.WebSocket,
        closeSocket: () => socket?.close(),
        fetch(input: RequestInfo | URL, init?: RequestInit) {
            if (!usesDeviceBackend()) return send(input, init);
            const url = new URL(input instanceof Request ? input.url : input);
            if (url.pathname !== '/auth/v1/user' && url.pathname !== '/auth/v1/token') {
                throw new Error('Direct database access is disabled');
            }
            return send(new URL(`/device${url.pathname}${url.search}`, base), {
                ...init,
                signal: init?.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });
        },
    };
}

type Reply = { data: any; error: Error | null };

/** Errors use the same return convention as the direct client, including
 * failed fetches. A failed backend request must never retry against Supabase. */
export class DeviceApi {
    constructor(
        private readonly serverUrl: string,
        private readonly getToken: () => Promise<string | null>,
        private readonly send: typeof fetch,
    ) {}

    private async request(
        deviceId: string | null, path: string, method: 'GET' | 'POST' | 'PATCH',
        body?: unknown, signal?: AbortSignal,
    ): Promise<Reply> {
        try {
            if (!deviceId) throw new Error('No current device');
            const token = await this.getToken();
            if (!token) throw new Error('No access token for device request');
            const url = `${this.serverUrl}/device/${encodeURIComponent(deviceId)}${path}`;
            const response = await this.send(url, {
                method,
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
                redirect: 'error',
                signal: signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });
            if (!response.ok) {
                await response.body?.cancel();
                throw new Error(`Device request failed: HTTP ${response.status}`);
            }
            const reply = await response.json();
            if (!reply || !('data' in reply) || reply.error) throw new Error('Invalid device API response');
            return { data: reply.data, error: null };
        } catch (error) {
            return { data: null, error: error instanceof Error ? error : new Error('Device request failed') };
        }
    }

    findDevice(id: string) {
        return this.request(id, '', 'GET');
    }

    updateDevice(id: string, updates: object, signal?: AbortSignal) {
        return this.request(id, '', 'PATCH', updates, signal);
    }

    pending(id: string) {
        return this.request(id, '/calls/pending', 'GET');
    }

    readCall(id: string | null, callId: string) {
        return this.request(id, `/calls/${encodeURIComponent(callId)}`, 'GET');
    }

    claim(id: string | null, callId: string) {
        return this.request(id, `/calls/${encodeURIComponent(callId)}/claim`, 'POST');
    }

    result(id: string | null, callId: string, update: object) {
        return this.request(id, `/calls/${encodeURIComponent(callId)}/result`, 'POST', update);
    }
}
