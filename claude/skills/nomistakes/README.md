# /nomistakes

A Claude Code skill to run before committing. Specialist agents review your uncommitted changes and fix what they find, in a loop with hard limits. You're asked only about things that need your decision. The run ends with the build and the tests related to what changed.

```
/nomistakes            review, fix, ask, test
/nomistakes report     same review, but nothing is edited and nothing is asked
/nomistakes full       also re-review files already reviewed in an earlier run
/nomistakes run        also run the app and check the screens the change touches
```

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
3. **Questions.** Tests start in the background while you answer. Your answers can apply a fix, leave the code as is, or mark it intentional (it's added to the repo's waiver list). Only what your answers changed is re-reviewed, at most 2 times. Answers are remembered.
4. **Tests.** `scripts/related-tests.sh` finds the related tests by naming convention and by references to the changed types. Rows marked `all` in the config always run in full.
5. **Runtime check** (only with `run`, and only in a repo whose config has a "Runtime" section). The config's `start` command gets the app running against a test backend, in an iOS simulator or at a local address for the browser. One agent (Sonnet) signs in and uses the screens whose paths the change touches, with a screenshot for every finding. The config's `stop` command takes it all down. The main session looks at each screenshot before a finding counts. Nothing is auto-fixed.
6. **Report** (`scripts/finish.sh`). It shows:
   - the verdict;
   - what was fixed, what's still open, and the minor findings;
   - the checks;
   - the cost: agents, tokens and seconds;
   - files to re-stage;
   - a one-line undo.

It never stages, commits or pushes.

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
- `last-run.json` (which file versions were reviewed)
- `history.jsonl` (cost per run)
- `last-report.md`

The snapshots are the refs `refs/worktree/nomistakes/before` and `refs/worktree/nomistakes/after`.

## Cost
Measured on a small Swift package with 5 planted issues:
- **Before this version:** 6 agents, 322k tokens, 107 s.
- **This version:** 5 agents, 270k tokens, 97 s, with preflight taking 2 s.

Those runs used default agents. The custom agents in `../../agents/` load only the 1–5 tools they need, so they should cost less per agent in a normal session; that hasn't been measured yet. Each report's Cost line shows real numbers, and `history.jsonl` keeps them.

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
| `scripts/finish.sh` | Final snapshot, review record, history, saved report, undo line |
| `scripts/commit-hook.sh` | The commit reminder hook |
| `tests/workflow.test.mjs` | 27 deterministic tests of the loop with stub agents |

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
