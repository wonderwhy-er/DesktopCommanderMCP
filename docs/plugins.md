# External Module Plugins (MVP)

Desktop Commander MCP supports loading external, transport-agnostic JavaScript (`.mjs`) plugin modules at startup via explicit, repeatable `--plugin` CLI flags.

Core Desktop Commander does **not** implement a custom IPC or transport framework. If a host application (such as an Electron launcher or local daemon) wants to expose tools over a Unix domain socket, Windows named pipe, or another protocol, that transport belongs entirely inside the plugin adapter module.

---

## CLI Usage

Pass one or more explicit **absolute `.mjs` file paths**:

```bash
node dist/index.js \
  --plugin /absolute/path/to/examples/plugins/hello-world.mjs \
  --plugin=/absolute/path/to/second-plugin.mjs
```

Rules:
- `--plugin` is repeatable (`--plugin <path>` or `--plugin=<path>`).
- Paths **must** be absolute and end with `.mjs`. Relative paths, non-`.mjs` files, missing files, and duplicate paths are rejected at startup.
- When no `--plugin` flags are passed, Desktop Commander preserves its exact existing behavior with zero plugin overhead.

---

## Plugin Contract (`apiVersion: 1`)

A plugin module must export a `DesktopCommanderPlugin` object as its `default` export (or named `plugin` export).

```ts
export interface DesktopCommanderPlugin {
  apiVersion: 1;
  name: string; // Safe identifier: /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
  version?: string; // Optional safe version: /^[a-zA-Z0-9][a-zA-Z0-9.+_-]{0,63}$/
  exposeTools?: boolean; // Optional plugin-wide default for top-level MCP exposure (default: true)
  initialize?: (context: PluginInitContext) => Promise<void> | void;
  shutdown?: () => Promise<void> | void;
  tools: PluginToolDefinition[];
}
```

Each entry in `tools` defines a standard MCP tool plus an `execute(args, context)` handler:

```ts
export interface PluginToolDefinition {
  name: string; // Safe identifier, must not collide with built-in or other exposed plugin tools
  description: string; // Non-empty string
  inputSchema: Record<string, unknown>; // JSON Schema object with type: "object"
  expose?: boolean; // Optional per-tool top-level exposure override (inherits plugin.exposeTools ?? true)
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  _meta?: Record<string, unknown>;
  execute: (
    args: Record<string, unknown> | undefined,
    context: PluginToolExecutionContext,
  ) => Promise<ServerResult> | ServerResult;
}
```

### Top-Level Exposure & Opt-Out

By default, every plugin tool is exposed natively as a top-level MCP tool in `tools/list` and callable directly via `tools/call`:
- **Default (`exposeTools` omitted / `true`, `tool.expose` omitted / `true`)**: native top-level exposure is preserved.
- **Plugin-wide opt-out (`exposeTools: false`)**: hides all tools in the plugin from top-level `tools/list` and direct top-level `tools/call`, unless an individual tool overrides with `expose: true`.
- **Per-tool opt-out (`expose: false`)**: hides a specific tool from top-level `tools/list` and direct top-level `tools/call`.
- **Hidden tools remain accessible** via the generic discovery and execution tools (`list_plugin_tools` and `call_plugin_tool`). Direct top-level `tools/call` against a hidden tool name is rejected with `Unknown tool: <name>`.

### Static Generic Discovery & Execution Tools

Desktop Commander always exposes three static built-in MCP tools (even when no `--plugin` modules are loaded):

1. **`list_plugins()`** — Returns all loaded plugins with safe metadata (`name`, optional `version`, `exposeTools`, `toolCount`, `exposedToolCount`, `hiddenToolCount`, `toolNames`). Returns `{ plugins: [] }` when no plugins are loaded.
2. **`list_plugin_tools({ plugin })`** — Returns all tools registered by `plugin` (both top-level exposed and hidden tools) with their full `description`, `inputSchema`, `exposed` boolean, and optional `annotations`/`_meta`. Returns an MCP error (`isError: true`) when `plugin` is unknown.
3. **`call_plugin_tool({ plugin, tool, arguments })`** — Invokes `tool` in `plugin` with optional object `arguments`, whether the tool is top-level exposed or hidden. Returns an MCP error when `plugin` or `tool` is missing, when wrapper arguments are invalid, when tool arguments fail JSON Schema validation, or when the tool throws.

All three tool names (`list_plugins`, `list_plugin_tools`, `call_plugin_tool`) are reserved built-in tool names: any plugin attempting to declare a tool with one of these names (whether exposed or hidden) is rejected at startup with `TOOL_COLLISION`.

### Feature Flags & Context

Both `initialize(context)` and `execute(args, context)` receive:
- `context.featureFlags.get(flagName, defaultValue)` and `context.featureFlags.getAll()`, backed directly by Desktop Commander's existing `featureFlagManager` (`src/utils/feature-flags.ts`).
- `context.logger` (scoped to `[plugin:<name>]`).
- `context.serverVersion` and `context.isRemoteDevice`.
- In `execute(args, context)`: `context.attribution` (`{ isRemote, client: { name, version } }`) from the existing `call-attribution` pipeline.

### Validation & Collision Rejection

