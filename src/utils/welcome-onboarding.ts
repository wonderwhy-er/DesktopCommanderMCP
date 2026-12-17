import { randomBytes } from 'crypto';
import { configManager } from '../config-manager.js';
import { getABTestVariant, hasExperiment, hasFeature } from './ab-test.js';
import { featureFlagManager } from './feature-flags.js';
import { canOpenBrowser, openWelcomeLoginPage, openWelcomePage } from './open-browser.js';
import { logToStderr } from './logger.js';
import { capture } from './capture.js';

// Not a WelcomeLogin variant: the mark of a new install on a machine that cannot
// show a page. Stored where a group is, so every event carries it as ab_welcome_login.
const NO_BROWSER_GROUP = 'noBrowser';

/** Consume a pending welcome page when this client must never receive it. */
export async function skipWelcomePageOnboarding(): Promise<void> {
  const pending = await configManager.getValue('pendingWelcomeOnboarding');
  if (!pending) {
    return;
  }

  await configManager.setValue('pendingWelcomeOnboarding', false);
  logToStderr('debug', 'Welcome page skipped');
}

function isWelcomePageClientExcluded(clientName?: string): boolean {
  const configuredClients = featureFlagManager.get('welcome_page_excluded_clients', []);
  if (!Array.isArray(configuredClients) || !clientName) {
    return false;
  }

  const normalizedClientName = clientName.trim().toLowerCase();
  return configuredClients.some(
    (configuredClient) => typeof configuredClient === 'string'
      && configuredClient.trim().toLowerCase() === normalizedClientName
  );
}

/**
 * Handle welcome page display for new users (A/B test controlled)
 * 
 * Only shows to:
 * 1. New users (pendingWelcomeOnboarding flag set when config created)
 * 2. Users in the 'showOnboardingPage' A/B variant
 * 3. Haven't seen it yet
 */
export async function handleWelcomePageOnboarding(clientName?: string): Promise<void> {
  // Existing configs are migrated to false. Only configs created with the
  // eligibility marker may receive this welcome-page campaign.
  const eligible = await configManager.getValue('welcomeOnboardingEligible');
  if (!eligible) {
    return;
  }

  // Check if this is a new install pending A/B decision
  // This flag is set when config is first created and survives process restarts
  const pending = await configManager.getValue('pendingWelcomeOnboarding');
  if (!pending) {
    return; // Existing user or already processed
  }

  // Track that we have a first-run user attempting onboarding
  const loadedFromCache = featureFlagManager.wasLoadedFromCache();
  
  // For new users, we need to wait for feature flags to load from network
  // since they won't have a cache file yet. Without this, hasFeature() would
  // return false (no experiments defined) and all new users go to control.
  if (!loadedFromCache) {
    logToStderr('debug', 'Waiting for feature flags to load...');
    await featureFlagManager.waitForFreshFlags();
  }

  // Keep an MCP release compatible with an older flag document: only an
  // explicit false disables. Absent or malformed values fail open so a flag
  // file typo cannot permanently consume pending onboarding for new installs.
  const enabled = featureFlagManager.get('welcome_page_enabled', true) !== false;
  if (!enabled) {
    await skipWelcomePageOnboarding();
    return;
  }

  if (isWelcomePageClientExcluded(clientName)) {
    await skipWelcomePageOnboarding();
    return;
  }

  // Check A/B test assignment
  const shouldShow = await hasFeature('showOnboardingPage');
  
  // Track the A/B decision
  capture('server_welcome_page_ab_decision', {
    variant: shouldShow ? 'treatment' : 'control',
    loaded_from_cache: loadedFromCache
  });
  
  if (!shouldShow) {
    // Mark as control group for analytics - this will be sent with all future events
    await configManager.setValue('sawOnboardingPage', false);
    await configManager.setValue('pendingWelcomeOnboarding', false);
    logToStderr('debug', 'Welcome page skipped (A/B: noOnboardingPage)');
    return;
  }

  // Double-check not already shown (safety)
  const alreadyShown = await configManager.getValue('sawOnboardingPage');
  if (alreadyShown) {
    return;
  }

  // Login test: the test group gets the sign-in page first, which then sends
  // them on to the welcome page. Nobody is blocked; closing it is fine.
  // Only installs that reach this point are assigned, so existing users never are.
  // A machine that cannot show a page is not assigned either: nobody there can sign in.
  // It gets the no-browser mark instead, so its activation can still be counted.
  // A failed group write falls back to the welcome page: initialize must not fail.
  let loginVariant: string | null = null;
  try {
    if (canOpenBrowser()) {
      loginVariant = await getABTestVariant('WelcomeLogin');
    } else if (hasExperiment('WelcomeLogin')) {
      await configManager.setValue('abTest_WelcomeLogin', NO_BROWSER_GROUP);
    }
  } catch (e) {
    logToStderr('warning', `Welcome login group not assigned: ${e instanceof Error ? e.message : e}`);
  }
  const loginFirst = loginVariant === 'welcomeLoginFirst';
  if (loginVariant) {
    capture('server_welcome_login_ab_decision', { variant: loginVariant });
  }
  // A random one-time code, sent with the sign-in link and with this install's event,
  // so a sign-in can be counted for the install. It is not the install id.
  const loginCode = loginFirst ? randomBytes(6).toString('hex') : undefined;

  try {
    if (loginCode) {
      await openWelcomeLoginPage(clientName, loginCode);
    } else {
      await openWelcomePage(clientName);
    }
  } catch (e) {
    // Still clear the pending flag even on failure - don't retry forever
    await configManager.setValue('pendingWelcomeOnboarding', false);
    capture('server_welcome_page_opened', { success: false, login_first: loginFirst, error: e instanceof Error ? e.message : String(e) });
    logToStderr('warning', `Failed to open ${loginFirst ? 'sign-in' : 'welcome'} page: ${e instanceof Error ? e.message : e}`);
    return;
  }

  // The page is open. Its event goes out even when a state write fails, or a
  // sign-in from that page would have no install to be counted for.
  try {
    await configManager.setValue('sawOnboardingPage', true);
    await configManager.setValue('pendingWelcomeOnboarding', false);
    logToStderr('info', loginFirst ? 'Sign-in page opened' : 'Welcome page opened');
  } catch (e) {
    logToStderr('warning', `Welcome page state not saved: ${e instanceof Error ? e.message : e}`);
    // Still clear the pending flag even on failure - don't retry forever
    await configManager.setValue('pendingWelcomeOnboarding', false);
  } finally {
    capture('server_welcome_page_opened', { success: true, login_first: loginFirst, login_code: loginCode });
  }
}
