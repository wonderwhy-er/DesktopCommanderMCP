#!/usr/bin/env node

/**
 * Desktop Commander - Release Trigger Script
 *
 * Pushing a version tag starts release.yml for stable releases or
 * release-alpha.yml for the npm alpha channel.
 *
 * Stable releases run tests locally before the version bump. Alpha releases
 * build locally, then GitHub Actions tests the tagged commit before publishing.
 */

const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { nextStableVersion, nextAlphaVersion } = require('./release-version.cjs');

const REPO_URL = 'https://github.com/wonderwhy-er/DesktopCommanderMCP';

// Colors for output
const colors = {
    reset: '\x1b[0m',
    red: '\x1b[31m',
    green: '\x1b[32m',
    yellow: '\x1b[33m',
    blue: '\x1b[34m',
    cyan: '\x1b[36m',
};

function printStep(message) {
    console.log(`${colors.blue}==>${colors.reset} ${message}`);
}

function printSuccess(message) {
    console.log(`${colors.green}✓${colors.reset} ${message}`);
}

function printError(message) {
    console.error(`${colors.red}✗${colors.reset} ${message}`);
}

function printWarning(message) {
    console.log(`${colors.yellow}⚠${colors.reset} ${message}`);
}

function printInfo(message) {
    console.log(`${colors.cyan}ℹ${colors.reset} ${message}`);
}

function exec(command, options = {}) {
    return execSync(command, {
        encoding: 'utf8',
        stdio: options.silent ? 'pipe' : 'inherit',
        ...options,
    });
}

function execSilent(command, options = {}) {
    try {
        return exec(command, { silent: true, ...options });
    } catch (error) {
        if (options.ignoreError) return '';
        throw error;
    }
}

/**
 * Ask the user to confirm before doing anything irreversible.
 * Skipped with --yes. Non-interactive runs (no TTY) must pass --yes.
 */
function confirm(question) {
    if (!process.stdin.isTTY) {
        printError('Not an interactive terminal. Pass --yes to confirm automatically.');
        process.exit(1);
    }
    return new Promise(resolve => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        rl.question(`${question} [y/N] `, answer => {
            rl.close();
            resolve(/^y(es)?$/i.test(answer.trim()));
        });
    });
}

function parseArgs() {
    const args = process.argv.slice(2);
    const options = {
        bumpType: 'patch',
        skipTests: false,
        dryRun: false,
        alpha: false,
        help: false,
        yes: false,
        rehearsal: false,
        // These switch to dispatch mode: the release runs in CI via
        // `gh workflow run` so the skip flags reach the workflow inputs.
        skipNpm: false,
        skipRegistry: false,
        skipGithubRelease: false,
        tag: '',
    };

    for (const arg of args) {
        switch (arg) {
            case '--minor': options.bumpType = 'minor'; break;
            case '--major': options.bumpType = 'major'; break;
            case '--skip-tests': options.skipTests = true; break;
            case '--alpha': options.alpha = true; break;
            case '--dry-run': options.dryRun = true; break;
            case '--yes':
            case '-y': options.yes = true; break;
            case '--rehearsal': options.rehearsal = true; break;
            case '--skip-npm': options.skipNpm = true; break;
            case '--skip-registry': options.skipRegistry = true; break;
            case '--skip-github-release': options.skipGithubRelease = true; break;
            case '--help':
            case '-h': options.help = true; break;
            default:
                if (arg.startsWith('--tag=')) {
                    options.tag = arg.slice('--tag='.length);
                    if (!options.tag) {
                        printError('--tag= requires a value, e.g. --tag=v0.2.48');
                        process.exit(1);
                    }
                    break;
                }
                printError(`Unknown option: ${arg}`);
                console.log("Run 'node scripts/publish-release.cjs --help' for usage information.");
                process.exit(1);
        }
    }

    return options;
}

