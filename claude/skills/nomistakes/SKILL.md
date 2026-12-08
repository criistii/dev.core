---
name: nomistakes
description: Pre-commit review of your uncommitted changes. The session briefs the reviewers on what changed and why. A bugs lens and a quality lens (one combined reviewer for tiny diffs), a skeptic verifier and a capped auto-fix loop make a best-effort fix. Questions go to the session first and to you only when it can't answer. It runs the build, and the session decides whether the work is complete; tests run only in commit mode. "/nomistakes lite" is a fast single-reviewer pass for small changes; "/nomistakes report" reviews without editing; "/nomistakes full" re-reviews files already reviewed in an earlier run; "/nomistakes run" also runs the app (an iOS simulator or a browser) and checks the screens the change touches; "/nomistakes commit" reviews what no run has reviewed, runs every test and commits when they all pass.
argument-hint: "[lite] [report] [full] [run] [commit]"
disable-model-invocation: true
allowed-tools: Bash(git status:*), Bash(git diff:*), Bash(git rev-parse:*), Bash(git ls-files:*), Bash(git show:*), Bash(git log:*), Bash(git add:*), Bash(git commit:*), Bash(git apply:*), Bash(~/.claude/skills/nomistakes/scripts/preflight.sh:*), Bash(~/.claude/skills/nomistakes/scripts/related-tests.sh:*), Bash(~/.claude/skills/nomistakes/scripts/run.sh:*), Bash(~/.claude/skills/nomistakes/scripts/snapshot.sh:*), Bash(~/.claude/skills/nomistakes/scripts/finish.sh:*), Bash(~/.claude/skills/nomistakes/scripts/diff-coverage.sh:*), Bash(mkdir -p:*), Read, Grep, Glob
---

# nomistakes

A review loop to run before a commit.

**Protocol.** You (the main session) are the **parent thread**: you hold the context of what was changed and why. The Workflow is the **worker**: it makes a best-effort fix of everything in scope.
1. **Brief:** you tell the worker what changed and why (step 0).
2. **Questions:** the worker's questions come to you first. Answer them yourself when the conversation lets you; ask the user only what you can't answer (step 3).
3. **Report:** the worker reports everything it did back to you (step 6).
4. **Decide:** you decide whether the work is complete or needs more changes, which can mean re-running the review (step 7).

You run a few scripts, call the Workflow once (again only after a restart), check the build and print the report. Tests run only in commit mode (step 8), once, on the reviewed code.

**Keep tool calls few:** each step below is one call unless it says otherwise. Give one short status line per step. At the start, tell the user not to edit files until the run ends (Xcode autosave counts).

- `S` = `~/.claude/skills/nomistakes`. Always call the scripts exactly as `~/.claude/skills/nomistakes/scripts/<name>.sh`; that's the form the allowed-tools rules match. Where an absolute path is needed (the Workflow's `skillDir`), use SKILL_DIR from preflight.
- Arguments: `$ARGUMENTS`
  - **report:** review only. Nobody edits code and no questions are asked.
  - **full:** review every changed file, not only those changed since the last run.
  - **run:** after the build, also run the app and check the screens the change touches (step 5a). It combines with the other two.
  - **lite:** for small changes, when speed matters more than the last bit of depth. One reviewer checks bugs, structure and conciseness in one pass and fixes only what's certain. There's no verifier, no recheck and no baseline build: the app is built once at the end (step 5). Large changes and changes to sensitive paths go to the full review automatically. Run the full mode once before a feature's final commit.
  - **commit:** review what no earlier run reviewed, then run every test row. When they all pass, commit; when a test fails, fix it and report, without committing (step 8). It combines with lite (for the review), not with report.

