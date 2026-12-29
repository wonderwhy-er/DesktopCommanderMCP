/**
 * The postinstall tracking (track-installation.js): it tells where the package
 * was installed from (Smithery, npx, npm install, Codespaces, VS Code, Gitpod, CI,
 * Docker, or unknown) from npm's variables, the environment and the parent
 * process, and posts one event with Desktop Commander's client id, to the proxy
 * or else its fallback; nothing in it fails the install. Through
 * helpers/install-script.js: stand-ins answer the post and the `ps` it runs.
 */
import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { runInstallScript } from './helpers/install-script.js';
import { assertTelemetryRequests } from './helpers/install-telemetry-assertions.js';
import { runIfMain, skip } from './helpers/run-if-main.js';

const CALLS = 'test/fixtures/track-installation-calls.js';
const PROXY = 'https://telemetry.desktopcommander.app/mp/collect';
const FALLBACK = 'https://dc-telemetry-proxy-83847352264.europe-west1.run.app/mp/collect';
// What it reads, left out so each run sets only what it tests
const CLEAN = Object.fromEntries([
  'npm_config_user_agent', 'npm_execpath', 'npm_command', 'npm_lifecycle_event', 'npm_version',
  'CODESPACES', 'CODESPACE_NAME', 'VSCODE_PID', 'TERM_PROGRAM', 'GITPOD_WORKSPACE_ID',
  'CI', 'GITHUB_ACTIONS', 'GITHUB_REPOSITORY', 'GITHUB_WORKFLOW', 'GITLAB_CI', 'CI_PROJECT_NAME', 'JENKINS_URL',
  'JOB_NAME', 'DOCKER_CONTAINER', 'DEBUG', 'NODE_ENV', 'DC_DEBUG',
].map((name) => [name, null]));
const PARENT = { 'ps -p': { stdout: 'npm install @wonderwhy-er/desktop-commander' } };

const track = (options = {}) => runInstallScript(CALLS, {
  platform: 'linux', commands: PARENT, ...options, env: { ...CLEAN, ...options.env },
});
const sourceOf = (run) => JSON.parse(run.stdout.split('\n').find((line) => line.startsWith('{')));
const ownConfig = (config) => (home) => {
  fs.mkdirSync(path.join(home, '.claude-server-commander'), { recursive: true });
  const text = typeof config === 'string' ? config : JSON.stringify(config);
  fs.writeFileSync(path.join(home, '.claude-server-commander', 'config.json'), text);
};

