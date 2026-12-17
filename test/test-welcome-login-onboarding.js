/**
 * Welcome login test: a failed group or state write must not stop the client
 * connecting, a machine that cannot show a page is marked instead of assigned,
 * and a staging sign-in URL override keeps its own query.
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
    const { canOpenBrowser, openWelcomeLoginPage, welcomeLoginValue } = await import('../dist/utils/open-browser.js');
    await featureFlagManager.initialize();

    // A new install about to open its page, on Linux with a display: the stand-in
    // xdg-open is on PATH. Pinned, so every platform runs the same cases.
    const platform = os.platform;
    const { DISPLAY, WAYLAND_DISPLAY, PATH } = process.env;
    const setValue = configManager.setValue.bind(configManager);
    const getFlag = featureFlagManager.get.bind(featureFlagManager);
    const failWrites = (failing) => {
      configManager.setValue = async (key, value, options) => {
        if (key === failing) {
          throw new Error('disk full');
        }
        return setValue(key, value, options);
      };
    };
    const newInstall = async () => {
      await configManager.setValue('pendingWelcomeOnboarding', true);
      await configManager.setValue('sawOnboardingPage', false);
      await handleWelcomePageOnboarding('claude-code');
    };
    const noDisplay = () => {
      delete process.env.DISPLAY;
      delete process.env.WAYLAND_DISPLAY;
    };
    const welcomeUrl = 'https://desktopcommander.app/welcome/?utm_source=claude-code';
    os.platform = () => 'linux';
    process.env.DISPLAY = ':0';
    delete process.env.WAYLAND_DISPLAY;
    try {
      // The group write fails (disk full, lock): the welcome page opens instead.
      assert.equal(canOpenBrowser(), true);
      failWrites('abTest_WelcomeLogin');
      await handleWelcomePageOnboarding('claude-code');
      configManager.setValue = setValue;
      assert.deepEqual(opened(), [welcomeUrl]);
      assert.equal(await configManager.getValue('pendingWelcomeOnboarding'), false);
      assert.equal(await configManager.getValue('sawOnboardingPage'), true);
      assert.equal(await configManager.getValue('abTest_WelcomeLogin'), undefined);
      console.log('✓ A failed group write opens the welcome page and initialize goes on');

      // No display (cloud and CI sessions) and no WelcomeLogin in the flags: no mark.
      noDisplay();
      assert.equal(canOpenBrowser(), false);
      featureFlagManager.get = (key, fallback) => {
        const value = getFlag(key, fallback);
        if (key !== 'experiments') return value;
        const { WelcomeLogin, ...others } = value;
        return others;
      };
      await newInstall();
      featureFlagManager.get = getFlag;
      assert.equal(await configManager.getValue('abTest_WelcomeLogin'), undefined);
      console.log('✓ Without the experiment, a machine with no display gets no mark');

      // No display, and the mark cannot be written: initialize goes on.
      failWrites('abTest_WelcomeLogin');
      await newInstall();
      configManager.setValue = setValue;
      assert.equal(await configManager.getValue('abTest_WelcomeLogin'), undefined);
      assert.equal(await configManager.getValue('pendingWelcomeOnboarding'), false);
      console.log('✓ A failed mark write does not stop initialize');

      // No display: marked, not assigned, and the welcome page is tried as before.
      await newInstall();
      assert.equal(await configManager.getValue('abTest_WelcomeLogin'), 'noBrowser');
      assert.equal(opened().at(-1), welcomeUrl);
      console.log('✓ A machine with no display is marked noBrowser, not assigned');

      // A display but no xdg-open: cannot show a page either.
      process.env.DISPLAY = ':0';
      process.env.PATH = configDir;
      assert.equal(canOpenBrowser(), false);
      process.env.PATH = PATH;
      console.log('✓ A machine with no xdg-open cannot show a page');

      // A display and xdg-open: assigned, and the test group gets the sign-in page.
      assert.equal(canOpenBrowser(), true);
      await newInstall();
      assert.equal(await configManager.getValue('abTest_WelcomeLogin'), 'welcomeLoginFirst');
      assert.match(opened().at(-1), /^https:\/\/auth\.desktopcommander\.app\/\?local_login=claude-code\.[0-9a-f]{12}$/);
      console.log('✓ A machine that can show a page is assigned, and its sign-in link carries a one-time code');

      // The page opens but its state cannot be saved: initialize goes on, no retry is left.
      const pages = opened().length;
      await configManager.setValue('pendingWelcomeOnboarding', true);
      await configManager.setValue('sawOnboardingPage', false);
      failWrites('sawOnboardingPage');
      await handleWelcomePageOnboarding('claude-code');
      configManager.setValue = setValue;
      assert.equal(opened().length, pages + 1);
      assert.equal(await configManager.getValue('pendingWelcomeOnboarding'), false);
      console.log('✓ A failed state write after the page opens does not stop initialize');

      for (const name of ['darwin', 'win32']) {
        os.platform = () => name;
        noDisplay();
        assert.equal(canOpenBrowser(), true, name);
      }
      console.log('✓ macOS and Windows can always show a page');
    } finally {
      os.platform = platform;
      configManager.setValue = setValue;
      featureFlagManager.get = getFlag;
      process.env.PATH = PATH;
      for (const [key, value] of Object.entries({ DISPLAY, WAYLAND_DISPLAY })) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }

    // A staging override with its own query keeps it and adds local_login.
    process.env.DC_LOCAL_LOGIN_URL = 'http://127.0.0.1:3047/login?env=stg';
    await openWelcomeLoginPage('claude-code', '0123456789ab');
    const url = new URL(opened().at(-1));
    assert.equal(url.searchParams.get('env'), 'stg');
    assert.equal(url.searchParams.get('local_login'), 'claude-code.0123456789ab');
    console.log('✓ A sign-in URL override keeps its own query');

    // The sign-in page passes on a plain name of up to 64 characters only.
    assert.equal(welcomeLoginValue(undefined, '0123456789ab'), 'unknown.0123456789ab');
    assert.equal(welcomeLoginValue('Cherry Studio', '0123456789ab'), 'Cherry Studio.0123456789ab');
    const plugin = welcomeLoginValue('local-agent-mode-plugin:8d52a3a6-3a2d-4a54-8d1d-e08585a97642:desktop-commander', '0123456789ab');
    assert.match(plugin, /^[a-zA-Z0-9._ -]{1,64}$/);
    assert.equal(plugin, 'local-agent-mode-plugin-8d52a3a6-3a2d-4a54-8d1d-e08.0123456789ab');
    console.log('✓ The value sent to the sign-in page is always a plain name that ends with the code');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

runIfMain(import.meta.url, runTests);