## Limits (never exceed)
- The Workflow enforces its own: 3 rounds, 12 agents, 15 fixes and 4 builds per fix round.
- Restarts after answers (yours or the user's) and re-runs you decide on in step 7: **at most 2 together** per invocation.
- Questions to the user: at most 2 AskUserQuestion calls per cycle. Anything more stays open in the report.
- Test retries: 1, and only when run.sh says `RESULT: infra`.
- Runtime check: 1 agent, at most 6 screens and 60 actions on the app. No retry.

## Never
- Push, stash, reset, or check out files.
- Stage or commit, except in commit mode, as step 8 says.
- Uninstall an app from a simulator.
- Use anything listed under NEVER_USE, or a simulator the config doesn't name.
- Deploy anything.
- Edit code yourself. Code changes go through the Workflow's fixer.
- Run the app any other way than the config's Runtime section says, or stop a server, simulator or browser tab the run didn't start.

## 0. Brief (no tool call)
Write a short brief from what this conversation already knows. 2 to 8 bullets, plain facts:
- what the change is for (the goal)
- what was changed, and why, for the parts that aren't obvious from the diff
- decisions already made, including deliberate deviations a reviewer might mistake for bugs
- things intentionally left out of this change
- anything you're unsure about and want checked

If the conversation has no context about the change (for example, /nomistakes is the first thing in the session), write "No brief: review from the diff alone." Never invent intent. The brief goes into every agent's prompt as `args.brief`.

## 1. Preflight (one call)
Run `S/scripts/preflight.sh` with Bash timeout 600000 (it may run a quick baseline build). Add `--full` if the arguments say full, `--lite` if they say lite, and `--scratch <this session's scratchpad>` if the session has one.

**In lite mode, read the LITE line first.** If it says `escalate (…)`, tell the user in one line ("Too big or too sensitive for lite: …; running the full review"). Then run preflight again without `--lite` and continue as a full run.

It prints `KEY: value` lines ending with `STATUS:`. Act on STATUS:
- `noconfig` → draft `.claude/nomistakes.md` per `S/references/repo-config.md`, show it, get the user's OK, write it, then run preflight again. If the user declines, run preflight with `--no-config`.
- `stop: …` → tell the user why and end.
- `nothing` → "Nothing to review." End.
- `docs-only` → "Only documentation changed since the last review." End.
- `unchanged` → "Nothing changed since the last run (LAST_RUN)." Show LAST_REPORT if it's there. End.
- `ask-size: …` → ask: continue, report only, or cancel.
- `go` → continue.

**In commit mode,** `unchanged` and `docs-only` mean there's nothing left to review: go straight to step 8.
Keep these for later steps: PRECHECK lines (P0/P1 become questions, the rest go in the report), BASELINE and BASELINE_ERROR, SECURITY, PARTIALLY_STAGED, TESTROW, NEVER_USE, LEDGER.

## 2. Review loop (one Workflow call)
Call the Workflow tool with `scriptPath: WORKFLOW` and these `args` (a JSON object, not a string):
```
{ "repoRoot": ROOT, "skillDir": SKILL_DIR, "mode": "review", "reportOnly": <true for report>, "tiny": <true if TINY is yes>,
  "beforeTree": BEFORE, "contextPath": CONTEXT, "lensDir": LENSDIR, "configPath": CONFIG,
  "build": { "script": BUILD_SCRIPT, "timeout": BUILD_LIMIT },
  "baseline": "parallel", "baselineFailed": true, "security": true,
  "ledger": LEDGER, "brief": <the brief from step 0> }
```
- `configPath`: leave it out if CONFIG is none.
- `build`: leave it out if BUILD is none.
- `baseline`: include only if BASELINE is `parallel`.
- `baselineFailed`: include only if BASELINE starts with `fail`.
- **Lite:** `"mode": "lite"`, without `baseline`, `baselineFailed` or `tiny`. If the result's `escalate` isn't empty, the agent stopped before editing anything. Tell the user why in one line, run preflight again without `--lite`, and do a full run.
- `security`: include only if SECURITY starts with `yes`. The bugs reviewer (or the combined one) then also applies `lenses/security.md`; there's no extra agent.
- **If WORKFLOW is INLINE:** Read `S/workflow.js` and pass it as `script`. Replace `lensDir` with `"lenses": {"bugs": …, "structure": …, "concise": …}` holding the text of LENSDIR's three files, plus `"security": …` with `security.md`'s text when SECURITY is yes.

Say it's running (`/workflows` shows progress), then wait for the completion notification; don't poll. From the notification, keep `subagent_tokens` and `duration_ms` for the cost line.

The result contains:
- `stop`, `rounds`, `agents`, `degraded`, `baseline`, `startTree`, `finalTree`
- with full detail: `fixed`, `ask`, `atLimit`, `unverified`, `wouldFix`. Each has `fp`, `severity`, `category`, `path`, `symbol`, `lines`, `title`, `problem`, `fixes`, `askReason`, `note`; fixed items also have `treeBefore`/`treeAfter`/`files`.
- brief only: `minor`, `preexisting`, `stale`

If `stop` says files changed during the run, that the fixer failed, or that there's no valid tree: show `git diff --stat finalTree $(S/scripts/snapshot.sh)` and tell the user before doing anything else.

## 3. Conclusions and questions
1. **Summary first, short:**
   - what was fixed (`title`, `path:line`); in report mode, what would be fixed (`wouldFix`)
   - what needs a decision
   - counts of minor, unverified and pre-existing findings
   - the stop reason
2. **Questions.** Skip them in report mode or after 2 restarts.
   - **Collect:** every `ask` item, `atLimit` items at P0–P2, and precheck P0/P1 lines.
   - **Answer what you can yourself first.** Use the conversation, the brief, the user's earlier instructions, CLAUDE.md and the repo docs. Answer an item yourself only when that context settles it clearly. For example:
     - the user already asked for exactly this behaviour;
     - the doc comment is stale because you changed the behaviour on purpose earlier in this conversation;
     - CLAUDE.md dictates the choice.

     Record each of your answers with a one-line reason; they're listed in the report under "Answered by the parent". Never answer from a guess about what the user would prefer, and never answer anything that changes visible behaviour, a file or DB format, or public API unless the user already decided it in this conversation.
   - **Ask the user only the rest,** with AskUserQuestion, most severe first. One question per P0–P2 item:
     - **Question:** `"<severity> <title> — <path>:<line>. <problem>"`, plus the `note` when the reason is oscillation, regression or uncertain.
     - **Header:** severity plus a short tag, at most 12 characters.
     - **Options:** each of `fixes` (at most 2; a short label, with the sketch as the description), then "Leave as is" ("Keep the code; not asked again until this code changes"), then "Intentional" ("Add to .claude/nomistakes.md waivers so it's never flagged").
   - **Bundle all P3 items** into one question listing their titles. Options: "Apply all", "Leave all", "Pick one by one" (the last asks them individually in the next call, within the cap).
3. **Record each answer** (yours or the user's; note which):
   - **A fix option or free text** → an `apply` entry: `{fp, path, symbol, category, severity, lines, title, mechanism: problem, chosenFix: <option description or the user's text>}`.
   - **Leave** → ledger entry `{fp, path, symbol, title, status: "answered", decision: "leave"}`.
   - **Intentional** → the same with `decision: "intentional"`, plus one line under the config's "Intentional (waivers)": `` `path` · `Symbol` · reason (added <date>) ``.

   Merge the new entries into `<git-dir>/nomistakes/ledger.json` and write it.

## 4. Restart (only what the answers change)
If `apply` isn't empty and fewer than 2 restarts have run:
1. `NOW=$(S/scripts/snapshot.sh)`. If NOW isn't the last `finalTree`, tell the user files changed and use NOW.
2. Call the Workflow again with the same `scriptPath` and `args`, but with `"mode": "decisions"`, `"beforeTree": NOW`, `"apply": [...]`, the updated ledger, and no `baseline`. In lite mode also pass `"lite": true`: the decisions are applied without a recheck, and the build in step 5 checks them. It applies the decisions, rechecks that change, and stops within its limits.
3. Go back to step 3 with the new result. Only new items become questions.

## 5. Build check
- **Full and report mode:** the Workflow already built the code: the baseline (`result.baseline`) before the fixes, the fixer after them. Nothing to run here.
- **Lite:** build once now: `S/scripts/run.sh <BUILD_LIMIT> -- bash BUILD_SCRIPT`. If the first error is in a file the lite reviewer fixed, revert that fix (`S/scripts/snapshot.sh --revert <treeBefore> <treeAfter> <files>`), build again and report the fix as reverted.
- **BUILD is none:** the build isn't verified; say so on the Checks line.
- `RESULT: infra` → retry once.

## 5a. Runtime check (only with `run`)
The app is run for real and one agent uses the screens the change touches. Nothing is edited, so this runs in report mode too.

**Skip it, and say why on the report's Runtime line,** when:
- CONFIG has no "Runtime" section (point the user to `S/references/repo-config.md`);
- the section's `target` is neither `simulator` nor `browser`, or this session has no tool for it;
- the build failed: a broken build can't be run;
- no changed file matches a row of the section's Screens table.

1. **Pick the screens.** Read CONFIG's Runtime section. Take each Screens row whose paths match a changed file, at most 6; name any you leave out in the report.
2. **Wait** for any restart to finish. The app's build uses the same build folder.
3. **Start:** run the section's `start` command from ROOT, exactly as written, with Bash timeout 600000. It prints what the agent needs (such as the sign-in). If it fails, or says something is already running, skip the check with that reason. Never clear the way yourself.
4. **Check (one Agent call):** `subagent_type: nomistakes-runtime`. If that type isn't available, use `general-purpose` and put the text of `~/.claude/agents/nomistakes-runtime.md` at the top of the prompt. The prompt holds:
   - ROOT, CONTEXT, and the checklist `LENSDIR/runtime.md`, to read first
   - the brief from step 0
   - the section's `target` (the simulator's name, or the browser address) and the sign-in, from the section and the start command's output
   - the screens you picked, each with its route, and the section's Variations
   - CONFIG's "Never use" lines
   - the section's `screenshot` and `relaunch` commands, with `<the folder holding LENSDIR>/runtime/` as the screenshot folder (create it first with `mkdir -p`)
   - the titles of the findings the review already made
   - the limit: 60 actions on the app

   Wait for its notification; don't poll.
5. **Stop:** run the section's `stop` command, always, also when the agent failed or was cut short.
6. **Verify, then keep.** Read the screenshot of every P0–P2 finding yourself, or the page text or console line it quotes when there is no screenshot. Keep a finding only when that evidence shows what it claims; list the rest as unverified. Runtime findings are never auto-fixed: they go into the report under "Runtime", and you weigh them in step 7.

## 6. Report (one call)
Compose the report body, then save it and get its closing lines in one call:
```
S/scripts/finish.sh --before BEFORE --verdict "<verdict>" --mode <review|report> --agents <sum of result.agents>
  --tokens <sum of subagent_tokens> --seconds <sum of duration_ms / 1000> [--build-seconds <result.baseline.seconds>]
  [--partial] [--fixed <file>] <<'EOF'
<report body>
EOF
```
- `--tokens` is the **raw** sum of `subagent_tokens` as the notifications give it (e.g. `253418`), never thousands. finish.sh refuses a number under 1000 when agents ran.
- Pass `--partial` when the run was degraded or hit the agent limit, so its files are reviewed again next time.
- When anything was fixed, write the `fixed` items of every Workflow result in this run (each with `path`, `title`, `treeBefore`, `treeAfter` and `files`) as a JSON array to `<LENSDIR's folder>/fixed.json` and pass `--fixed` with that path. finish.sh keeps them in `fixes.json`, next to the ledger, until the next commit, so commit mode can revert a fix that breaks a test.

Print the body followed by finish.sh's lines:
```
nomistakes[ lite] · <repo>@<branch> · <N> files +a −d · <rounds> rounds (stopped: <reason>)
Verdict: READY | READY WITH NOTES | NOT READY (<n> blocking)
Fixed (k)        <severity> <path:line> — <title>     ("Would fix" in report mode)
Answered by the parent   <title> → <answer> — <reason>
Your decisions   applied … / left as is … / added to waivers …
Still open       <severity> <path:line> — <title> — <why open>
Minor …    Unverified …    Pre-existing (outside your diff, untouched) …
Checks           precheck ✓/✗ · build ✓/✗ · tests not run (/nomistakes commit)
Security         checklist applied (<files from SECURITY>)   (only when SECURITY was yes)
Runtime          <screen> ✓ · <screen> <n> finding(s) · …   or   skipped: <why>   (only with run)
                 <severity> <screen> — <title> — <screenshot path>
Cost             <agents> agents · <tokens>k tokens · review loop <s> s · build/tests <s> s
Re-stage, Undo, History   (finish.sh's RESTAGE, UNDO and HISTORY lines)
```

Verdict rules:
- **NOT READY:**
  - any open P0–P2 (asked and unanswered, at the limit, unverified, or only would-fix in report mode)
  - a failing build or test
  - a verified runtime finding at P0–P2
  - a precheck P0
  - the bugs lens, combined reviewer, lite reviewer, recheck, verifier or fixer missing from the run (`degraded`)
- **READY WITH NOTES:** only P3, minor or pre-existing items are left; the quality lens is missing; the build wasn't verified; or a runtime check was asked for and skipped, cut short, or left only P3, minor or unverified findings.
- **READY:** nothing else open, and the build passed. Tests don't count here: they run in commit mode.

Mention that undo also reverts any edits the user made while the run was going.

## 7. Parent decision
Read the report against the brief and the conversation, then decide:
- **Complete:** every goal in the brief is met, nothing P0–P2 is open, and the checks passed. Say so in one line. You're done.
- **Needs more changes:** an item is open that you can resolve, a fix went against the brief, or a test fails because of the change.
  - Say what's missing.
  - If the remaining work is fixes the worker can apply, re-run the review loop on it: step 4 with those items as `apply` (counts as a restart).
  - If it needs your own edits (design work, new files or tests the fixer won't write), make them outside this skill, then run `/nomistakes` again; that run reviews only what changed.
- **Needs the user:** say what decision is theirs.

Stay within the restart limit. When it's reached, report what's left instead of looping.

## 8. Commit (only with `commit`)
Runs after step 7 finds the work complete, or straight after preflight when it says `unchanged` or `docs-only`. If step 7 left anything open, stop: "Not committed: <what's open>".

`NMDIR` below is `git rev-parse --path-format=absolute --git-path nomistakes`.

1. **Rows:** every TESTROW, whatever its paths and selection, without a filter (leave `{filter}` empty). If preflight stopped early, read the rows from CONFIG's Tests table. Package and unit rows first, UI rows last. With no rows at all, say so and don't commit.
2. **Run each row:** `S/scripts/run.sh <limit> -- <command words…>`.
   - The `--` form keeps quoted arguments intact. Use the string form only for `&&` chains.
   - **Coverage** (not with lite, and not when CONFIG's Tests section says `Coverage: off`): add the runner's coverage flag. Delete an old bundle at the same path first, since xcodebuild refuses to overwrite one.
     - `xcodebuild test` → append `-enableCodeCoverage YES -resultBundlePath NMDIR/coverage/<row>.xcresult`
     - `swift test` → append `--enable-code-coverage`; the coverage is then in that package directory
     - `jest` or `vitest` → append `--coverage --coverageReporters=lcov`; the file is `coverage/lcov.info`
     - other runners → no flag
   - Rows longer than 570 s: run with `run_in_background` and wait for the notification.
   - `RESULT: infra` → retry once.
3. **Every row passes → commit.**
   - **Coverage first**, when it was measured: `S/scripts/diff-coverage.sh HEADSHA $(S/scripts/snapshot.sh) [--xcresult <bundle>]… [--swiftpm <package dir>]… [--lcov <file>]…`. Judge each uncovered range from the CODE it shows: logic (a branch, a calculation, a state change, data mapping, an error path, a line a nomistakes fix changed) goes in the report as untested logic, one line per missing case; layout, logging and trivial forwarding don't. Ask nothing and add no tests.
   - **Group the changed files by feature,** from the conversation and the brief. Follow the repo's and the user's rules for commits (CLAUDE.md, memory): grouping, message style, attribution. Without rules: one commit per feature, with a short title.
   - **A file holding two features' changes:** commit each feature with only its own part, staged with `git apply --cached` and a partial patch. Never edit the working tree for it.
   - **Stage explicit paths,** never everything. Leave out files that belong to no feature (scratch files, unrelated work) and name them in the report.
   - Never push.
4. **A row fails → fix, report, and don't commit.** Read the failing test and the first error.
   - **A nomistakes fix broke it:** `NMDIR/fixes.json` lists the fixes made since the last commit, and this run's results list its own. If the failing test exercises a file in a fix's `files`, revert it: `S/scripts/snapshot.sh --revert <treeBefore> <treeAfter> <files>` (fixes sharing a tree pair are undone together).
   - **Otherwise:** decide whether the code or the test is wrong. If the conversation doesn't settle it, ask the user (within the question cap). Then repair it through the Workflow: step 4's call, with one `apply` item per failure: `{fp: "test|<test name>", path: <the file to change>, symbol, category: "logic", severity: "P1", lines, title: "<test> fails", mechanism: <the error>, chosenFix: <what to change>}`. It counts as a restart. If preflight stopped early, first run it again with `--full`, only to prepare the run's files (CONTEXT, LENSDIR, BUILD_SCRIPT); don't review.
   - **Re-run only the failing rows,** or only the failing tests when the row has a filter.
5. **Report:** print this block after the review's report, or alone when there was no review:
   ```
   Tests            <row> <passed>/<total> ✓/✗ · …
   Coverage         <N>/<M> changed lines run by tests · untested logic: <path:lines — missing case> …
   Committed        <hash> <title> — <files>          (one line per commit)
   Left out         <files not committed>
   Not committed    <why>
   Repaired         <path:line> — <what changed> — re-run ✓/✗
   Reverted         <fix title> — broke <test>
   ```
   After a repair or a revert, end with: "Run `/nomistakes commit` again: it reviews the repair, then runs every test once more."

## Without the Workflow tool
Run the same algorithm yourself with the Agent tool, using `subagent_type` `nomistakes-reviewer`, `nomistakes-fixer`, `nomistakes-runner` and `nomistakes-lite`. `S/workflow.js` is the spec: same prompts, schemas, routing and limits.
