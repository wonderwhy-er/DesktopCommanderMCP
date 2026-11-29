import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runIfMain } from './helpers/run-if-main.js';

// npm audit's affected ranges. Upgrades outside these ranges and removal of a
// dependency should both pass. npm query also checks nested production copies.
const affected = {
  '@hono/node-server': '>=2.0.0 <2.1.6', // GHSA-jpvv-r467-5p4w
  'body-parser': '>=2.0.0 <2.4.0',       // GHSA-27r3-jxmh-p828
  'fast-uri': '>=3.0.0 <3.1.9',          // GHSA-w74x-v6f9-j3xg
  'hono': '<4.13.16',                    // GHSA-4m76-xfj5-7975
  'ip-address': '<=10.7.3',               // GHSA-rxp7-6hxx-x8q5
  'qs': '>=6.7.0 <=6.16.0',              // GHSA-6pq8-jhm2-2vcw
};

export default function run() {
  const selector = Object.entries(affected)
    .map(([name, range]) => `.prod[name='${name}']:semver(${range})`)
    .join(',');
  const result = execSync(`npm query --package-lock-only --offline ":is(${selector})"`, {
    cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8',
  });
  const vulnerable = JSON.parse(result).map(({ location, version }) => `${location}@${version}`);
  assert.deepEqual(vulnerable, [], 'The production lockfile contains a version with a known advisory');
}

runIfMain(import.meta.url, run);
