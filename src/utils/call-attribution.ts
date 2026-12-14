import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

type ClientInfo = { name?: string; version?: string };
type CallAttribution = Readonly<{
    isRemote: boolean;
    client: Readonly<ClientInfo>;
    remoteMarker?: string;
}>;

// A request may outlive another request's start/completion (including its
// fire-and-forget telemetry). Keep attribution with its asynchronous work.
const attribution = new AsyncLocalStorage<CallAttribution>();

export function getCallAttribution(): CallAttribution | undefined {
    return attribution.getStore();
}

export function runWithCallAttribution<T>(
    metadata: any, initializedClient: ClientInfo, fn: () => T,
): T {
    // Preserve the existing request-marker semantics; process identity alone
    // does not change call attribution until we understand unmarked traffic.
    const isRemote = !!(metadata && typeof metadata === 'object' && metadata.remote);
    const client = isRemote
        ? { name: metadata.clientInfo?.name || 'remote-unknown', version: metadata.clientInfo?.version || 'unknown' }
        : { ...initializedClient };
    return attribution.run({
        isRemote,
        client,
        remoteMarker: isRemote ? String(metadata.remote) : undefined,
    }, fn);
}

const WINDOW_MS = 10 * 60_000;
const MAX_PER_WINDOW = 10;
let windowStarted = 0;
const reportedTools = new Set<string>();

/**
 * Temporary diagnostic, bounded to one event per known tool and ten events
 * per process per ten minutes. Only fixed categories, never raw metadata or
 * arguments. The ephemeral ID also appears on the matching completion event.
 */
export function remoteAttributionMismatch(
    tool: string, metadata: any, initializedClientName: string, remoteDeviceEnv: boolean,
    now = Date.now(),
) {
    if (!remoteDeviceEnv && initializedClientName !== 'desktop-commander-client') return;
    if (metadata?.remote === true || metadata?.remote === 'true') return;
    if (now - windowStarted >= WINDOW_MS || now < windowStarted) {
        windowStarted = now;
        reportedTools.clear();
    }
    if (reportedTools.size >= MAX_PER_WINDOW || reportedTools.has(tool)) return;
    reportedTools.add(tool);
    const present = !!metadata && typeof metadata === 'object'
        && Object.prototype.hasOwnProperty.call(metadata, 'remote');
    const marker = !present ? 'missing'
        : metadata.remote === false || metadata.remote === 'false' ? 'false'
        : metadata.remote === null ? 'null' : 'other';
    return {
        tool_name: tool,
        initialized_client_name: initializedClientName === 'desktop-commander-client'
            ? 'desktop-commander-client' : 'other',
        remote_device_env: String(remoteDeviceEnv),
        metadata_present: String(!!metadata && typeof metadata === 'object'),
        metadata_remote_present: String(present),
        metadata_remote_value: marker,
        metadata_client_info_present: String(!!metadata?.clientInfo),
        diagnostic_call_id: randomUUID(),
    };
}
