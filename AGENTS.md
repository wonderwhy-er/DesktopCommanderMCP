# Development and review

Use the [code review skill](workflows/code-review/SKILL.md) for development, local changes and pull requests.

- **Before editing**, read the applicable criteria. Identify affected components, behavior and users. Search only their regression tests, comments, constraints and past fixes. Identify what failed and why. Plan checks for each guarantee to preserve.
- **During implementation**, verify each changed path against those criteria. Repeat the search and update the plan for new components, callers, platforms or data formats.
- **Before handoff**, review the full change. Verify fixes and existing guarantees. Report regression checks run, results, skipped checks, reasons and remaining gaps.

Keep the review local unless the user asks you to publish it.
