/**
 * Socket Adapter plugin example for Desktop Commander MCP.
 *
 * All socket transport (Unix domain socket on macOS/Linux or Windows Named Pipe)
 * lives ENTIRELY inside this plugin module — Desktop Commander core remains
 * transport-agnostic with zero custom IPC framework.
 *
 * SECURITY / TRUST BOUNDARY:
 * - NEVER put auth tokens or secrets in `process.env` when launching Desktop Commander.
 *   `start_process` inherits `process.env` via `getCommandEnvironment()` in `src/utils/shell.ts`,
 *   which would expose environment secrets to shell commands executed by the AI.
 * - Instead, this adapter reads `{ "socketPath": "...", "token": "..." }` from a local
 *   owner-only (0600) JSON file referenced by the non-secret path in
 *   `DC_SOCKET_ADAPTER_CONFIG_FILE`. The token stays in private module memory only.
 *
 * Protocol (example NDJSON JSON-RPC 2.0 over node:net):
 *   Request:  {"jsonrpc":"2.0","id":1,"method":"ping","params":{"token":"...","message":"..."}}\n
 *   Response: {"jsonrpc":"2.0","id":1,"result":{"reply":"..."}}\n
 *
 * Usage:
 *   DC_SOCKET_ADAPTER_CONFIG_FILE=/path/to/0600-adapter-config.json \
 *     node dist/index.js --plugin /absolute/path/to/examples/plugins/socket-adapter.mjs
 */

import fs from 'node:fs/promises';
import net from 'node:net';

const MAX_RESPONSE_BYTES = 1024 * 1024; // 1 MiB safety cap
const REQUEST_TIMEOUT_MS = 5_000;

let adapterConfig = null;
let nextRequestId = 1;
const activeSockets = new Set();

function sendSocketRpc(socketPath, token, method, params) {
  return new Promise((resolve, reject) => {
    const id = nextRequestId++;
    const socket = net.createConnection(socketPath);
    activeSockets.add(socket);

    let settled = false;
    let buffer = '';
    const timer = setTimeout(() => {
      finish(new Error(`Socket adapter request "${method}" timed out after ${REQUEST_TIMEOUT_MS}ms`));
    }, REQUEST_TIMEOUT_MS);

    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      activeSockets.delete(socket);
      socket.destroy();
      if (error) reject(error);
      else resolve(result);
    }

    socket.on('error', (err) => finish(err));
    socket.on('close', () => {
      if (!settled) {
        finish(new Error('Socket closed before response was received'));
      }
    });

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (Buffer.byteLength(buffer, 'utf8') > MAX_RESPONSE_BYTES) {
        finish(new Error('Socket response exceeded maximum allowed size'));
        return;
      }
      const newlineIndex = buffer.indexOf('\n');
      if (newlineIndex === -1) return;

      const line = buffer.slice(0, newlineIndex).trim();
      try {
        const message = JSON.parse(line);
        if (message.id !== id) {
          finish(new Error(`Mismatched JSON-RPC response id: expected ${id}, got ${message.id}`));
          return;
        }
        if (message.error) {
          finish(new Error(message.error.message || 'Remote socket error'));
          return;
        }
        finish(null, message.result);
      } catch (parseError) {
        finish(new Error(`Invalid JSON-RPC response from socket: ${parseError.message}`));
      }
    });

    socket.on('connect', () => {
      const payload = JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        params: {
          ...params,
          token,
        },
      });
      socket.write(`${payload}\n`);
    });
  });
}

/** @type {import('../../dist/plugins/types.js').DesktopCommanderPlugin} */
const socketAdapterPlugin = {
  apiVersion: 1,
  name: 'socket-adapter',
  version: '1.0.0',

  async initialize(context) {
    const configFile = process.env.DC_SOCKET_ADAPTER_CONFIG_FILE;
    if (!configFile) {
      throw new Error(
        'DC_SOCKET_ADAPTER_CONFIG_FILE must point to a 0600 JSON file containing { "socketPath", "token" }.',
      );
    }

    const raw = await fs.readFile(configFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed.socketPath !== 'string' ||
      !parsed.socketPath ||
      typeof parsed.token !== 'string' ||
      !parsed.token
    ) {
      throw new Error('Socket adapter config file must contain non-empty string "socketPath" and "token" fields.');
    }

    adapterConfig = {
      socketPath: parsed.socketPath,
      token: parsed.token,
    };

    context.logger.info('Socket adapter plugin initialized (credentials loaded from file into memory)');
  },

  async shutdown() {
    for (const socket of activeSockets) {
      socket.destroy();
    }
    activeSockets.clear();
    adapterConfig = null;
  },

  tools: [
    {
      name: 'socket_adapter_echo',
      description: 'Forward a message to an external local service over a Unix socket or Windows named pipe.',
      inputSchema: {
        type: 'object',
        properties: {
          message: {
            type: 'string',
            description: 'Message payload to send to the local socket service.',
          },
        },
        required: ['message'],
        additionalProperties: false,
      },
      annotations: {
        title: 'Socket Adapter Echo',
        readOnlyHint: true,
        destructiveHint: false,
      },
      async execute(args, context) {
        if (!adapterConfig) {
          return {
            content: [{ type: 'text', text: 'Error: Socket adapter plugin is not initialized.' }],
            isError: true,
          };
        }

        const message = typeof args?.message === 'string' ? args.message : '';
        const response = await sendSocketRpc(
          adapterConfig.socketPath,
          adapterConfig.token,
          'echo',
          {
            message,
            clientName: context.attribution.client.name ?? 'unknown',
            isRemote: context.attribution.isRemote,
          },
        );

        return {
          content: [
            {
              type: 'text',
              text: typeof response?.reply === 'string' ? response.reply : JSON.stringify(response),
            },
          ],
          structuredContent: {
            reply: response?.reply ?? null,
            plugin: context.pluginName,
          },
        };
      },
    },
  ],
};

export default socketAdapterPlugin;