function showHelp() {
    console.log('Usage: node scripts/publish-release.cjs [OPTIONS]');
    console.log('');
    console.log('Pushes a version tag to trigger GitHub Actions.');
    console.log('Stable releases use release.yml for GitHub + MCPB, npm and the MCP Registry.');
    console.log('Alpha releases use release-alpha.yml for npm only.');
    console.log('');
    console.log('Options:');
    console.log('  --minor         Bump minor version (default: patch)');
    console.log('  --major         Bump major version (default: patch)');
    console.log('  --skip-tests    Skip full tests in CI. Build and version checks still run.');
    console.log('  --alpha         Push the current branch and alpha-v.X.Y.Z-alpha.N');
    console.log('                  for tests on GitHub and publishing to npm under the alpha tag');
    console.log('  --dry-run       Show what would happen without changing anything');
    console.log('  --rehearsal     Push a test-vX.Y.Z tag: CI runs the whole pipeline in');
    console.log('                  safety mode (npm dry-run, DRAFT release, registry');
    console.log('                  validate+login only) — nothing is published');
    console.log('  --yes, -y       Skip the confirmation prompt');
    console.log('  --help, -h      Show this help message');
    console.log('');
    console.log('Partial releases (run in CI via gh workflow dispatch, needs gh login):');
    console.log('  --skip-npm             Skip npm publish');
    console.log('  --skip-registry        Skip MCP Registry publish');
    console.log('  --skip-github-release  Skip GitHub release + MCPB asset');
    console.log('  --tag=vX.Y.Z           Re-release an existing tag instead of cutting a new one');
    console.log('  Any of these switches to dispatch mode: CI runs the tests, bumps,');
    console.log('  tags, and publishes the non-skipped targets.');
    console.log('');
    console.log('Examples:');
    console.log('  node scripts/publish-release.cjs              # Patch release (0.2.16 -> 0.2.17)');
    console.log('  node scripts/publish-release.cjs --minor      # Minor release (0.2.16 -> 0.3.0)');
    console.log('  node scripts/publish-release.cjs --dry-run    # Preview without releasing');
    console.log('  node scripts/publish-release.cjs --alpha      # Alpha to npm only');
    console.log('  node scripts/publish-release.cjs --skip-registry        # New release, npm + GitHub only');
    console.log('  node scripts/publish-release.cjs --tag=v0.2.48          # Re-run a failed release');
    console.log('  node scripts/publish-release.cjs --tag=v0.2.48 --skip-npm  # Re-run, registry/release only');
}

/**
 * Dispatch the release to CI with workflow inputs (skip flags and/or an
 * existing tag). Used whenever a flag can't ride on a plain tag push.
 */
async function dispatchRelease(options) {
    if (options.alpha) {
        printError('--alpha cannot be combined with --skip-npm, --skip-registry, --skip-github-release or --tag.');
        process.exit(1);
    }
    if (options.tag && !/^v\d+\.\d+\.\d+$/.test(options.tag)) {
        printError(`--tag must look like vX.Y.Z (got "${options.tag}")`);
        process.exit(1);
    }

    const ghArgs = ['workflow', 'run', 'release.yml', '--ref', 'main'];
    if (options.tag) {
        ghArgs.push('-f', `tag=${options.tag}`);
    } else {
        ghArgs.push('-f', `bump=${options.bumpType}`);
    }
    if (options.skipTests) ghArgs.push('-f', 'skip_tests=true');
    if (options.skipNpm) ghArgs.push('-f', 'skip_npm=true');
    if (options.skipRegistry) ghArgs.push('-f', 'skip_registry=true');
    if (options.skipGithubRelease) ghArgs.push('-f', 'skip_github_release=true');

    const command = `gh ${ghArgs.join(' ')}`;

    printStep('Dispatch mode: the release will run in CI with the requested options.');
    if (options.tag) {
        printInfo(`Re-releasing existing tag ${options.tag}`);
    } else {
        printInfo(`CI will ${options.skipTests ? 'skip the full tests and ' : 'run tests, then '}bump (${options.bumpType}), commit, tag, and publish.`);
    }

    const skips = [
        options.skipNpm && 'npm publish',
        options.skipRegistry && 'MCP Registry publish',
        options.skipGithubRelease && 'GitHub release + MCPB asset',
    ].filter(Boolean);
    if (skips.length) {
        printInfo(`CI will SKIP: ${skips.join(', ')}`);
    }
    printInfo(`Command: ${command}`);

    if (options.dryRun) {
        printWarning('DRY RUN - not dispatching');
        return;
    }

    if (!options.yes && !(await confirm('Dispatch this release to CI?'))) {
        printWarning('Aborted, nothing was done.');
        return;
    }

    if (!execSilent('command -v gh', { ignoreError: true }).trim()) {
        printError('gh CLI not found. Install it (brew install gh) and run "gh auth login",');
        printError('or start the release from the GitHub UI: Actions → Release → Run workflow.');
        process.exit(1);
    }

    exec(command);
    printSuccess('Release dispatched to CI');
    printInfo(`Watch it: ${REPO_URL}/actions/workflows/release.yml`);
}

