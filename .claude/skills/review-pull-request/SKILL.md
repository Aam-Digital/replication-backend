---
name: review-pull-request
description: Review a replication-backend pull request before merge, with the shared Aam Digital review workflow and the backend checklist. Use when someone says "review this PR", "can you do a code review", "check PR 123", "look at my pull request", "is this ready to merge", or wants a self-review of their own PR. Works with a PR URL or number, or with the PR of the current branch.
argument-hint: <pr-url-or-number> (optional, defaults to the PR of the current branch)
---

# Review a pull request

The workflow is shared with `ndb-core` and kept only there. Load it and follow it from its
first section on:

```bash
gh api "repos/Aam-Digital/ndb-core/contents/.claude/skills/review-pull-request/SKILL.md" -H "Accept: application/vnd.github.raw"
```

If it cannot be loaded, tell the user and stop, instead of reviewing from memory.

The checks specific to this repository are in [patterns.md](patterns.md). The workflow says
when to use them, and which shared checks to load as well.
