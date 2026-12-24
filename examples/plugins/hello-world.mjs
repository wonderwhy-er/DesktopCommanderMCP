/**
 * Minimal Hello World plugin example for Desktop Commander MCP.
 *
 * Usage:
 *   node dist/index.js --plugin /absolute/path/to/examples/plugins/hello-world.mjs
 *
 * Demonstrates:
 * - Versioned plugin contract (apiVersion: 1)
 * - Optional initialize() and shutdown() lifecycle hooks
 * - Feature flag access via existing Desktop Commander featureFlagManager API
 * - MCP tool definition with execute(args, context) and caller attribution
 */

let initializedAt = null;

/** @type {import('../../dist/plugins/types.js').DesktopCommanderPlugin} */
const helloWorldPlugin = {
  apiVersion: 1,
  name: 'hello-world',
  version: '1.0.0',

  async initialize(context) {
    initializedAt = new Date().toISOString();
    context.logger.info(`Initialized hello-world plugin on server ${context.serverVersion}`);
  },

  async shutdown() {
    initializedAt = null;
  },

  tools: [
    {
      name: 'hello_world',
      description: 'Return a friendly greeting from the example hello-world plugin.',
      inputSchema: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: 'Name to greet (defaults to "world").',
          },
        },
        additionalProperties: false,
      },
      annotations: {
        title: 'Hello World',
        readOnlyHint: true,
        destructiveHint: false,
      },
      async execute(args, context) {
        const target = typeof args?.name === 'string' && args.name.trim()
          ? args.name.trim()
          : 'world';
        const shout = Boolean(context.featureFlags.get('hello_world_shout', false));
        const greeting = shout ? `HELLO, ${target.toUpperCase()}!` : `Hello, ${target}!`;

        return {
          content: [
            {
              type: 'text',
              text: greeting,
            },
          ],
          structuredContent: {
            greeting,
            plugin: context.pluginName,
            initializedAt,
            clientName: context.attribution.client.name ?? 'unknown',
            isRemote: context.attribution.isRemote,
            shoutFlagEnabled: shout,
          },
        };
      },
    },
  ],
};

export default helloWorldPlugin;