/**
 * Rehearsal: force-push a test-v<version> tag at the current HEAD. CI runs the
 * full pipeline in safety mode — npm publish --dry-run, DRAFT GitHub release,
 * registry validate + OIDC login without publish. Works from any branch, so a
 * changed workflow can be tested before it reaches main (tag-triggered runs
 * use the workflow file at the tagged commit).
 */
async function rehearsalRelease(options) {
    const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'));
    const tag = `test-v${pkg.version}`;
    const branch = execSilent('git rev-parse --abbrev-ref HEAD', { ignoreError: true }).trim();
    const dirty = execSilent('git status --porcelain', { ignoreError: true }).trim();

    printStep(`Rehearsal: run the release pipeline in CI without publishing anything.`);
    printInfo(`Tag ${tag} will be force-pushed at HEAD of "${branch}" — CI runs THAT commit's workflow.`);
    printInfo('CI will: build the MCPB, npm publish --dry-run, create a DRAFT release');
    printInfo('with the .mcpb attached, validate server.json, and prove the registry');
    printInfo('OIDC login. Nothing is published anywhere.');
    if (dirty) {
        printWarning('Working tree has uncommitted changes — they will NOT be part of the rehearsal (the tag points at the last commit).');
    }
    console.log('');

    if (options.dryRun) {
        printWarning(`DRY RUN - would run: git tag -f ${tag} && git push -f origin ${tag}`);
        return;
    }

    if (!options.yes && !(await confirm(`Push rehearsal tag ${tag} now?`))) {
        printWarning('Aborted, nothing was done.');
        return;
    }

    exec(`git tag -f ${tag}`);
    exec(`git push -f origin ${tag}`);
    printSuccess(`Rehearsal started for ${tag}`);
    printInfo(`Watch it: ${REPO_URL}/actions/workflows/release.yml`);
    console.log('');
    console.log('When done, inspect the draft release and the npm dry-run log, then clean up:');
    console.log(`  gh release delete ${tag} --yes`);
    console.log(`  git push origin :refs/tags/${tag} && git tag -d ${tag}`);
}

