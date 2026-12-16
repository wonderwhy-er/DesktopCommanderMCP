/**
 * Welcome login test: a failed group write must not stop the client
 * connecting, and a staging sign-in URL override keeps its own query.
 *
 * Runs in-process against dist/ with a temporary HOME and a stand-in browser
 * opener that records the URL instead of opening it.
 */

import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runIfMain, skip } from './helpers/run-if-main.js';

const home = mkdtempSync(path.join(os.tmpdir(), 'dc-welcome-login-'));
const configDir = path.join(home, '.claude-server-commander');
const fakeBin = path.join(home, 'bin');
const openedFile = path.join(home, 'opened.txt');

function setUp() {
  mkdirSync(configDir, { recursive: true });
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({
    telemetryEnabled: false,
    welcomeOnboardingEligible: true,
    pendingWelcomeOnboarding: true,
  }));
  writeFileSync(path.join(configDir, 'feature-flags.json'), JSON.stringify({
    version: 'test',
    flags: {
      experiments: {
        OnboardingPreTool: { variants: [{ name: 'showOnboardingPage', weight: 100 }] },
        WelcomeLogin: {
          variants: [
            { name: 'welcomeNoLogin', weight: 0 },
            { name: 'welcomeLoginFirst', weight: 100 },
          ],
        },
      },
    },
  }));
  for (const opener of ['open', 'xdg-open']) {
    const script = path.join(fakeBin, opener);
    writeFileSync(script, `#!/bin/sh\nprintf '%s\\n' "$1" >> "${openedFile}"\n`);
    chmodSync(script, 0o755);
  }
  // config.js reads the home directory when it is first imported.
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.DC_FLAG_URL = 'http://127.0.0.1:9/';
  process.env.PATH = `${fakeBin}${path.delimiter}${process.env.PATH}`;
}

function opened() {
  try {
    return readFileSync(openedFile, 'utf8').trim().split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

async function runTests() {
  if (process.platform === 'win32') {
    return skip('welcome login onboarding: the stand-in browser opener is a shell script');
  }
  setUp();
  try {
    const { configManager } = await import('../dist/config-manager.js');
    const { featureFlagManager } = await import('../dist/utils/feature-flags.js');
    const { handleWelcomePageOnboarding } = await import('../dist/utils/welcome-onboarding.js');
    const { openWelcomeLoginPage } = await import('../dist/utils/open-browser.js');
    await featureFlagManager.initialize();

    // The group write fails (disk full, lock): the welcome page opens instead.
    const setValue = configManager.setValue.bind(configManager);
    configManager.setValue = async (key, value, options) => {
      if (key === 'abTest_WelcomeLogin') {
        throw new Error('disk full');
      }
      return setValue(key, value, options);
    };
    await handleWelcomePageOnboarding('claude-code');
    configManager.setValue = setValue;
    assert.deepEqual(opened(), ['https://desktopcommander.app/welcome/?utm_source=claude-code']);
    assert.equal(await configManager.getValue('pendingWelcomeOnboarding'), false);
    assert.equal(await configManager.getValue('sawOnboardingPage'), true);
    assert.equal(await configManager.getValue('abTest_WelcomeLogin'), undefined);
    console.log('✓ A failed group write opens the welcome page and initialize goes on');

    // A staging override with its own query keeps it and adds local_login.
    process.env.DC_LOCAL_LOGIN_URL = 'http://127.0.0.1:3047/login?env=stg';
    await openWelcomeLoginPage('claude-code');
    const url = new URL(opened().at(-1));
    assert.equal(url.searchParams.get('env'), 'stg');
    assert.equal(url.searchParams.get('local_login'), 'claude-code');
    console.log('✓ A sign-in URL override keeps its own query');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

runIfMain(import.meta.url, runTests);
