# Per-repo config: `.claude/nomistakes.md`

Everything repo-specific lives in this file in the repo:
- commands and simulators, and what must never be used
- layering docs to respect
- paths to skip
- prechecks
- intentional patterns (waivers)

The main session reads it, and so does every review agent, verbatim. Commit it on its own, separately from the code changes it reviews.

## First run in a repo: draft it

1. **Read the docs.** Read the agent and contributor docs: CLAUDE.md, AGENTS.md, README, CONTRIBUTING, and any docs/ files they point to. Take commands, simulators and rules **from these docs first**. If the docs say a device or command must never be used, put it under "Never use".
2. **Detect the stack** from the manifests (top two levels):

   | Signal | Build (must also compile test targets) | Tests (with a filter) |
   |---|---|---|
   | `*.xcodeproj` / `*.xcworkspace` | `xcodebuild build-for-testing -project X -scheme S -destination 'generic/platform=iOS Simulator' -quiet`. Get schemes from `xcodebuild -list -json`; macOS apps use `platform=macOS`. | `xcodebuild test -project X -scheme S -destination '<simulator from the docs>' -parallel-testing-enabled NO -only-testing:Target/Suite …` |
   | `Package.swift` | `swift build --build-tests` | `swift test --filter 'SuiteA\|SuiteB'` |
   | `*.sln`, `*.slnx`, `*.csproj` | `dotnet build <sln>`. For MAUI, one target framework, e.g. `-f net9.0-ios`, as the docs say. | `dotnet test <tests.csproj> --filter "FullyQualifiedName~A\|FullyQualifiedName~B"` |
   | `pubspec.yaml` | `flutter analyze` | `flutter test test/a_test.dart …`. `integration_test/` needs a device. |
   | `package.json` | `<pm> run build`, or the `check`/`typecheck` script | Jest: `<pm> exec jest --findRelatedTests <files>`. Vitest: `<pm> exec vitest related --run <files>`. Otherwise `<pm> test`. |
   | `pyproject.toml` / `requirements*.txt` | the configured ruff/mypy, else `python -m compileall -q .` | `pytest <test files>` |

   - **Package manager** (`<pm>`): pnpm if there's `pnpm-lock.yaml`; yarn for `yarn.lock`; bun for `bun.lock*`; otherwise npm.
   - **Scripts:** prefer any repo scripts (`scripts/*.sh`, Makefile targets) over hand-built commands. They know the environment (emulators, env vars, destinations).
3. **Simulators.** Use only one the docs name. If none is named and a test needs one, list `xcrun simctl list devices available` and ask the user which to use. Never pick a simulator for UI tests yourself.
4. **Test routing.** Build one row per test group: the paths that should trigger it, the command, the selection mode and how to build the filter.
   - **Selection.** Use `all` when the docs say "run all before a commit" or when there's no reliable way to map files to tests (often true of UI tests). Otherwise use `related`.
   - **Naming convention.** Note how test names follow source names, and where they break, e.g. a file holding several suites.
5. **Runtime (optional).** Add this section only when the docs give a safe way to run the app: a backend that isn't the real one (an emulator, a local server, mock mode) and a place to run it (a simulator, a local address) that doesn't hold anyone's real session. If either is missing, leave the section out and say so; `/nomistakes run` then skips the check.
   - **Target.** `simulator "<name>"` for an iOS app, with a simulator the docs name for tests; `browser <local address>` for a web app. Anything else (Android, desktop, a command-line tool) isn't supported: leave the section out.
   - **Commands.** Prefer one repo script with `start` and `stop`. `start` must leave the app on screen and print how to sign in; `stop` must take down everything `start` brought up, and nothing else. `start` must refuse to run rather than reuse a backend that's already up.
   - **Screens.** One row per screen or flow: the paths that should trigger it and the route to reach it, in the words the app shows.
   - **Variations.** Only what the docs say the app supports: orientations, languages, appearance.
6. **Skip paths.** Lockfiles, generated code, project files (`*.pbxproj`), asset catalog JSON and vendored code.
7. **Sensitive paths.** Where access rules, data access or authentication live: database or security rules, the data layer, sign-in and session code. Leave the section out if the repo has none.
8. **Show the draft and ask once.** Show the draft to the user and ask with AskUserQuestion: "Use it", or "I'll edit it first" (wait for them). Then write the file. If they decline, run without a config, and expect noisier reviews.

## Template

