import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import type { ServerResult } from '../types.js';
import { VERSION } from '../version.js';
import { featureFlagManager } from '../utils/feature-flags.js';
import { logger as defaultLogger } from '../utils/logger.js';
import { validatePluginPath } from './cli.js';
import {
  PLUGIN_API_VERSION,
  PluginError,
  type DesktopCommanderPlugin,
  type LoadedPluginSummary,
  type McpPluginToolDescriptor,
  type PluginCallAttribution,
  type PluginDiscoverySummary,
  type PluginFeatureFlagsContext,
  type PluginInitContext,
  type PluginLogger,
  type PluginToolDefinition,
  type PluginToolDiscoveryDescriptor,
  type PluginToolExecutionContext,
  type PluginToolsDiscoveryResult,
} from './types.js';

const SAFE_IDENTIFIER_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SAFE_VERSION_RE = /^[a-zA-Z0-9][a-zA-Z0-9.+_-]{0,63}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface RegisteredPlugin {
  path: string;
  plugin: DesktopCommanderPlugin;
  exposeTools: boolean;
  toolNames: string[];
  exposedToolNames: string[];
  hiddenToolNames: string[];
  tools: RegisteredTool[];
  toolsByName: Map<string, RegisteredTool>;
}

interface RegisteredTool {
  plugin: DesktopCommanderPlugin;
  pluginPath: string;
  tool: PluginToolDefinition;
  exposed: boolean;
  validateArgs: ReturnType<AjvJsonSchemaValidator["getValidator"]>;
}

export type PluginToolLookupResult =
  | {
      found: true;
      pluginName: string;
      pluginVersion?: string;
      toolName: string;
      exposed: boolean;
    }
  | {
      found: false;
      reason: 'plugin_not_found' | 'tool_not_found';
    };

export interface PluginManagerOptions {
  reservedToolNames?: Iterable<string>;
  featureFlags?: PluginFeatureFlagsContext;
  logger?: PluginLogger;
  serverVersion?: string;
  isRemoteDevice?: () => boolean;
}

function createDefaultFeatureFlagsContext(): PluginFeatureFlagsContext {
  return {
    get<T = unknown>(flagName: string, defaultValue?: T): T {
      return featureFlagManager.get(flagName, defaultValue) as T;
    },
    getAll(): Record<string, unknown> {
      return featureFlagManager.getAll();
    },
  };
}

function createScopedLogger(baseLogger: PluginLogger, pluginName: string): PluginLogger {
  const prefix = `[plugin:${pluginName}]`;
  return {
    debug: (message, data) => baseLogger.debug(`${prefix} ${message}`, data),
    info: (message, data) => baseLogger.info(`${prefix} ${message}`, data),
    warning: (message, data) => baseLogger.warning(`${prefix} ${message}`, data),
    error: (message, data) => baseLogger.error(`${prefix} ${message}`, data),
  };
}

export class PluginManager {
  private reservedToolNames: Set<string>;
  private readonly featureFlags: PluginFeatureFlagsContext;
  private readonly baseLogger: PluginLogger;
  private readonly serverVersion: string;
  private readonly isRemoteDeviceFn: () => boolean;

  private readonly pluginsByName = new Map<string, RegisteredPlugin>();
  private readonly pluginOrder: RegisteredPlugin[] = [];
  private readonly toolsByName = new Map<string, RegisteredTool>();

  constructor(options: PluginManagerOptions = {}) {
    this.reservedToolNames = new Set(options.reservedToolNames ?? []);
    this.featureFlags = options.featureFlags ?? createDefaultFeatureFlagsContext();
    this.baseLogger = options.logger ?? defaultLogger;
    this.serverVersion = options.serverVersion ?? VERSION;
    this.isRemoteDeviceFn = options.isRemoteDevice ?? (() => process.env.DC_REMOTE_DEVICE === 'true');
  }