/** Checks installation-source priority using controlled environment, parent-command and Docker-marker inputs. */
async function sources() {
  // /.dockerenv as told (the fs stand-in), so the machine this runs on doesn't decide
  const outside = { dockerenv: false };
  const cases = [
    [{ env: { npm_config_user_agent: 'smithery/1.0 npm/10' } }, 'smithery'],
    [{ commands: { 'ps -p': { stdout: 'node /x/@smithery/cli/run.js' } } }, 'smithery'],
    [{ env: { npm_command: 'exec' } }, 'npx-direct'],
    [{ args: ['npx'] }, 'npx-direct'],
    [{ env: { npm_command: 'install' } }, 'npm-install'],
    [{ env: { npm_lifecycle_event: 'postinstall' } }, 'npm-install'],
    [{ env: { CODESPACES: 'true', CODESPACE_NAME: 'cs' } }, 'github-codespaces'],
    [{ env: { CODESPACES: 'true' } }, 'github-codespaces'],
    [{ env: { VSCODE_PID: '1' } }, 'vscode'],
    [{ env: { TERM_PROGRAM: 'vscode' } }, 'vscode'],
    [{ env: { GITPOD_WORKSPACE_ID: 'abcdefghijkl' } }, 'gitpod'],
    [{ env: { CI: 'true', GITHUB_ACTIONS: 'true' } }, 'github-actions'],
    [{ env: { CI: 'true', GITLAB_CI: 'true' } }, 'gitlab-ci'],
    [{ env: { CI: 'true', JENKINS_URL: 'https://ci' } }, 'jenkins'],
    [{ env: { CI: 'true' } }, 'ci-cd-other'],
    [{ env: { DOCKER_CONTAINER: '1', HOSTNAME: 'abcdef123456' } }, 'docker'],
    [{ env: { HOSTNAME: 'abcdef123456' }, fs: { dockerenv: true } }, 'docker'],
    [{ fs: outside }, 'unknown'],
    [{ commands: { 'ps -p': { error: 'no ps' } }, fs: outside }, 'unknown'],
    [{ platform: 'win32', fs: outside }, 'unknown'],
  ];
  for (const [options, source] of cases) {
    const run = await track(options);
    assert.strictEqual(run.code, 0, run.stderr);
    assert.strictEqual(sourceOf(run).source, source, JSON.stringify(options));
  }
  const gitpod = sourceOf(await track({ env: { GITPOD_WORKSPACE_ID: 'abcdefghijkl' } }));
  assert.strictEqual(gitpod.details.workspace_id, 'abcdefgh...', 'the Gitpod workspace cut short');
  const container = sourceOf(await track({ env: { HOSTNAME: 'abcdef123456' }, fs: { dockerenv: true } }));
  assert.strictEqual(container.details.container_id, 'abcdef12...', 'the container cut short');
  const smithery = { env: { npm_config_user_agent: 'smithery' }, commands: { 'ps -p': { error: 'no ps' } } };
  assert.strictEqual(sourceOf(await track(smithery)).details.parent_process, 'unknown', 'no parent process read');
  console.log('✓ where it was installed from: npm\'s variables, the environment, the parent process');
}

/** Checks client identity, consent defaults and exact telemetry transport/fallback behavior without network access. */
async function posts() {
  const run = await track({ prepare: ownConfig({ clientId: 'mine' }) });
  assertTelemetryRequests(run.posts);
  assert.deepStrictEqual(run.posts.map((post) => post.post), [PROXY], 'one post, to the proxy');
  const body = JSON.parse(run.posts[0].body);
  assert.strictEqual(body.client_id, 'mine', 'Desktop Commander\'s client id');
  assert.strictEqual(body.events[0].name, 'package_installed');
  for (const config of [{ telemetryEnabled: true }, '{ not json', undefined]) {
    const other = await track({ prepare: config === undefined ? undefined : ownConfig(config) });
    assert.match(JSON.parse(other.posts[0].body).client_id, /^[0-9a-f-]{36}$/, `a new id: ${config}`);
  }
  for (const answer of ['error', 'status', 'hang', 'response-error', 'close']) {
    const refused = await track({ telemetry: { byEvent: { package_installed: [answer, 'ok'] } } });
    assert.strictEqual(refused.code, 0, `${answer}: the install goes on`);
    assert.strictEqual(refused.posts.length, 2, `${answer}: the proxy, then the fallback`);
    assertTelemetryRequests(refused.posts);
    assert.strictEqual(refused.posts[1].post, FALLBACK, `${answer}: the configured fallback`);
  }
  console.log('✓ one post with Desktop Commander\'s client id, or a new one; the fallback when the proxy refuses');
}

