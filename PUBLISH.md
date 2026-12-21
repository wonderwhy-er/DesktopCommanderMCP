# Release Guide for Desktop Commander MCP

[Alpha releases](#alpha-releases) use [release-alpha.yml](.github/workflows/release-alpha.yml)
to publish only to npm. Stable releases use [release.yml](.github/workflows/release.yml)
to reach four places.

1. **npm** — `@wonderwhy-er/desktop-commander`
2. **GitHub release** — with the `desktop-commander-<version>.mcpb` asset attached
3. **Claude directory** — GitHub releases expose the MCPB asset for Anthropic's
   directory pipeline; actual ingestion depends on Anthropic and must be verified
4. **MCP Registry** — `io.github.wonderwhy-er/desktop-commander`

Anyone with write access can push a release tag or use the Actions "Run workflow"
button. CI uses OIDC to publish to npm and the MCP Registry. Neither target needs
a stored publishing token.

---

## Normal release (terminal)

Start on `main` or `production` with a clean working tree.

```bash
npm run release          # patch  (0.2.47 → 0.2.48)
npm run release:minor    # minor  (0.2.47 → 0.3.0)
npm run release:major    # major  (0.2.47 → 1.0.0)
npm run release:dry      # preview the plan, change nothing
```

The script shows the full plan and asks for one confirmation:

```
Release plan:
  1. Build project (local, nothing changed yet)
  2. Bump version 0.2.47 → 0.2.48 and commit
  3. Push main + tag v0.2.48 to origin — this starts the CI release:
     Run npm test on GitHub → build MCPB → publish npm
     → GitHub release with .mcpb asset → publish MCP Registry

Release v0.2.48 now? [y/N]
```

After confirmation, the script builds locally, commits the version bump and
pushes the current branch and the tag together. [Release](https://github.com/wonderwhy-er/DesktopCommanderMCP/actions/workflows/release.yml)
runs `npm test` on the tagged commit before building the MCPB and publishing.
If tests fail, the commit and tag stay on GitHub. Retrying by tag runs the tests again.

`--yes` skips the prompt. `--skip-tests` and partial releases run in CI
on the GitHub copy of the current branch. Push the branch and its updated
workflow first. CI still builds and verifies the MCPB when tests are skipped.

## Normal release (GitHub UI — no local setup at all)

1. Actions → **Release** → **Run workflow** → select `main` or `production`
2. Pick `bump` = patch / minor / major
3. Optionally select **Skip tests** if the candidate has already passed testing
4. Run

By default CI runs the full tests, bumps the version, commits and tags the selected branch,
then publishes everywhere. **Skip tests** bypasses only the full test suite;
dependency installation, MCPB build, version consistency and bundle validation
remain mandatory. Skipped tests are recorded as a warning in the workflow log.

When the current version is an alpha such as `0.3.2-alpha.3`, **patch**
promotes it directly to `0.3.2`, not `0.3.3`. Minor and major still
advance to `0.4.0` and `1.0.0` respectively.

---

## Partial releases (skip some targets)

Sometimes you only want a subset (npm outage, registry problem, npm-only fix).
Both entry points support it:

**Terminal** (dispatches to CI via `gh`, needs `gh auth login` once):

```bash
npm run release -- --skip-registry                    # npm + GitHub release only
npm run release -- --skip-npm --skip-registry         # GitHub release/MCPB only
npm run release -- --skip-github-release --skip-registry   # npm only
```

**GitHub UI**: same Run workflow dialog — check `skip_npm`, `skip_registry`,
and/or `skip_github_release`.

**Completing a partial release later** (e.g. released npm-only, now want the
rest): re-release the existing tag — every publish step detects targets that
already have the version and skips them, so only the missing ones run:

```bash
npm run release -- --tag=v0.2.48        # completes whatever v0.2.48 is missing
```

(or UI: Run workflow with `tag` = `v0.2.48`, nothing else)

One ordering rule: the MCP Registry validates that the npm package exists, so
you cannot publish a **new** version to the registry while skipping npm.
Publish npm first, complete the registry later with `--tag=`.

## Rehearsal — test the pipeline without releasing

```bash
npm run release:rehearsal
```

Force-pushes a `test-v<version>` tag at your current HEAD (any branch). CI runs
the **entire pipeline in safety mode**: MCPB is built for real, `npm publish
--dry-run` (tarball contents in the log, nothing uploaded), the GitHub release
is created as a **draft** with the `.mcpb` attached (invisible without repo
write access), and the registry step validates `server.json` and proves the
OIDC login without publishing.

Use it to validate workflow changes before they reach main — tag-triggered
runs execute the workflow file at the tagged commit, so your branch's copy is
what runs. Repeatable: re-running force-moves the same tag.

Afterwards: check the run summary, optionally download the `.mcpb` from the
draft and install it in Claude Desktop, then clean up:

```bash
gh release delete test-vX.Y.Z --yes
git push origin :refs/tags/test-vX.Y.Z && git tag -d test-vX.Y.Z
```

## Stable release timing

After the npm job, GitHub waits seven minutes before assigning the next runner.
This requires the environment timer in [one-time setup](#one-time-setup-repository-admin).
It applies whenever the `publish` job runs, including retries and rehearsals.
The npm job uses GitHub's default timeout. The ten-minute limit applies only
to the subsequent `publish` job.

After the GitHub release, CI tries to publish to the MCP Registry immediately.
It retries failed publishes every 15 seconds for up to five minutes. If the
registry never confirms publication, the job fails and Slack reports the error.
A successful publish still needs to pass registry verification.

## When a release fails mid-way

Click **"Re-run failed jobs"** on the failed Actions run. Publish steps are
idempotent (already-published targets are skipped), so the re-run finishes only
what's missing. For a stable release that needs a workflow fix, land the fix on
`main` first and use `--tag=vX.Y.Z` or the UI `tag` field to run the updated workflow.

## Alpha releases

Before the first alpha, check the [npm setup](#one-time-setup-repository-admin)
for `release-alpha.yml`. Both entry points start the next patch at `-alpha.0`
or increment the current alpha number.

### GitHub Actions

1. Open [Release Alpha](https://github.com/wonderwhy-er/DesktopCommanderMCP/actions/workflows/release-alpha.yml)
   and click **Run workflow**.
2. Select the branch to update (normally `main`). Leave **Skip tests** unchecked
   unless you have already verified the build.
3. Click **Run workflow**. The runner builds the project, commits the version
   bump on the selected branch and pushes the branch and its
   `alpha-v.X.Y.Z-alpha.N` tag together. The same run tests and publishes that commit.

### Terminal

Start from a clean branch that contains the workflow. The command pushes
the current branch, including any local commits, and its new tag to `origin`.

```bash
npm run release:alpha -- --dry-run  # preview the branch, version and tag
npm run release:alpha               # 0.3.6 → 0.3.7-alpha.0 → 0.3.7-alpha.1
```

After confirmation, the script builds locally, updates the version files,
commits them and pushes the branch and tag together to start Release Alpha.

For an already tested build, `npm run release:alpha -- --skip-tests` adds
`Skip-Alpha-Tests: true` to that release commit. GitHub skips the tests
for that commit and still checks the version files.

### Tests and publication

Both entry points check the tag and version files, then run `npm test` on
GitHub by default. If tests fail, the tag stays on GitHub and publishing stops.
Use **Re-run failed jobs** to retry the same version. **Run workflow** starts
a new release.

The publish job builds from a fresh checkout and runs `npm publish --tag alpha`.
The `latest` tag, stable MCPB manifest, GitHub releases and MCP Registry stay unchanged.
On retry, the job skips an existing npm version only if its commit matches the tag.

Install with `npm install -g @wonderwhy-er/desktop-commander@alpha`.
Once `main` or `production` contains the tested alpha, a patch release promotes
`0.3.7-alpha.N` directly to `0.3.7`.

## Repository-root MCPB manifest (discovery experiment)

The repository includes [`manifest.json`](manifest.json) at its root to make
**the most recently published stable MCPB metadata** discoverable without downloading
an archive. This mirrors the layout used by some other MCPB projects but is an
**experiment**, not a documented Claude directory-update trigger.

- `manifest.template.json` remains the source of truth for MCPB metadata.
- `npm run sync-version` (and `npm run bump`) regenerates the root manifest
  when `package.json` contains a stable `X.Y.Z` version. The release scripts
  include the regenerated file in the release commit.
- While the working tree is on an alpha/beta version, the root manifest deliberately
  stays at the last stable release. Never advertise prerelease metadata to
  an unknown external directory crawler.
- The root copy omits `$schema` because its relative path is valid only for
  the bundle build directory. The actual `.mcpb` is still assembled from the
  template by `scripts/build-mcpb.cjs`.
- Release CI checks that the root manifest and the bundled manifest match
  (ignoring the bundle-only `$schema`) before publishing.

**Important:** The [official MCPB spec](https://github.com/modelcontextprotocol/mcpb/blob/main/MANIFEST.md)
requires `manifest.json` *inside the bundle*, not at the GitHub root.
There is no verified documentation that a root manifest or an npm update causes
Anthropic to refresh a directory listing. Directory publishing and the existing
Anthropic escalation remain separate operational steps.

---

## Release notes

CI creates the GitHub release with GitHub's auto-generated notes (the list of
merged PRs since the previous tag). Edit the release afterwards to curate them —
editing notes after publishing is safe and doesn't affect npm, the registry, or
the Claude directory (the scanner reads the `.mcpb` asset, not the notes).

---

## Release notifications

The [Slack workflow](.github/workflows/notify-release.yml) runs from `main`
after a new alpha reaches npm or a full stable release finishes on npm, GitHub
and the MCP Registry. Partial releases and attempts that published nothing new
skip the success message. This includes a retry that only verifies an earlier
publication after a timeout.

If a release job fails, Slack gets the job name and a link to the run, even
when tests fail before a version is known. A failed attempt can still have
published to some targets. Rehearsals and cancelled runs stay silent. A Slack
delivery failure logs a warning without changing the release result.

Only the notification step receives the webhook. Its job runs without a checkout
or installed project dependencies. The webhook determines the destination
channel. Keep its URL out of source files, workflow inputs and logs.

## One-time setup (repository admin)

| What | Where | Why |
|---|---|---|
| Seven-minute pause | Settings → Environments → `release-after-npm` | Set **Wait timer** to **7 minutes**. Without this setting, GitHub starts the publish job immediately. |
| Slack notifications | Settings → Secrets and variables → Actions → `SLACK_WEBHOOK_URL` | Store the incoming webhook for the release channel as a repository secret. Publishing also works without it. |
| npm trusted publishers | npmjs.com → `@wonderwhy-er/desktop-commander` → Settings → Trusted publishing | Keep `release.yml` for stable releases. Add `release-alpha.yml` as a [second trusted publisher](https://docs.npmjs.com/trusted-publishers/) for GitHub Actions in `wonderwhy-er/DesktopCommanderMCP`. Leave the environment empty and allow `npm publish`. |
| MCP Registry auth | nothing to set up | CI uses `mcp-publisher login github-oidc`; the registry grants `io.github.wonderwhy-er/*` to workflows running in this repo automatically. |
| Claude directory channel | email to our Anthropic contact | one-time registration: repo `wonderwhy-er/DesktopCommanderMCP`, tag pattern `v*`, asset pattern `desktop-commander-*.mcpb`, maintainer contact. After this, every release is ingested automatically. |

## What runs where (reference)

| Step | Normal (terminal) | UI / dispatch |
|---|---|---|
| Tests | in CI, on the pushed tag | in CI, before the bump or on the selected stable tag |
| Version bump + commit + tag | locally by the script | in CI by the workflow |
| MCPB build, npm, GitHub release, registry | CI | CI |

Version consistency is enforced twice: `scripts/sync-version.js` keeps
`package.json`, `server.json`, and `src/version.ts` in lock-step, and CI
refuses to publish if the tag and those files disagree.

## Registry information

- **npm package**: https://www.npmjs.com/package/@wonderwhy-er/desktop-commander
- **MCP Registry**: https://registry.modelcontextprotocol.io/ (`io.github.wonderwhy-er/desktop-commander`)
- **GitHub releases**: https://github.com/wonderwhy-er/DesktopCommanderMCP/releases
- Registry versions are **immutable**: a published version can never be
  overwritten, only superseded by a new version (or hidden with
  `mcp-publisher status --status deleted`).

## Troubleshooting

- **npm publish failed in CI**: check that npm trusts the exact workflow filename
  (`release-alpha.yml` for alpha or `release.yml` for stable) and allows direct
  publishing. Re-run failed jobs after correcting the settings.
- **Registry publish failed with 401/audience error**: the mcp-publisher binary
  or registry API changed; check the workflow's install step, re-run.
- **"Version mismatch" in CI**: the tag doesn't match `package.json`/
  `server.json` — the tag was cut by hand. Delete the tag, use the script.
- **Tag exists but no workflow ran**: a manual release continues in the same
  run after pushing its tag. For a local push, check the workflow on the tagged commit.
  `release-alpha.yml` handles `alpha-v.*`. `release.yml` handles `v*` and `test-v*`.
  For stable releases, use `npm run release -- --tag=vX.Y.Z` to retry via dispatch.
- **Same-version re-release**: npm and the registry both refuse duplicate
  versions — that's what makes re-runs safe. To ship a fix, bump again.