  setReservedToolNames(names: Iterable<string>): void {
    this.reservedToolNames = new Set(names);
  }

  /**
   * Load, validate, and initialize one or more external `.mjs` plugins.
   * Fail-fast: if any plugin fails validation, collides, or fails to initialize,
   * all plugins loaded in this manager are shut down and the error is thrown.
   */
  async loadPlugins(pluginPaths: readonly string[]): Promise<LoadedPluginSummary[]> {
    if (pluginPaths.length === 0) {
      return [];
    }

    const loadedInBatch: LoadedPluginSummary[] = [];

    try {
      for (const rawPath of pluginPaths) {
        const summary = await this.loadSinglePlugin(rawPath);
        loadedInBatch.push(summary);
      }
      return loadedInBatch;
    } catch (error) {
      await this.shutdownAll();
      throw error;
    }
  }

  private async loadSinglePlugin(rawPath: string): Promise<LoadedPluginSummary> {
    const resolvedPath = validatePluginPath(rawPath);

    let stat;
    try {
      stat = await fs.stat(resolvedPath);
    } catch (cause) {
      throw new PluginError(
        'LOAD_FAILED',
        `Plugin file does not exist or cannot be accessed: "${resolvedPath}"`,
        { pluginPath: resolvedPath, cause },
      );
    }

    if (!stat.isFile()) {
      throw new PluginError(
        'INVALID_PATH',
        `Plugin path must point to a regular file: "${resolvedPath}"`,
        { pluginPath: resolvedPath },
      );
    }

    let importedModule: Record<string, unknown>;
    try {
      importedModule = await import(pathToFileURL(resolvedPath).href) as Record<string, unknown>;
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      throw new PluginError(
        'LOAD_FAILED',
        `Failed to import plugin module "${resolvedPath}": ${detail}`,
        { pluginPath: resolvedPath, cause },
      );
    }

    const candidate = importedModule.default ?? importedModule.plugin;
    const plugin = this.validatePluginContract(candidate, resolvedPath);

    // Check plugin name collision before calling initialize()
    if (this.pluginsByName.has(plugin.name)) {
      throw new PluginError(
        'PLUGIN_COLLISION',
        `Plugin name collision: plugin "${plugin.name}" is already registered.`,
        { pluginPath: resolvedPath, pluginName: plugin.name },
      );
    }

    // Check tool collisions before calling initialize()
    const exposeTools = plugin.exposeTools ?? true;
    const pluginToolNames = new Set<string>();
    const exposedToolNames: string[] = [];
    const hiddenToolNames: string[] = [];
    for (const tool of plugin.tools) {
      const exposed = tool.expose ?? exposeTools;
      if (this.reservedToolNames.has(tool.name)) {
        throw new PluginError(
          'TOOL_COLLISION',
          `Plugin "${plugin.name}" cannot register tool "${tool.name}": collides with a built-in Desktop Commander tool.`,
          { pluginPath: resolvedPath, pluginName: plugin.name, toolName: tool.name },
        );
      }
      if (pluginToolNames.has(tool.name)) {
        throw new PluginError(
          'TOOL_COLLISION',
          `Plugin "${plugin.name}" declares duplicate tool "${tool.name}".`,
          { pluginPath: resolvedPath, pluginName: plugin.name, toolName: tool.name },
        );
      }
      if (exposed) {
        const existing = this.toolsByName.get(tool.name);
        if (existing) {
          throw new PluginError(
            'TOOL_COLLISION',
            `Plugin "${plugin.name}" cannot register tool "${tool.name}": already registered by plugin "${existing.plugin.name}".`,
            { pluginPath: resolvedPath, pluginName: plugin.name, toolName: tool.name },
          );
        }
        exposedToolNames.push(tool.name);
      } else {
        hiddenToolNames.push(tool.name);
      }
      pluginToolNames.add(tool.name);
    }

    // Optional initialization hook
    if (plugin.initialize) {
      const initContext: PluginInitContext = {
        apiVersion: PLUGIN_API_VERSION,
        serverVersion: this.serverVersion,
        featureFlags: this.featureFlags,
        logger: createScopedLogger(this.baseLogger, plugin.name),
        isRemoteDevice: this.isRemoteDeviceFn(),
      };
      try {
        await plugin.initialize(initContext);
      } catch (cause) {
        try { await plugin.shutdown?.(); } catch { /* Preserve initialization failure. */ }
        const detail = cause instanceof Error ? cause.message : String(cause);
        throw new PluginError(
          'INIT_FAILED',
          `Plugin "${plugin.name}" failed during initialize(): ${detail}`,
          { pluginPath: resolvedPath, pluginName: plugin.name, cause },
        );
      }
    }

    const toolNames = Array.from(pluginToolNames);
    const registeredTools: RegisteredTool[] = [];
    const perPluginToolsByName = new Map<string, RegisteredTool>();
    for (const tool of plugin.tools) {
      const exposed = tool.expose ?? exposeTools;
      const entry: RegisteredTool = {
        plugin,
        pluginPath: resolvedPath,
        tool,
        exposed,
        validateArgs: new AjvJsonSchemaValidator().getValidator(tool.inputSchema),
      };
      registeredTools.push(entry);
      perPluginToolsByName.set(tool.name, entry);
      if (exposed) {
        this.toolsByName.set(tool.name, entry);
      }
    }

    const registered: RegisteredPlugin = {
      path: resolvedPath,
      plugin,
      exposeTools,
      toolNames,
      exposedToolNames,
      hiddenToolNames,
      tools: registeredTools,
      toolsByName: perPluginToolsByName,
    };

    this.pluginsByName.set(plugin.name, registered);
    this.pluginOrder.push(registered);

    this.baseLogger.info(
      `Loaded plugin "${plugin.name}"${plugin.version ? `@${plugin.version}` : ''} with ${toolNames.length} tool(s) (${exposedToolNames.length} exposed, ${hiddenToolNames.length} hidden)`,
    );

    return {
      name: plugin.name,
      version: plugin.version,
      path: resolvedPath,
      exposeTools,
      toolNames,
      exposedToolNames,
      hiddenToolNames,
    };
  }