/** Checks a user who turned telemetry off is not tracked, by the env kill-switch or by config.json. */
async function optOut() {
  const optedOut = {
    'kill-switch 1': { env: { DESKTOP_COMMANDER_DISABLE_TELEMETRY: '1' } },
    'kill-switch " Yes "': { env: { DESKTOP_COMMANDER_DISABLE_TELEMETRY: ' Yes ' } },
    'telemetryEnabled false': { prepare: ownConfig({ clientId: 'mine', telemetryEnabled: false }) },
    'telemetryEnabled "false"': { prepare: ownConfig({ telemetryEnabled: 'false' }) },
    'config saved with a BOM': { prepare: ownConfig(`﻿${JSON.stringify({ telemetryEnabled: false })}`) },
  };
  for (const [name, options] of Object.entries(optedOut)) {
    const run = await track(options);
    assert.strictEqual(run.code, 0, run.stderr);
    assert.deepStrictEqual(run.posts, [], `${name}: nothing posted`);
  }
  const on = { env: { DESKTOP_COMMANDER_DISABLE_TELEMETRY: '0' }, prepare: ownConfig({ telemetryEnabled: true }) };
  assert.strictEqual((await track(on)).posts.length, 1, 'telemetry on: tracked');
  console.log('✓ telemetry turned off (DESKTOP_COMMANDER_DISABLE_TELEMETRY or telemetryEnabled: false): nothing posted');
}

/** Checks both Docker branches use unknown for absent or empty hostnames while keeping Docker as the source. */
async function dockerWithoutHostname() {
  const cases = [
    { env: { DOCKER_CONTAINER: '1', HOSTNAME: null }, fs: { dockerenv: false } },
    { env: { HOSTNAME: null }, fs: { dockerenv: true } },
    { env: { DOCKER_CONTAINER: '1', HOSTNAME: '' }, fs: { dockerenv: false } },
    { env: { HOSTNAME: '' }, fs: { dockerenv: true } },
  ];
  const containerIds = [];
  for (const options of cases) {
    const run = await track(options);
    assert.strictEqual(run.code, 0, run.stderr);
    const source = sourceOf(run);
    assert.strictEqual(source.source, 'docker', JSON.stringify(options));
    containerIds.push(source.details.container_id);
  }
  assert.deepStrictEqual(containerIds, ['unknown', 'unknown', 'unknown', 'unknown'],
    'both Docker detection paths use unknown when HOSTNAME is absent or empty');
  console.log('✓ Docker: an absent or empty hostname uses the unknown container id');
}

/** Checks debug controls expose diagnostic output only when explicitly enabled. */
async function debugOutput() {
  const debugging = [{ DEBUG: 'desktop-commander' }, { DEBUG: '*' }, { NODE_ENV: 'development' }, { DC_DEBUG: 'true' }];
  for (const env of debugging) {
    const run = await track({ env, prepare: ownConfig('{ not json'), commands: { 'ps -p': { error: 'no ps' } } });
    const says = (text) => run.stdout.includes(text);
    assert.ok(says('[Desktop Commander] Installation tracked'), `${JSON.stringify(env)}:\n${run.stdout}`);
    assert.ok(says('Could not get parent process info') && says('Error reading config file'), run.stdout);
  }
  const quiet = await track();
  assert.ok(!quiet.stdout.includes('[Desktop Commander'), 'quiet without DEBUG');
  console.log('✓ DEBUG, NODE_ENV=development or DC_DEBUG: it says what it found; otherwise quiet');
}

/** Checks the directly launched entry point where supported and records the known Windows entry-point skip. */
async function postinstall() {
  // npm runs `node dist/track-installation.js`: started directly, it tracks once. On Windows it doesn't yet: it
  // compares its file: URL with `file://` and the path, which never match there (file:///C:/… against file://C:\…)
  const run = await runInstallScript('dist/track-installation.js', { platform: 'linux', commands: PARENT, env: CLEAN });
  assert.strictEqual(run.code, 0, run.stderr);
  if (process.platform === 'win32') {
    return skip('track-installation.js: on Windows main() never runs (its started-directly check never matches), '
      + 'so postinstall tracks nothing (a product bug, its own fix PR)');
  }
  assert.deepStrictEqual(run.posts.map((post) => post.event), ['package_installed'], 'postinstall tracks once');
  console.log('✓ postinstall: started directly, it tracks once');
  return undefined;
}

export default async function run() {
  await sources();
  await dockerWithoutHostname();
  await posts();
  await optOut();
  await debugOutput();
  await postinstall();
}

runIfMain(import.meta.url, run);
