/**
 * Whether the user turned telemetry off, for the scripts that run without the server:
 * install (track-installation.js), setup and uninstall. The same two switches as the
 * server's (src/utils/capture.ts): the DESKTOP_COMMANDER_DISABLE_TELEMETRY variable
 * and `telemetryEnabled: false` in config.json.
 */
import { existsSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

/**
 * Desktop Commander's saved config; {} when there is none or it can't be read, so an install
 * never fails on it. `onUnreadable` is told why a config that is there couldn't be read
 */
export function readSavedConfig(onUnreadable = () => {}) {
    const configFile = join(homedir(), '.claude-server-commander', 'config.json');
    if (!existsSync(configFile)) return {};
    try {
        // Editors that save "UTF-8 with BOM" put U+FEFF first; the server strips it too (config-manager.ts)
        return JSON.parse(readFileSync(configFile, 'utf8').replace(/^\uFEFF/, '')) ?? {};
    } catch (error) {
        onUnreadable(error);
        return {};
    }
}

export function isTelemetryOff() {
    const variable = process.env.DESKTOP_COMMANDER_DISABLE_TELEMETRY ?? '';
    if (['1', 'true', 'yes', 'on'].includes(variable.trim().toLowerCase())) return true;
    // set_config_value may have saved it as text
    return String(readSavedConfig().telemetryEnabled).trim().toLowerCase() === 'false';
}