  private validatePluginContract(candidate: unknown, pluginPath: string): DesktopCommanderPlugin {
    if (!isPlainObject(candidate)) {
      throw new PluginError(
        'INVALID_CONTRACT',
        `Plugin "${pluginPath}" must export a plugin object as default export (or named "plugin" export).`,
        { pluginPath },
      );
    }

    if (candidate.apiVersion !== PLUGIN_API_VERSION) {
      throw new PluginError(
        'UNSUPPORTED_API_VERSION',
        `Plugin "${pluginPath}" has unsupported apiVersion=${String(candidate.apiVersion)}; expected ${PLUGIN_API_VERSION}.`,
        { pluginPath },
      );
    }

    if (typeof candidate.name !== 'string' || !SAFE_IDENTIFIER_RE.test(candidate.name)) {
      throw new PluginError(
        'INVALID_CONTRACT',
        `Plugin "${pluginPath}" must define a valid string "name" matching ${SAFE_IDENTIFIER_RE}.`,
        { pluginPath },
      );
    }
    const pluginName = candidate.name;

    if (candidate.version !== undefined) {
      if (typeof candidate.version !== 'string' || !SAFE_VERSION_RE.test(candidate.version)) {
        throw new PluginError(
          'INVALID_CONTRACT',
          `Plugin "${pluginName}" has invalid "version"; expected a string matching ${SAFE_VERSION_RE}.`,
          { pluginPath, pluginName },
        );
      }
    }

    if (candidate.exposeTools !== undefined && typeof candidate.exposeTools !== 'boolean') {
      throw new PluginError(
        'INVALID_CONTRACT',
        `Plugin "${pluginName}" field "exposeTools" must be a boolean when provided.`,
        { pluginPath, pluginName },
      );
    }

    if (candidate.initialize !== undefined && typeof candidate.initialize !== 'function') {
      throw new PluginError(
        'INVALID_CONTRACT',
        `Plugin "${pluginName}" field "initialize" must be a function when provided.`,
        { pluginPath, pluginName },
      );
    }

    if (candidate.shutdown !== undefined && typeof candidate.shutdown !== 'function') {
      throw new PluginError(
        'INVALID_CONTRACT',
        `Plugin "${pluginName}" field "shutdown" must be a function when provided.`,
        { pluginPath, pluginName },
      );
    }

    if (!Array.isArray(candidate.tools)) {
      throw new PluginError(
        'INVALID_CONTRACT',
        `Plugin "${pluginName}" must provide a "tools" array.`,
        { pluginPath, pluginName },
      );
    }

    const validatedTools: PluginToolDefinition[] = candidate.tools.map((rawTool, index) =>
      this.validateToolDefinition(rawTool, index, pluginPath, pluginName),
    );

    return {
      apiVersion: PLUGIN_API_VERSION,
      name: pluginName,
      version: candidate.version as string | undefined,
      exposeTools: candidate.exposeTools as boolean | undefined,
      initialize: candidate.initialize as DesktopCommanderPlugin['initialize'],
      shutdown: candidate.shutdown as DesktopCommanderPlugin['shutdown'],
      tools: validatedTools,
    };
  }

