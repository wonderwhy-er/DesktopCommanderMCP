import path from 'node:path';
import { PluginError } from './types.js';

/**
 * Validate a single external plugin module path.
 * Only explicit absolute `.mjs` file paths are accepted.
 */
export function validatePluginPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new PluginError(
      'INVALID_PATH',
      'Plugin path must not be empty. Pass an absolute .mjs file path with --plugin <path>.',
    );
  }
  if (!path.isAbsolute(trimmed)) {
    throw new PluginError(
      'INVALID_PATH',
      `Plugin path must be an absolute path: "${rawPath}"`,
      { pluginPath: rawPath },
    );
  }
  const normalized = path.resolve(trimmed);
  if (path.extname(normalized).toLowerCase() !== '.mjs') {
    throw new PluginError(
      'INVALID_PATH',
      `Plugin module must use the .mjs extension: "${rawPath}"`,
      { pluginPath: normalized },
    );
  }
  return normalized;
}

/**
 * Parse repeatable `--plugin <abs.mjs>` and `--plugin=<abs.mjs>` arguments from argv.
 * Unrelated flags are left untouched so existing CLI flags keep working.
 */
export function parsePluginArgs(argv: readonly string[]): string[] {
  const pluginPaths: string[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    let rawValue: string | undefined;

    if (arg === '--plugin') {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new PluginError(
          'INVALID_CLI_ARG',
          'Missing value for --plugin. Expected an absolute .mjs file path.',
        );
      }
      rawValue = next;
      i++;
    } else if (arg.startsWith('--plugin=')) {
      rawValue = arg.slice('--plugin='.length);
      if (!rawValue) {
        throw new PluginError(
          'INVALID_CLI_ARG',
          'Missing value for --plugin=. Expected an absolute .mjs file path.',
        );
      }
    } else {
      continue;
    }

    const normalized = validatePluginPath(rawValue);
    if (seen.has(normalized)) {
      throw new PluginError(
        'PLUGIN_COLLISION',
        `Duplicate --plugin path specified: "${normalized}"`,
        { pluginPath: normalized },
      );
    }
    seen.add(normalized);
    pluginPaths.push(normalized);
  }

  return pluginPaths;
}

/**
 * Format validated plugin paths as repeatable CLI arguments for child processes.
 */
export function formatPluginCliArgs(pluginPaths: readonly string[]): string[] {
  const args: string[] = [];
  for (const pluginPath of pluginPaths) {
    args.push('--plugin', validatePluginPath(pluginPath));
  }
  return args;
}
