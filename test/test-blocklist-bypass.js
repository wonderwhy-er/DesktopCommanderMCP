/**
 * Tests for command blocklist bypass fixes
 * Covers: absolute path bypass (#218), command substitution bypass (#217)
 */

import assert from 'assert';
import { configManager } from '../dist/config-manager.js';
import { commandManager } from '../dist/command-manager.js';
import { exitProcess } from '../dist/utils/exit-process.js';
import { skip } from './helpers/run-if-main.js';
import { isTestHome } from './helpers/test-env.js';

/** Asserts that bash running `command` is refused for `name` */
async function assertBlocked(command, name) {
    const check = await commandManager.checkCommand(command, 'bash');
    console.log(`  ${command} =>`, check);
    assert.deepStrictEqual([check.verdict, check.name], ['blocked', name], `FAIL: should block "${name}" in ${command}`);
}

async function runTests() {
    // Sets blockedCommands, so only in a fresh test home
    if (!isTestHome()) {
        skip('test-blocklist-bypass.js sets blockedCommands; run it through the runner: node test/run-all-tests.js test-blocklist-bypass.js');
        return;
    }
    await configManager.setValue('blockedCommands', ['sudo', 'iptables', 'rm', 'python3', 'zsh']);

    console.log('Testing checkCommand and extractCommands...\n');

    try {
        // Test 1: absolute path should be normalized
        await assertBlocked('/usr/bin/sudo ls', 'sudo');

        // Test 2: $() command substitution inside quotes
        await assertBlocked('echo "$(iptables -L)"', 'iptables');

        // Test 3: backtick substitution
        await assertBlocked('echo `rm -rf /`', 'rm');

        // Test 4: normal command still works
        const cmds4 = commandManager.extractCommands('ls -la /home');
        console.log('  ls -la /home =>', cmds4);
        assert.ok(cmds4.includes('ls'), 'FAIL: should extract "ls" normally');

        // Test 5: nested $() inside $()
        const cmds5 = commandManager.extractCommands('echo $(cat $(which sudo))');
        console.log('  echo $(cat $(which sudo)) =>', cmds5);
        assert.ok(cmds5.includes('cat'), 'FAIL: should extract "cat" from nested $()');

        // Test 6: path with env var prefix
        await assertBlocked('HOME=/tmp /usr/sbin/iptables', 'iptables');

        // Test 7: backtick substitution inside quotes
        await assertBlocked('echo "`/usr/bin/sudo`"', 'sudo');

        // Test 8: dollar-prefixed tokens should be ignored
        const cmds8 = commandManager.extractCommands('$MYVAR ls');
        console.log('  $MYVAR ls =>', cmds8);
        assert.ok(cmds8.includes('ls'), 'FAIL: should extract "ls" and ignore $MYVAR');
        assert.ok(!cmds8.includes('$MYVAR'), 'FAIL: should not include $MYVAR as a command');

        // Test 9: a blocked executable passed as the shell itself is blocked (#1175),
        // even when the command text names no program at all
        const payload = '((exec("print(1)")))';
        for (const shell of ['python3', '/usr/bin/python3', 'zsh']) {
            const check = await commandManager.checkCommand(payload, shell);
            console.log(`  shell=${shell} =>`, check);
            assert.strictEqual(check.verdict, 'blocked', `FAIL: shell ${shell} should be blocked`);
        }

        // Test 10: an executable that isn't a shell the check can read fails closed
        // instead of running the command as `<executable> -c <command>` (#1175)
        const unsupported = await commandManager.checkCommand('echo hi', 'nu');
        console.log('  shell=nu =>', unsupported);
        assert.strictEqual(unsupported.verdict, 'failed', 'FAIL: unsupported shell should fail closed');

        // Test 11: reviewing the shell's block rule for this exact call still lets it run,
        // so the one-time command review keeps working for a blocked shell
        const reviewed = await commandManager.checkReviewedCommand(payload, 'python3', new Set(['python3']));
        console.log('  reviewed shell=python3 =>', reviewed);
        assert.notStrictEqual(reviewed.verdict, 'blocked', 'FAIL: reviewed shell should not stay blocked');
        assert.notStrictEqual(reviewed.verdict, 'failed', 'FAIL: reviewed shell should not fail closed');

        // Test 12: a supported, unblocked shell still runs ordinary commands
        const allowed = await commandManager.checkCommand('echo hi', 'bash');
        assert.strictEqual(allowed.verdict, 'allowed', 'FAIL: bash echo should be allowed');

        console.log('\nAll tests passed!');
    } catch (error) {
        console.error('Test failed:', error.message);
        exitProcess(1);
    }
}

runTests().catch((error) => {
    console.error('Test execution failed:', error);
    exitProcess(1);
});