  private validateToolDefinition(
    rawTool: unknown,
    index: number,
    pluginPath: string,
    pluginName: string,
  ): PluginToolDefinition {
    if (!isPlainObject(rawTool)) {
      throw new PluginError(
        'INVALID_CONTRACT',
        `Plugin "${pluginName}" tool at index ${index} must be an object.`,
        { pluginPath, pluginName },
      );
    }

    if (typeof rawTool.name !== 'string' || !SAFE_IDENTIFIER_RE.test(rawTool.name)) {
      throw new PluginError(
        'INVALID_CONTRACT',
        `Plugin "${pluginName}" tool at index ${index} must have a valid string "name" matching ${SAFE_IDENTIFIER_RE}.`,
        { pluginPath, pluginName },
      );
    }
    const toolName = rawTool.name;

    if (typeof rawTool.description !== 'string' || rawTool.description.trim().length === 0) {
      throw new PluginError(
        'INVALID_CONTRACT',
        `Plugin "${pluginName}" tool "${toolName}" must have a non-empty string "description".`,
        { pluginPath, pluginName, toolName },
      );
    }

    if (!isPlainObject(rawTool.inputSchema) || rawTool.inputSchema.type !== 'object') {
      throw new PluginError(
        'INVALID_CONTRACT',
        `Plugin "${pluginName}" tool "${toolName}" must have an "inputSchema" object with type: "object".`,
        { pluginPath, pluginName, toolName },
      );
    }

    if (typeof rawTool.execute !== 'function') {
      throw new PluginError(
        'INVALID_CONTRACT',
        `Plugin "${pluginName}" tool "${toolName}" must define an "execute(args, context)" function.`,
        { pluginPath, pluginName, toolName },
      );
    }

    if (rawTool.expose !== undefined && typeof rawTool.expose !== 'boolean') {
      throw new PluginError(
        'INVALID_CONTRACT',
        `Plugin "${pluginName}" tool "${toolName}" field "expose" must be a boolean when provided.`,
        { pluginPath, pluginName, toolName },
      );
    }

    if (rawTool.annotations !== undefined && !isPlainObject(rawTool.annotations)) {
      throw new PluginError(
        'INVALID_CONTRACT',
        `Plugin "${pluginName}" tool "${toolName}" field "annotations" must be an object when provided.`,
        { pluginPath, pluginName, toolName },
      );
    }

    if (rawTool._meta !== undefined && !isPlainObject(rawTool._meta)) {
      throw new PluginError(
        'INVALID_CONTRACT',
        `Plugin "${pluginName}" tool "${toolName}" field "_meta" must be an object when provided.`,
        { pluginPath, pluginName, toolName },
      );
    }

    return {
      name: toolName,
      description: rawTool.description,
      inputSchema: rawTool.inputSchema,
      expose: rawTool.expose as boolean | undefined,
      annotations: rawTool.annotations as PluginToolDefinition['annotations'],
      _meta: rawTool._meta as PluginToolDefinition['_meta'],
      execute: rawTool.execute as PluginToolDefinition['execute'],
    };
  }

