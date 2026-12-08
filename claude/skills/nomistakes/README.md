# /nomistakes

A Claude Code skill to run before committing. Specialist agents review your uncommitted changes and fix what they find, in a loop with hard limits. You're asked only about things that need your decision. The run ends with the build. `/nomistakes commit` runs every test and commits when they all pass.

```
/nomistakes            review, fix, ask, build
/nomistakes lite       fast pass for small changes: one reviewer, certain fixes only, one build
/nomistakes report     same review, but nothing is edited and nothing is asked
/nomistakes full       also re-review files already reviewed in an earlier run
/nomistakes run        also run the app and check the screens the change touches
/nomistakes commit     review what's left, run every test, measure coverage, commit when all pass
```

Tests run only in commit mode: once per batch of work, on the reviewed code, instead of after every review.

## Protocol
The session that invokes `/nomistakes` is the **parent thread**, and the review loop is the **worker**.
1. **Brief:** the parent briefs the worker on what changed and why. The brief goes into every agent's prompt.
2. **Fix:** the worker makes a best-effort fix of everything in scope.
3. **Questions:** the worker's questions go to the parent first. The parent answers from the conversation when it can, and asks you only the rest.
4. **Report:** the worker reports everything back.
5. **Decide:** the parent decides whether the work is complete or needs more changes, which can mean re-running the review.

## How a run works
1. **Preflight** (`scripts/preflight.sh`, one call). It:
   - takes a snapshot of the working tree, including untracked files, without touching your index;
   - works out the scope, and skips files whose current version an earlier run already reviewed;
   - runs the cheap prechecks: conflict markers, secrets, build output, large files;
   - writes a context file holding the diff;
   - builds right away if the build is quick.