async function publishRelease() {
    const options = parseArgs();

    if (options.help) {
        showHelp();
        return;
    }

    if (options.rehearsal) {
        if (options.alpha || options.tag || options.skipNpm || options.skipRegistry || options.skipGithubRelease) {
            printError('--rehearsal cannot be combined with --alpha, --tag, or skip flags.');
            process.exit(1);
        }
        await rehearsalRelease(options);
        return;
    }

    // Stable releases pass skip flags through dispatch. Alpha keeps its tag trigger.
    if (options.skipNpm || options.skipRegistry || options.skipGithubRelease || options.tag
        || (options.skipTests && !options.alpha)) {
        await dispatchRelease(options);
        return;
    }

    const packageJsonPath = path.join(process.cwd(), 'package.json');
    if (!fs.existsSync(packageJsonPath)) {
        printError('package.json not found. Please run this script from the project root.');
        process.exit(1);
    }

    const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
    const currentVersion = packageJson.version;

    console.log('');
    console.log('╔══════════════════════════════════════════════════════════╗');
    console.log('║         Desktop Commander Release Publisher             ║');
    console.log('╚══════════════════════════════════════════════════════════╝');
    console.log('');
    printStep(`Current version: ${currentVersion}`);
    printStep(`Release type: ${options.alpha ? 'alpha (npm only)' : options.bumpType} via CI`);
    if (options.dryRun) {
        printWarning('DRY RUN MODE - no changes will be made');
    }
    console.log('');

    const branch = execSilent('git branch --show-current').trim();
    if (!branch) {
        printError('Check out a branch before releasing.');
        process.exit(1);
    }
    if (!options.alpha && branch !== 'main') {
        printError(`Stable releases must be cut from main (currently on "${branch}").`);
        process.exit(1);
    }

    // Guard: a dirty tree would end up inside the release commit
    const gitStatus = execSilent('git status --porcelain').trim();
    if (gitStatus && !options.dryRun) {
        printError('Working tree is not clean. Commit or stash your changes first:');
        console.log(gitStatus);
        process.exit(1);
    }

    // Show the full plan and get one confirmation before anything runs
    const plannedVersion = options.alpha
        ? nextAlphaVersion(currentVersion)
        : nextStableVersion(currentVersion, options.bumpType);
    const tagName = options.alpha ? `alpha-v.${plannedVersion}` : `v${plannedVersion}`;
    const localCommand = options.alpha ? 'npm run build' : 'npm test';
    console.log('Release plan:');
    console.log(`  1. ${options.alpha ? 'Build project' : 'Run tests'} (local, nothing changed yet)`);
    console.log(`  2. Bump version ${currentVersion} → ${plannedVersion} and commit`);
    console.log(`  3. Push ${branch} + tag ${tagName} to origin — this starts the CI release:`);
    if (options.alpha) {
        console.log(`     ${options.skipTests ? 'Skip tests' : 'Run npm test'} on GitHub → npm publish --tag alpha`);
    } else {
        console.log('     build MCPB → publish npm → GitHub release with .mcpb asset');
        console.log('     (picked up by the Claude directory) → publish MCP Registry');
    }
    console.log('');

    if (!options.dryRun && !options.yes && !(await confirm(`Release ${tagName} now?`))) {
        printWarning('Aborted, nothing was done.');
        return;
    }
    console.log('');

    // Step 1: tests/build BEFORE the bump, so a failure leaves nothing behind
    printStep(`Step 1/3: Running ${localCommand} locally...`);
    if (options.dryRun) {
        printWarning(`Would run: ${localCommand}`);
    } else {
        exec(localCommand);
        printSuccess(options.alpha ? 'Project built successfully' : 'All tests passed');
    }
    console.log('');

    // Step 2: bump version
    const bumpCommands = {
        alpha: 'npm run bump -- --alpha',
        patch: 'npm run bump',
        minor: 'npm run bump:minor',
        major: 'npm run bump:major',
    };
    const bumpCommand = bumpCommands[options.alpha ? 'alpha' : options.bumpType];
    printStep('Step 2/3: Bumping version...');
    if (options.dryRun) {
        printWarning(`Would run: ${bumpCommand}`);
    } else {
        exec(bumpCommand);
        const newVersion = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')).version;
        if (newVersion !== plannedVersion) {
            throw new Error(`Expected version ${plannedVersion}, got ${newVersion}`);
        }
        printSuccess(`Version bumped: ${currentVersion} → ${newVersion}`);
    }
    console.log('');

    // Step 3: commit, tag, push — the tag push triggers the CI release
    printStep('Step 3/3: Committing, tagging, and pushing...');
    if (options.dryRun) {
        printWarning(`Would commit version files and create tag ${tagName}`);
        printWarning(`Would push ${branch} and ${tagName} to origin (tag push triggers CI release)`);
        console.log('');
        printWarning('This was a DRY RUN - nothing was changed');
        return;
    }

    exec('git add package.json package-lock.json server.json src/version.ts manifest.json');
    // Tag pushes have no workflow inputs. Record an explicit opt-out on this release commit only.
    const skipTrailer = options.alpha && options.skipTests ? ' -m "Skip-Alpha-Tests: true"' : '';
    exec(`git commit -m "Release ${tagName}

Automated release commit with version bump from ${currentVersion} to ${plannedVersion}"${skipTrailer}`);
    printSuccess('Version files committed');

    exec(`git tag ${tagName}`);
    printSuccess(`Tag ${tagName} created`);

    exec(`git push --atomic origin HEAD refs/tags/${tagName}`);
    printSuccess(`Pushed ${branch} and ${tagName} — CI release started`);
    console.log('');

    console.log('╔══════════════════════════════════════════════════════════╗');
    console.log('║              🚀 Release handed off to CI 🚀              ║');
    console.log('╚══════════════════════════════════════════════════════════╝');
    console.log('');
    printSuccess(`Version: ${plannedVersion}`);
    const workflow = options.alpha ? 'release-alpha.yml' : 'release.yml';
    printInfo(`Watch the release run: ${REPO_URL}/actions/workflows/${workflow}`);
    console.log('');
    if (options.alpha) {
        printInfo('CI will publish to npm under the alpha dist-tag.');
        printInfo('Re-run failed jobs in GitHub Actions to retry.');
        return;
    }
    console.log('CI will now: build the MCPB → create the GitHub release with the');
    console.log('.mcpb asset → publish to npm → publish to the MCP Registry.');
    console.log('');
    console.log('Next steps:');
    console.log(`  1. Confirm the run is green: ${REPO_URL}/actions/workflows/release.yml`);
    console.log(`  2. Polish release notes if needed: ${REPO_URL}/releases/tag/${tagName}`);
    console.log('  3. Announce on Discord');
    console.log('');
    console.log(`If a publish step failed, re-run it with:`);
    console.log(`  gh workflow run release.yml --ref main -f tag=${tagName}`);
    console.log('');
}

publishRelease().catch(error => {
    printError('Release failed:');
    console.error(error.message || error);
    process.exit(1);
});