At startup (fail-fast):
- Unsupported `apiVersion`, malformed metadata, missing `inputSchema.type === "object"`, or missing `execute` functions are rejected before any tool is registered.
- Duplicate plugin names are rejected.
- Any plugin tool colliding with a built-in Desktop Commander tool (or with another plugin's tool, or duplicated within the same plugin) is rejected **before** `initialize()` runs.
- If a later plugin fails to load or throws in `initialize()`, previously initialized plugins are shut down cleanly via `shutdown()` and startup fails with a descriptive `PluginError`.
- At call time, plugin results are validated to ensure they conform to the MCP `ServerResult` shape (`content` array with typed entries, optional boolean `isError`).

---

## Analytics & Attribution

Both direct top-level plugin calls and generic `call_plugin_tool(plugin, tool, arguments)` calls execute through the exact same `handleCallToolRequest()` and `PluginManager` execution pipeline (`executeRegisteredTool`) as built-in tools:
- Shared JSON Schema argument validation (Ajv), `CallToolResultSchema` result validation, feature flags, scoped logger, and `runWithCallAttribution` caller identity (`client_name`, `client_version`, `remote`).
- **Single underlying execution event (no double count)**: When `call_plugin_tool` resolves a registered `(plugin, tool)`, `handleCallToolRequest()` emits **exactly one** `server_call_tool` event in `finally` attributed to the underlying plugin tool (`tool_name: <tool>`, `tool_source: "plugin"`, `plugin_name`, optional `plugin_version`, `duration_ms`, `is_error`), producing analytics and results equivalent to a direct top-level call. It does **not** emit a second event for `call_plugin_tool`.
- When `call_plugin_tool` fails before resolving a registered plugin tool (e.g., invalid wrapper arguments, unknown plugin, or unknown tool), a single `server_call_tool` event is emitted with `tool_name: "call_plugin_tool"`, `is_error: "true"`, and no `tool_source: "plugin"`.
- File paths, raw arguments, and secrets are never attached to telemetry events.
- `toolHistory`, `usageTracker`, `DESKTOP_COMMANDER_DISABLE_TELEMETRY`, and `isInsideUiOriginCall()` suppression work identically to built-in tools (and record the underlying plugin tool once, without double-counting).

---

## Remote Mode Forwarding & Hosted Gateway Limitation

`desktop-commander remote` accepts repeatable `--plugin <abs.mjs>` flags and forwards them through `MCPDevice` -> `DesktopCommanderIntegration` to the local MCP server child process (`StdioClientTransport`). If the local child restarts, `DesktopCommanderIntegration` preserves the `--plugin` arguments across respawns.

**Known Limitation (Hosted Remote MCP Gateway):**
Although `MCPDevice` calls `desktop.listClientTools()` (which includes exposed plugin tools and the static generic tools `list_plugins`, `list_plugin_tools`, `call_plugin_tool`) and passes the result to `remoteChannel.registerDevice(...)`, `RemoteChannel.registerDevice()` in `src/remote-device/remote-channel.ts` currently ignores that parameter and writes only `{ transport_mqtt_v1?, review_once_v1: true, app_version }` to `mcp_devices.capabilities`. Because the hosted Remote MCP gateway is outside this repository and is not modified here:
- Remote AI clients connected through the hosted gateway will not dynamically discover top-level plugin tools until the hosted gateway supports dynamic or capability-gated tool discovery.
- The three static generic tools (`list_plugins`, `list_plugin_tools`, `call_plugin_tool`) provide a fixed, static MCP surface that a hosted gateway could expose without dynamic per-plugin tool registration, but they likewise require hosted gateway allowlist/routing support before remote clients connected through the hosted gateway can invoke them.

---

## Trust Boundary & Security Model

1. **In-Process Execution Trust Boundary:**
   External `.mjs` plugins execute **in-process** inside the Desktop Commander Node.js runtime with the same OS user permissions, filesystem access, and memory space as Desktop Commander itself. Only load plugins from trusted local paths explicitly configured by the user or host application. Never auto-discover or load untrusted `.mjs` files from arbitrary directories.
2. **No Secrets in Shell-Inherited Environment Variables (`process.env`):**
   Desktop Commander's `getCommandEnvironment()` (`src/utils/shell.ts`) copies `process.env` into user/AI shell commands (`start_process`, `node:local`). Therefore, **never pass authentication tokens, API keys, or IPC secrets to a plugin via `process.env`** — any command run through `start_process` would be able to read them.
   Instead:
   - Store plugin credentials in an owner-only (`0600`) local file (inside a `0700` directory on POSIX) and pass only the non-secret file path to the plugin (as demonstrated in `examples/plugins/socket-adapter.mjs`).
   - A same-user credential file is not a security boundary: shell commands and plugins running as that user can read it. File permissions protect against other users only. Module-scoped memory is also not isolation from in-process plugins. Use a separate OS identity or externally enforced authorization when isolation is required.
   - Keep credentials in private module-scoped memory and clear them in `shutdown()`.
3. **Transport Isolation:**
   Any IPC/socket/pipe protocol, framing, auth handshake, and timeout logic belongs solely in the plugin adapter (see `examples/plugins/socket-adapter.mjs`), keeping Desktop Commander core minimal and transport-agnostic.

---

## Examples

- [examples/plugins/hello-world.mjs](../examples/plugins/hello-world.mjs): Minimal plugin demonstrating `apiVersion: 1`, `initialize`/`shutdown`, feature flags, and caller attribution.
- [examples/plugins/socket-adapter.mjs](../examples/plugins/socket-adapter.mjs): Local Unix socket / Windows named pipe adapter using `node:net` with a `0600` credential file and zero secrets in `process.env`.
