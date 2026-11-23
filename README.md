# dev.core
General purpose repo to get you started with AI development

## Claude Code setup
`claude/` holds Claude Code skills, agents and hook settings. `install.sh` installs them into `~/.claude`.

| Path | What it is |
|---|---|
| [`claude/skills/nomistakes/`](claude/skills/nomistakes/README.md) | `/nomistakes`: pre-commit review with specialist agents, a capped auto-fix loop, the related tests, and optionally a check of the running app |
| `claude/agents/nomistakes-*.md` | The reviewer, fixer, runner, runtime and lite agents the skill uses |
| `claude/settings/nomistakes-hooks.json` | A hook that warns before Claude commits files nomistakes hasn't reviewed |

### /nomistakes

A review loop for your uncommitted changes. Specialist agents review the diff and fix what they find, within hard limits. You're asked only about what needs your decision. The run ends with the build, the tests related to what changed, and a verdict.

```
/nomistakes            review, fix, ask, test, measure coverage
/nomistakes lite       fast pass for small changes: one reviewer, certain fixes only, related unit tests
/nomistakes report     same review, but nothing is edited and nothing is asked
/nomistakes full       also re-review files already reviewed in an earlier run
/nomistakes run        also run the app and check the screens the change touches
```

The arguments combine: `/nomistakes report run` reviews, tests and runs the app without editing anything.

#### What a run does

1. **Brief.** The session that calls the skill tells the reviewers what changed and why, so a deliberate choice isn't reported as a bug.
2. **Preflight.** It snapshots the working tree without touching your index, works out which files changed since the last review, and runs cheap checks: conflict markers, secrets, build output, large files.
3. **Review.** Two reviewers read the diff:
   - **Bugs:** wrong behaviour, missed cases, broken callers.
   - **Quality:** code in the wrong layer, duplicates of something that already exists, dead code, and lines that could say the same with less.

   A diff of 40 lines or fewer gets one combined reviewer.
4. **Verify.** A skeptic tries to refute every finding that would lead to a fix or a question. Only what survives goes on.
5. **Fix and recheck.** One fixer applies the confirmed fixes, taking a snapshot after each and building afterwards. A reviewer then rechecks the patch. The loop stops after 3 rounds, 12 agents, or 15 fixes in a round.
6. **Questions.** Anything that changes behaviour, or that the reviewers disagree on, is asked rather than fixed. The session answers from the conversation when it can and asks you the rest. Your answers are remembered: "leave as is" isn't asked again until that code changes, and "intentional" becomes a waiver in the repo's config.
7. **Tests and coverage.** It finds the tests related to the changed files and runs them. A fix that breaks a test is reverted. In full mode the tests run with coverage, the report says which changed lines no test runs, and you're asked whether to add tests for the untested logic. A test written for a fix must fail with the fix undone.
8. **Runtime check** (only with `run`). The app is started against a test backend, in an iOS simulator or at a local address for the browser. One agent signs in and uses the screens whose files the change touches, in the variations the repo lists (orientation, window width, language). Every finding comes with a screenshot, which the session looks at before the finding counts. Nothing found here is auto-fixed.
9. **Report.** A verdict (READY, READY WITH NOTES or NOT READY), what was fixed, what's still open, the checks, the cost in agents and tokens, and a one-line undo.

It never stages, commits or pushes.

**Lite mode** (`/nomistakes lite`) is for small changes:
- one reviewer checks bugs, structure and conciseness in one pass and fixes only what's certain;
- there's no verifier, recheck or baseline build;
- only the related unit tests run, and coverage isn't measured;
- changes over 80 lines, changes to sensitive paths, and changes to public APIs, persisted formats or access rules go to the full review instead.

Use it while iterating, and the full mode before a feature's final commit.

#### Per-repo config

Everything specific to a repo lives in that repo's `.claude/nomistakes.md`. The first run drafts it from the repo's own docs and asks you to confirm it. It holds:

- the build command and the test commands, and which tests run when which paths change;
- simulators and commands that must never be used;
- the rules reviewers should respect, and the paths to skip;
- optionally, how to run the app safely for `/nomistakes run`: the start and stop commands, the target, and which screens belong to which paths;
- your waivers.

The template is in [`references/repo-config.md`](claude/skills/nomistakes/references/repo-config.md).

#### Limits

- The review loop needs Claude Code's Workflow tool. Without it, the session runs the same steps with plain agents.
- The runtime check drives an iOS simulator or Claude's built-in browser. Android, desktop and command-line apps aren't supported. The simulator path has been tried on a real app; the browser path has not.
- The runtime check needs a safe way to run the app: a backend that isn't the real one, and a simulator or address that holds nobody's real session. A repo without both should leave the Runtime section out, and the check is then skipped.

More detail, including where state is kept and what a run costs, is in the [skill's own README](claude/skills/nomistakes/README.md).

### Install
```bash
./install.sh
```
- **What it does:**
  - links each skill and agent into `~/.claude` (or `$CLAUDE_CONFIG_DIR`), so edits in this repo are live straight away;
  - merges the hooks into `~/.claude/settings.json`.
- **Safety:**
  - anything already at a target is moved to `<name>.backup-<time>`, never deleted;
  - `settings.json` is backed up before every change;
  - a hook that's already present isn't added twice.
- **Options:** `--copy` copies instead of linking, `--no-hooks` skips the settings, `--uninstall` removes what it added.
- **Afterwards:** start a new Claude Code session so the new skills, agents and hooks load.