```markdown
# nomistakes config
<!-- Read by /nomistakes and its review agents. Keep it short; commit it separately. -->

## Build
- command: `…`          <!-- compiles app + test targets; "none" if there is nothing to build -->
- also, when these paths change: `PackageA/**` → `cd PackageA && swift build --build-tests`
- time limit: 570 s     <!-- per run; longer builds should be warmed by the first build -->

## Tests
| name | paths | command | selection | filter |
|---|---|---|---|---|
| Unit | `App/**`, `Core/**` | `xcodebuild test … {filter}` | related | `-only-testing:AppTests/{Suite}` per suite, space-separated |
| UI | `App/**` | `scripts/test-ui.sh` | all | — |

- Naming: `Foo.swift` → suite `FooTests` (struct name inside the file; one file may hold several suites).
- Needs: e.g. a local database or emulator (the script starts it), Node.
- Coverage: on   <!-- "/nomistakes commit" adds the runner's coverage flag (xcodebuild, swift test, jest, vitest) and reports untested changed lines; "off" skips it -->

## Never use
- e.g. simulator "My iPad" for UI tests: it holds the owner's real session.

## Runtime
<!-- Optional. Used by "/nomistakes run". Leave it out when the app can't be run safely. -->
- target: simulator "Test Device"     <!-- or: browser http://localhost:3000 -->
- start: `scripts/run-for-check.sh start`     <!-- test backend, test account, build, launch; prints the sign-in -->
- stop: `scripts/run-for-check.sh stop`       <!-- takes down only what start brought up -->
- relaunch: `scripts/run-for-check.sh launch`   <!-- optional -->
- screenshot: `xcrun simctl io "Test Device" screenshot <file.png>`   <!-- simulator only; in a browser the agent takes its own -->
- Backend: what start runs against, and that it is never the real one.
- Sign-in: where the account comes from, and what to do if the app opens already signed in.
- Data: what the test account starts with.

| screen | paths | route |
|---|---|---|
| Settings | `App/Features/Settings/**` | Account menu → "Settings" |

- Variations: e.g. portrait and landscape, or window widths 375 and 1280; each supported language when on-screen text changed.

## Review rules
- e.g. CLAUDE.md "Layering" (lines 62–70): only `DataPackage` imports the database SDK.
- e.g. docs/DATABASE.md is the spec for every schema change.

## Skip paths
- `**/project.pbxproj`, `**/Package.resolved`, `**/package-lock.json`, `**/Assets.xcassets/**/Contents.json`

## Sensitive paths
<!-- Optional. When a changed file matches, the bugs reviewer also applies the security checklist (no extra agent). -->
- `firebase/**`, `DataPackage/**`, `App/Auth/**`   <!-- access rules, data access, authentication -->

## Prechecks
- `command` (prints `SEVERITY|path:line|message` per issue)

## Limits
- max diff before asking: 1500 changed lines or 30 files
- tiny diff: 40 changed lines   <!-- at or below this, one combined reviewer replaces the two lenses -->
- lite diff: 80 changed lines   <!-- "/nomistakes lite" sends bigger changes to the full review -->

## Intentional (waivers)
<!-- Added when you answer "intentional". Reviewers never report these. -->
- `path` · `Symbol` · what looks wrong and why it's deliberate (added YYYY-MM-DD)
```

## How it's used

`scripts/preflight.sh` reads this file, so keep these line shapes:
- `- command: \`…\``
- `- also, when these paths change: \`glob\` → \`command\``
- `- time limit: N`
- backticked globs under Skip paths and Sensitive paths
- `- \`command\`` under Prechecks
- the Limits lines
- the Tests table rows

Everything else is read by the review agents as plain text.

- **Build:**
  - The `command` (plus any "also" rows whose paths changed) is written to `.git/nomistakes/run/build.sh`.
  - The baseline build runs inside preflight when it's quick, and otherwise in parallel with the review.
  - The fixer runs the same script after each fix round.
- **Tests:** after the loop, each row whose `paths` match a changed file runs. `related` rows get a filter built from `scripts/related-tests.sh`; `all` rows run unfiltered.
- **Runtime:** only with `/nomistakes run`, after the tests. The main session reads this section itself: it runs `start`, hands the matching Screens rows to one agent that uses the app on the `target`, then runs `stop`. Findings are reported with a screenshot and never auto-fixed.
- **Sensitive paths:** when a file under review matches, preflight prints `SECURITY: yes` and the bugs reviewer also applies `lenses/security.md`. List only paths where access or personal data is really at stake; matching everything just makes every run heavier.
- **Waivers:** an "intentional" answer appends one line under "Intentional (waivers)".
