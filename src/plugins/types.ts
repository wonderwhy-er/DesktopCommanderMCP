import type { ServerResult } from '../types.js';

export const PLUGIN_API_VERSION = 1 as const;

export interface PluginFeatureFlagsContext {
  get<T = unknown>(flagName: string, defaultValue?: T): T;
  getAll(): Record<string, unknown>;
}

export interface PluginLogger {
  debug(message: string, data?: unknown): void;
  info(message: string, data?: unknown): void;
  warning(message: string, data?: unknown): void;
  error(message: string, data?: unknown): void;
}

export interface PluginCallAttribution {
  isRemote: boolean;
  client: {
    name?: string;
    version?: string;
  };
}

export interface PluginInitContext {
  apiVersion: typeof PLUGIN_API_VERSION;
  serverVersion: string;
  featureFlags: PluginFeatureFlagsContext;
  logger: PluginLogger;
  isRemoteDevice: boolean;
}

export interface PluginToolExecutionContext {
  apiVersion: typeof PLUGIN_API_VERSION;
  serverVersion: string;
  pluginName: string;
  toolName: string;
  featureFlags: PluginFeatureFlagsContext;
  logger: PluginLogger;
  attribution: PluginCallAttribution;
  isRemoteDevice: boolean;
}

export interface PluginToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface PluginToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /**
   * Whether to expose this tool as a top-level MCP tool in tools/list and direct tools/call.
   * Defaults to the plugin's `exposeTools` setting (which itself defaults to `true`).
   * Hidden tools (`expose: false`) remain accessible via `list_plugin_tools` and `call_plugin_tool`.
   */
  expose?: boolean;
  annotations?: PluginToolAnnotations;
  _meta?: Record<string, unknown>;
  execute: (
    args: Record<string, unknown> | undefined,
    context: PluginToolExecutionContext,
  ) => Promise<ServerResult> | ServerResult;
}

export interface DesktopCommanderPlugin {
  apiVersion: typeof PLUGIN_API_VERSION;
  name: string;
  version?: string;
  /**
   * Plugin-wide default for native top-level MCP tool exposure.
   * Defaults to `true`. Set to `false` to opt all tools out of top-level exposure
   * unless individually overridden with `tool.expose = true`.
   */
  exposeTools?: boolean;
  initialize?: (context: PluginInitContext) => Promise<void> | void;
  shutdown?: () => Promise<void> | void;
  tools: PluginToolDefinition[];
}

export interface McpPluginToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: PluginToolAnnotations;
  _meta?: Record<string, unknown>;
}

export interface PluginToolDiscoveryDescriptor extends McpPluginToolDescriptor {
  exposed: boolean;
}

export interface PluginDiscoverySummary {
  name: string;
  version?: string;
  exposeTools: boolean;
  toolCount: number;
  exposedToolCount: number;
  hiddenToolCount: number;
  toolNames: string[];
}

export interface PluginToolsDiscoveryResult {
  plugin: string;
  version?: string;
  tools: PluginToolDiscoveryDescriptor[];
}

export interface LoadedPluginSummary {
  name: string;
  version?: string;
  path: string;
  exposeTools: boolean;
  toolNames: string[];
  exposedToolNames: string[];
  hiddenToolNames: string[];
}

export type PluginErrorCode =
  | 'INVALID_CLI_ARG'
  | 'INVALID_PATH'
  | 'LOAD_FAILED'
  | 'INVALID_CONTRACT'
  | 'UNSUPPORTED_API_VERSION'
  | 'PLUGIN_COLLISION'
  | 'TOOL_COLLISION'
  | 'INIT_FAILED'
  | 'INVALID_RESULT';

export class PluginError extends Error {
  readonly code: PluginErrorCode;
  readonly pluginPath?: string;
  readonly pluginName?: string;
  readonly toolName?: string;
  readonly cause?: unknown;

  constructor(
    code: PluginErrorCode,
    message: string,
    details?: {
      pluginPath?: string;
      pluginName?: string;
      toolName?: string;
      cause?: unknown;
    },
  ) {
    super(message);
    this.name = 'PluginError';
    this.code = code;
    this.pluginPath = details?.pluginPath;
    this.pluginName = details?.pluginName;
    this.toolName = details?.toolName;
    if (details?.cause !== undefined) {
      this.cause = details.cause;
    }
  }
}
