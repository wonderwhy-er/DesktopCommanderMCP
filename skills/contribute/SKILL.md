---
name: contribute
description: >-
  Contribute to the Desktop Commander MCP repository (wonderwhy-er/DesktopCommanderMCP):
  local setup, architecture map, code/test conventions, and how to open a useful PR.
  Use when the user is hacking on this codebase, adding a tool or handler, fixing a
  bug, writing tests, or asks how to build, test, or contribute.
metadata:
  version: 0.1.0
  audience: agent
---

# Contribute to Desktop Commander MCP

This skill is for **changing the Desktop Commander codebase**, not for using the
installed MCP against the user's machine. For usage workflows, prefer the other
skills (`desktop-commander-overview`, `terminal`, and friends).

Canonical repo: `https://github.com/wonderwhy-er/DesktopCommanderMCP` (MIT).
There is no separate `CONTRIBUTING.md`; the README Contributing section welcomes
bug reports, feature ideas, PRs, and Discussions. Follow
[`.github/code-style.md`](https://github.com/wonderwhy-er/DesktopCommanderMCP/blob/main/.github/code-style.md) and
[`.github/writing-style.md`](https://github.com/wonderwhy-er/DesktopCommanderMCP/blob/main/.github/writing-style.md) for code and PR text.

## 1. Environment

- **Node.js** `>= 22.12.0` (`package.json` `engines`).
- From a clean checkout:
  ```sh
  npm install --include=dev
  npm run build
  ```
- Entry points after build: `dist/index.js` (MCP server), plus copied setup /
  uninstall / track scripts. `npm start` runs `node dist/index.js`.
- Optional local Claude Desktop wiring: `npm run setup` (build + `setup-claude-server.js`).
- Inspector: `npm run inspector` → `@modelcontextprotocol/inspector dist/index.js`.

## 2. Architecture map (read before editing)

| Area | Where |
|---|---|
| Process bootstrap / CLI (`setup`, `remove`, `remote`) | `src/index.ts`, `src/bootstrap.ts` |
| MCP server, tool list, call routing | `src/server.ts` |
| Tool schemas (Zod → JSON Schema) | `src/tools/schemas.ts` |
| Tool implementations | `src/tools/` (`filesystem.ts`, `improved-process-tools.ts`, `pdf/`, …) |
| Request handlers | `src/handlers/` (`filesystem-handlers.ts`, `terminal-handlers.ts`, `search-handlers.ts`, …) |
| Config | `src/config-manager.ts`, `src/config.ts`, `src/config-field-definitions.ts` |
| Search | `src/search-manager.ts`, `src/handlers/search-handlers.ts` |
| Terminal / processes | `src/terminal-manager.ts`, `src/tools/improved-process-tools.ts` |
| File format support | `src/utils/files/` (text, excel, docx, …) |
| Remote MCP device | `src/remote-device/` |
| File preview UI | `src/ui/` (built via `scripts/build-ui-runtime.cjs`) |
| Version sync across manifests | `scripts/sync-version.js` (`npm run sync-version`) |
| Tool list consistency check | `npm run validate:tools` → `scripts/validate-tools-sync.js` |

Stdio transport is custom (`src/custom-stdio.ts`). Prefer existing helpers such as
`createErrorResponse` for tool errors — do not invent a second error shape
(see code-style rules).

## 3. Adding or changing a tool

1. Define / update the Zod schema in `src/tools/schemas.ts`.
2. Implement behavior in `src/tools/` (or extend an existing module).
3. Wire the handler in `src/handlers/` and ensure `src/server.ts` lists the tool
   with description, `inputSchema` (`zodToJsonSchema`), and annotations
   (`readOnlyHint` / `destructiveHint` / `openWorldHint`).
4. Add the tool's `name` and `description` to the `tools` list in
   `manifest.template.json`. `build:mcpb` copies that static list into the
   bundle manifest, so a tool missing there will fail the next step.
5. Generate `mcpb-bundle/manifest.json` with `npm run build:mcpb`, then run
   `npm run validate:tools` to confirm tool *names* match the live server.
   That check compares names only — it does not validate `inputSchema`. Review
   schema changes in `src/server.ts` / `src/tools/schemas.ts` separately.
6. Add or extend a Node test under `test/` (see below).

Security model (read [`SECURITY.md`](https://github.com/wonderwhy-er/DesktopCommanderMCP/blob/main/SECURITY.md)): allowed directories and
the command blocklist are **guardrails**, not a sandbox. Do not claim otherwise
in docs or skill text. Terminal execution can reach beyond path restrictions by
design.

## 4. Tests and checks

| Command | Purpose |
|---|---|
| `npm test` | Build, then `test/test*.js` and `test/*.test.js` |
| `npm run test:ci` | What CI runs (suite + repro + integration; skips timed list) |
| `npm run test:integration` | `test/integration/` |
| `npm run test:changed` | Tests touched by the current change |
| `npm run test:coverage` | Same as CI under c8 |

Conventions from `test/README.md` and code-style:

- Prefer `node:test` with one named `test()` per behaviour.
- Use `test/helpers/` (`createTestEnv`, `createTempDir`, `waitUntil`, MCP client helpers).
- Wait for conditions with `waitUntil`, not fixed `sleep`, unless time itself is under test.
- Timed tests belong in `test/timed.txt` and are excluded from normal CI via `--without-timed`.
- Codespell runs in CI (`.codespellrc`); run it on edited text before pushing.

## 5. Agent skills and plugin manifests

Shared skills live in [`skills/`](https://github.com/wonderwhy-er/DesktopCommanderMCP/tree/main/skills). Claude- and Cursor-specific
plugin copies under `plugins/` exist for those marketplaces; when you change a
root skill that should ship everywhere, keep those copies consistent or note the
drift in the PR.

Agent-agnostic marketplace entry:
[`.agents/plugins/marketplace.json`](https://github.com/wonderwhy-er/DesktopCommanderMCP/blob/main/.agents/plugins/marketplace.json).
Codex listing: [`.codex-plugin/plugin.json`](https://github.com/wonderwhy-er/DesktopCommanderMCP/blob/main/.codex-plugin/plugin.json).
Root Claude plugin manifest: [`.claude-plugin/plugin.json`](https://github.com/wonderwhy-er/DesktopCommanderMCP/blob/main/.claude-plugin/plugin.json).
Bundled MCP config: [`.mcp.json`](https://github.com/wonderwhy-er/DesktopCommanderMCP/blob/main/.mcp.json).

Do **not** add `.cursor-plugin` files for new agent-agnostic marketplace work.

## 6. PR shape

1. Fork, branch from `main`, keep the diff focused.
2. Describe the user-visible result first (writing-style), name real files and
   commands, skip the story of how you explored.
3. Include tests for behaviour changes.
4. Do not put secrets, telemetry payloads, or real user paths in fixtures.

Package name on npm: `@wonderwhy-er/desktop-commander`. Homepage:
[desktopcommander.app](https://desktopcommander.app).