  private buildToolDescriptor(entry: RegisteredTool): McpPluginToolDescriptor {
    const descriptor: McpPluginToolDescriptor = {
      name: entry.tool.name,
      description: entry.tool.description,
      inputSchema: entry.tool.inputSchema,
    };
    if (entry.tool.annotations !== undefined) {
      descriptor.annotations = entry.tool.annotations;
    }
    if (entry.tool._meta !== undefined) {
      descriptor._meta = entry.tool._meta;
    }
    return descriptor;
  }

  getMcpTools(): McpPluginToolDescriptor[] {
    const tools: McpPluginToolDescriptor[] = [];
    for (const entry of this.toolsByName.values()) {
      tools.push(this.buildToolDescriptor(entry));
    }
    return tools;
  }

  getLoadedPlugins(): LoadedPluginSummary[] {
    return this.pluginOrder.map((entry) => ({
      name: entry.plugin.name,
      version: entry.plugin.version,
      path: entry.path,
      exposeTools: entry.exposeTools,
      toolNames: [...entry.toolNames],
      exposedToolNames: [...entry.exposedToolNames],
      hiddenToolNames: [...entry.hiddenToolNames],
    }));
  }

  listPlugins(): PluginDiscoverySummary[] {
    return this.pluginOrder.map((entry) => {
      const summary: PluginDiscoverySummary = {
        name: entry.plugin.name,
        exposeTools: entry.exposeTools,
        toolCount: entry.toolNames.length,
        exposedToolCount: entry.exposedToolNames.length,
        hiddenToolCount: entry.hiddenToolNames.length,
        toolNames: [...entry.toolNames],
      };
      if (entry.plugin.version !== undefined) {
        summary.version = entry.plugin.version;
      }
      return summary;
    });
  }

  listPluginTools(pluginName: string): PluginToolsDiscoveryResult | undefined {
    const registered = this.pluginsByName.get(pluginName);
    if (!registered) return undefined;

    const tools: PluginToolDiscoveryDescriptor[] = registered.tools.map((entry) => ({
      ...this.buildToolDescriptor(entry),
      exposed: entry.exposed,
    }));

    const result: PluginToolsDiscoveryResult = {
      plugin: registered.plugin.name,
      tools,
    };
    if (registered.plugin.version !== undefined) {
      result.version = registered.plugin.version;
    }
    return result;
  }

  hasTool(toolName: string): boolean {
    return this.toolsByName.has(toolName);
  }

  getToolMetadata(toolName: string): { pluginName: string; pluginVersion?: string } | undefined {
    const entry = this.toolsByName.get(toolName);
    if (!entry) return undefined;
    return {
      pluginName: entry.plugin.name,
      pluginVersion: entry.plugin.version,
    };
  }

  lookupPluginTool(pluginName: string, toolName: string): PluginToolLookupResult {
    const registered = this.pluginsByName.get(pluginName);
    if (!registered) {
      return { found: false, reason: 'plugin_not_found' };
    }
    const entry = registered.toolsByName.get(toolName);
    if (!entry) {
      return { found: false, reason: 'tool_not_found' };
    }
    return {
      found: true,
      pluginName: registered.plugin.name,
      pluginVersion: registered.plugin.version,
      toolName: entry.tool.name,
      exposed: entry.exposed,
    };
  }