2. **Review loop** (`workflow.js`, run by Claude Code's Workflow tool).
   - **Reviewers:** a bugs lens (Opus) and a quality lens (Sonnet), which covers structure, redundancy and conciseness. A diff of 40 lines or fewer gets one combined Opus reviewer instead.
   - **Verifier:** a skeptic verifier (Opus) tries to refute every finding that would lead to a fix or a question. Minor and pre-existing findings are only reported.
   - **Fixer:** one fixer (Sonnet) applies the confirmed fixes, taking a snapshot after each one, then builds.
   - **Recheck:** one reviewer rechecks the patch: Opus after bug fixes, Sonnet after quality-only fixes.
   - **Slow builds:** the baseline build runs in a cheap Haiku agent in parallel with the review.
   - **Limits, enforced in code:**
     - at most 3 rounds; the lowest severity fixed rises from P3 to P2 to none;
     - at most 12 agents;
     - at most 15 fixes and 4 builds per round.
3. **Questions.** Your answers can apply a fix, leave the code as is, or mark it intentional (it's added to the repo's waiver list). Only what your answers changed is re-reviewed, at most 2 times. Answers are remembered.
4. **Build.** Full mode builds in the review loop (the baseline, then after each round of fixes). Lite builds once at the end. No tests run.
5. **Commit** (only with `commit`). It reviews anything no earlier run reviewed, then runs every test row in the config, without filters, with coverage on (not in lite). xcodebuild, `swift test`, Jest and Vitest are supported.
   - **All pass:** `scripts/diff-coverage.sh` reports which changed lines no test ran, and the untested logic is listed (nothing is asked and no tests are added). Then it commits, one commit per feature unless the repo's rules say otherwise, staging explicit paths and splitting shared files by patch. It never pushes.
   - **A test fails:** a nomistakes fix that broke it is reverted (fixes are kept in `fixes.json` until the next commit). Anything else is repaired through the fixer, or asked about when it isn't clear whether the code or the test is wrong. Only the failing rows run again. Nothing is committed; run `/nomistakes commit` again to review the repair and test once more.
6. **Runtime check** (only with `run`, and only in a repo whose config has a "Runtime" section). The config's `start` command gets the app running against a test backend, in an iOS simulator or at a local address for the browser. One agent (Sonnet) signs in and uses the screens whose paths the change touches, with a screenshot for every finding. The config's `stop` command takes it all down. The main session looks at each screenshot before a finding counts. Nothing is auto-fixed.
7. **Report** (`scripts/finish.sh`). It shows:
   - the verdict;
   - what was fixed, what's still open, and the minor findings;
   - the checks;
   - the cost: agents, tokens and seconds;
   - files to re-stage;
   - a one-line undo.

It stages and commits only in commit mode, and never pushes.

## Lite mode
`/nomistakes lite` is for small changes, when speed matters more than the last bit of depth.
- **One reviewer** (Opus, medium effort, `nomistakes-lite`) applies all three checklists in one pass, plus the security checklist on sensitive paths. It gets 40 lines of context around each change and a budget of about 12 tool calls.
- **It fixes only what's certain:** one obvious, local, behaviour-preserving fix. Everything else is reported, with the reason it wasn't fixed. That's the stand-in for the skeptic.
- **No verifier, no recheck, no baseline build.** One build at the end checks the fixes, and a fix that breaks it is reverted. Tests run in commit mode.
- **Escalation to the full review:**
  - changes over the config's `lite diff` limit (80 lines by default), or touching sensitive paths, are sent there by preflight;
  - the reviewer itself stops, before editing anything, when the change alters a public API, a persisted format or access rules.

Use lite while iterating, the full mode once before a feature's final commit, and `/nomistakes commit` once for the batch.

## Per-repo config
The first run in a repo drafts `.claude/nomistakes.md` and asks you to confirm it. The config holds:
- the build command and test commands, and which test rows run when
- simulators and commands that must never be used
- how to run the app safely, and which screens belong to which paths (optional)
- the review rules to respect, and paths to skip
- prechecks, limits, and waivers

See `references/repo-config.md` for the template. Commit this file in that repo.

## Commit reminder hook
`../../settings/nomistakes-hooks.json` adds a PreToolUse hook. Before Claude runs `git commit`, the hook warns if a staged file wasn't reviewed in its current version. It only warns and never blocks. It stays silent in repos without `.claude/nomistakes.md`.

## Where state lives
Run state lives in each repo's `.git/nomistakes/`, which git never tracks:
- the staged workflow and context
- `ledger.json` (your answers)
- `fixes.json` (the fixes made since the last commit, for commit mode)
- `last-run.json` (which file versions were reviewed)
- `history.jsonl` (cost per run)
- `last-report.md`

The snapshots are the refs `refs/worktree/nomistakes/before` and `refs/worktree/nomistakes/after`.

## Cost
Measured on a small Swift package with 5 planted issues:
- **Before this version:** 6 agents, 322k tokens, 107 s.
- **This version:** 5 agents, 270k tokens, 97 s, with preflight taking 2 s.

Those runs used default agents. In real Plate runs with the custom agents, which load only the tools they need, each agent starts at 11–20k tokens instead of about 50k. Each report's Cost line shows real numbers, and `history.jsonl` keeps them.

## Files
| Path | Purpose |
|---|---|
| `SKILL.md` | What the main session does, step by step |
| `workflow.js` | The capped review → verify → fix → recheck loop |
| `lenses/*.md` | Checklists: bugs, structure, concise, runtime, and security (added to the bugs review when the diff touches the config's Sensitive paths) |
| `references/repo-config.md` | Per-repo config template and how it's drafted |
| `scripts/preflight.sh` | Snapshot, scope, context, prechecks, quick baseline build |
| `scripts/snapshot.sh` | Working-tree snapshots, revert or re-apply one change |
| `scripts/run.sh` | Runs a build or test with a time limit; prints `RESULT: ok/fail/infra/timeout` |
| `scripts/precheck.sh` | Cross-repo checks: conflict markers, secrets, build output, large files |
| `scripts/related-tests.sh` | Finds the tests related to the changed files |
| `scripts/diff-coverage.sh` | Which changed lines the tests ran, from an `.xcresult`, a SwiftPM package or an lcov file |
| `scripts/finish.sh` | Final snapshot, review record, history, saved report, undo line |
| `scripts/commit-hook.sh` | The commit reminder hook |
| `tests/workflow.test.mjs` | 37 deterministic tests of the loop, lite mode included, with stub agents |

## Requirements
- Claude Code with the Workflow tool
- git 2.31 or later, and perl (macOS has both)
- jq, for `install.sh` only
- node, for the tests only

## Testing
```bash
node tests/workflow.test.mjs
```

## Known limits
- **The Workflow tool runs scripts only from the working directory, an added directory or the scratchpad.** That's why preflight copies `workflow.js` into `.git/nomistakes/run/`.
- **The commit hook can't resolve shell variables in a command.** For example, `git -C $DIR commit` is skipped silently.
- **New skills, agents and hooks load when a session starts.**
- **The runtime check drives an iOS simulator or the built-in browser, and nothing else yet** (no Android, desktop or command-line apps). It's slow (minutes), in a simulator it can't see logs or crashes that leave no trace on screen, and it checks only the screens the config maps to the changed paths. The simulator path has been tried on a real app; the browser path has not.