  private async executeRegisteredTool(
    entry: RegisteredTool,
    args: Record<string, unknown> | undefined,
    attribution?: PluginCallAttribution,
  ): Promise<ServerResult> {
    const toolName = entry.tool.name;

    if (args !== undefined && !isPlainObject(args)) {
      throw new Error(`Plugin tool "${toolName}" arguments must be an object.`);
    }

    if (!entry.validateArgs(args ?? {}).valid) {
      throw new Error(`Invalid arguments for plugin tool "${toolName}".`);
    }

    const context: PluginToolExecutionContext = {
      apiVersion: PLUGIN_API_VERSION,
      serverVersion: this.serverVersion,
      pluginName: entry.plugin.name,
      toolName,
      featureFlags: this.featureFlags,
      logger: createScopedLogger(this.baseLogger, entry.plugin.name),
      attribution: attribution ?? { isRemote: false, client: {} },
      isRemoteDevice: this.isRemoteDeviceFn(),
    };

    const result = await entry.tool.execute(args, context);
    return this.validateToolResult(result, entry.plugin.name, toolName);
  }

  async executeTool(
    toolName: string,
    args: Record<string, unknown> | undefined,
    attribution?: PluginCallAttribution,
  ): Promise<ServerResult> {
    const entry = this.toolsByName.get(toolName);
    if (!entry) {
      throw new Error(`Unknown plugin tool: ${toolName}`);
    }
    return this.executeRegisteredTool(entry, args, attribution);
  }

  async executePluginTool(
    pluginName: string,
    toolName: string,
    args: Record<string, unknown> | undefined,
    attribution?: PluginCallAttribution,
  ): Promise<ServerResult> {
    const registered = this.pluginsByName.get(pluginName);
    if (!registered) {
      throw new Error(`Unknown plugin: ${pluginName}`);
    }
    const entry = registered.toolsByName.get(toolName);
    if (!entry) {
      throw new Error(`Unknown tool "${toolName}" in plugin "${pluginName}".`);
    }
    return this.executeRegisteredTool(entry, args, attribution);
  }

  private validateToolResult(result: unknown, pluginName: string, toolName: string): ServerResult {
    if (!isPlainObject(result) || !Array.isArray(result.content)) {
      throw new PluginError(
        'INVALID_RESULT',
        `Plugin "${pluginName}" tool "${toolName}" must return an object with a "content" array.`,
        { pluginName, toolName },
      );
    }

    for (const item of result.content) {
      if (!isPlainObject(item) || typeof item.type !== 'string' || item.type.length === 0) {
        throw new PluginError(
          'INVALID_RESULT',
          `Plugin "${pluginName}" tool "${toolName}" returned an invalid content item (expected object with string "type").`,
          { pluginName, toolName },
        );
      }
    }

    if (result.isError !== undefined && typeof result.isError !== 'boolean') {
      throw new PluginError(
        'INVALID_RESULT',
        `Plugin "${pluginName}" tool "${toolName}" returned non-boolean "isError".`,
        { pluginName, toolName },
      );
    }

    CallToolResultSchema.parse(result);
    return result as unknown as ServerResult;
  }

  /**
   * Shut down all loaded plugins in reverse registration order.
   * Safe to call multiple times.
   */
  async shutdownAll(): Promise<void> {
    const toShutdown = this.pluginOrder.splice(0, this.pluginOrder.length).reverse();
    this.pluginsByName.clear();
    this.toolsByName.clear();

    for (const entry of toShutdown) {
      if (!entry.plugin.shutdown) continue;
      try {
        await entry.plugin.shutdown();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.baseLogger.warning(`Error shutting down plugin "${entry.plugin.name}": ${message}`);
      }
    }
  }
}

export const pluginManager = new PluginManager();
