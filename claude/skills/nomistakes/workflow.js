export const meta = {
  name: 'nomistakes',
  description: 'Pre-commit review loop: specialist lenses, skeptic verifier, capped auto-fix, recheck of the fixes',
  whenToUse: 'Started by the /nomistakes skill with prepared args. Not for direct use.',
  phases: [
    { title: 'Review', detail: 'bugs and quality lenses (one combined reviewer for tiny diffs; one reviewer-fixer in lite mode)' },
    { title: 'Build', detail: 'baseline build, in parallel with the review' },
    { title: 'Verify', detail: 'a skeptic tries to refute each actionable finding' },
    { title: 'Fix', detail: 'one fixer applies confirmed findings, then builds' },
    { title: 'Recheck', detail: 'one reviewer checks the patch the fixer made' },
  ],
}

// ---------------------------------------------------------------------------------------
// Termination: every loop in this script is bounded by these constants, not by the model.
// Round 1: the lenses review the whole change, fix P0–P3.
// Round 2: one reviewer rechecks the fixer's patch, fix P0–P2.
// Round 3: recheck only; fixes that caused regressions are reverted, nothing new is fixed.
// ---------------------------------------------------------------------------------------
const MAX_ROUNDS = 3
const FIX_FLOOR = ['P3', 'P2', null] // least severe level auto-fixed in each round
const MAX_AGENTS = 12
const MAX_FIXES = 15 // per fix round
const MAX_FINDINGS = 10 // per reviewer
const MAX_KNOWN_IN_PROMPT = 80

const SEV = ['P0', 'P1', 'P2', 'P3', 'minor']
const CATS = [
  'crash', 'logic', 'data-compat', 'concurrency', 'leak', 'error-handling', 'contract',
  'incomplete-variant', 'security', 'test-gap', 'wrong-layer', 'duplicate', 'dead-code',
  'misplaced', 'api-surface', 'redundant', 'idiom', 'simplify', 'rule-violation', 'other',
]
const VERIFY_ASK = [
  '', 'multiple-fixes', 'behaviour', 'file-format', 'public-api', 'outside-change-set',
  'deletes', 'docs-conflict', 'project-files', 'translation', 'needs-new-file', 'other',
]
// Lens -> checklist files. "quality" merges structure + concise; "combined" is the single
// reviewer used for tiny diffs.
const LENS_FILES = { bugs: ['bugs'], quality: ['structure', 'concise'], combined: ['bugs', 'structure', 'concise'], lite: ['bugs', 'structure', 'concise'], recheck: ['bugs'] }
const LENS_ROLE = {
  bugs: 'the bugs lens: defects the change introduces or exposes',
  quality: 'the quality lens: wrong layer, duplication, dead code, and code that could be more concise',
  combined: 'the only reviewer of this small change: bugs, structure and conciseness',
}
const MODEL = { bugs: 'opus', quality: 'sonnet', combined: 'opus', verifier: 'opus', fixer: 'sonnet', runner: 'haiku', lite: 'opus' }
const EFFORT = { bugs: 'high', quality: 'medium', combined: 'high', verifier: 'high', fixer: 'medium', runner: 'low', lite: 'medium' }
// Lite mode: one agent reviews with all checklists and applies only certain fixes, in one
// pass. No verifier, no recheck; the main session's build and related tests check the fixes.
const LITE_TOOL_BUDGET = 12
const HASH_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/

// ---------------------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------------------
const FINDING = {
  type: 'object',
  properties: {
    severity: { type: 'string', enum: SEV },
    category: { type: 'string', enum: CATS },
    path: { type: 'string', description: 'repo-relative path' },
    symbol: { type: 'string', description: 'canonical symbol, see the prompt' },
    lines: { type: 'array', items: { type: 'integer' }, minItems: 2, maxItems: 2, description: '[first, last] line in the current file' },
    title: { type: 'string', maxLength: 140 },
    mechanism: { type: 'string', maxLength: 700, description: 'what goes wrong and when, at most 2 sentences' },
    evidence: { type: 'string', maxLength: 700, description: 'quoted code or the search you ran' },
    fix: { type: 'string', maxLength: 600, description: 'the concrete change you propose' },
    origin: { type: 'string', enum: ['introduced', 'pre-existing', 'fix-regression'] },
    causedByFix: { type: 'string', description: 'fp of the fix that caused it, or ""' },
  },
  required: ['severity', 'category', 'path', 'symbol', 'lines', 'title', 'mechanism', 'evidence', 'fix', 'origin', 'causedByFix'],
}
const FINDINGS = {
  type: 'object',
  properties: {
    findings: { type: 'array', items: FINDING, maxItems: MAX_FINDINGS },
    skipped: { type: 'array', items: { type: 'string' }, description: 'call sites or files you did not get to' },
  },
  required: ['findings', 'skipped'],
}
const VERDICTS = {
  type: 'object',
  properties: {
    verdicts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          fp: { type: 'string' },
          verdict: { type: 'string', enum: ['confirmed', 'refuted', 'uncertain'] },
          severity: { type: 'string', enum: SEV },
          autoFix: { type: 'boolean' },
          askReason: { type: 'string', enum: VERIFY_ASK },
          fixes: { type: 'array', items: { type: 'string', maxLength: 600 }, maxItems: 2 },
          duplicateOf: { type: 'string' },
          revertsFix: { type: 'string' },
          reason: { type: 'string', maxLength: 500 },
        },
        required: ['fp', 'verdict', 'severity', 'autoFix', 'askReason', 'fixes', 'duplicateOf', 'revertsFix', 'reason'],
      },
    },
  },
  required: ['verdicts'],
}
const FIX_RESULT = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['ok', 'partial', 'concurrent-edit', 'blocked-permission', 'blocked-infra', 'failed'] },
    treeBefore: { type: 'string' },
    treeAfter: { type: 'string' },
    applied: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          fp: { type: 'string' },
          outcome: { type: 'string', enum: ['fixed', 'stale', 'blocked', 'conflict', 'reverted-build', 'reverted-regression'] },
          treeBefore: { type: 'string' },
          treeAfter: { type: 'string' },
          files: { type: 'array', items: { type: 'string' } },
          note: { type: 'string', maxLength: 500 },
        },
        required: ['fp', 'outcome', 'treeBefore', 'treeAfter', 'files', 'note'],
      },
    },
    build: {
      type: 'object',
      properties: {
        result: { type: 'string', enum: ['ok', 'fail', 'infra', 'timeout', 'not-run'] },
        runs: { type: 'integer' },
        firstError: { type: 'string', maxLength: 500 },
      },
      required: ['result', 'runs', 'firstError'],
    },
  },
  required: ['status', 'treeBefore', 'treeAfter', 'applied', 'build'],
}
const LITE_FINDING = {
  type: 'object',
  properties: Object.assign({}, FINDING.properties, {
    outcome: { type: 'string', enum: ['fixed', 'reported'] },
    notFixedBecause: { type: 'string', enum: ['', 'uncertain', ...VERIFY_ASK.filter(Boolean)], description: 'for a reported P0–P3 finding: why you did not fix it' },
    fixes: { type: 'array', items: { type: 'string', maxLength: 600 }, maxItems: 2 },
    treeBefore: { type: 'string' },
    treeAfter: { type: 'string' },
    files: { type: 'array', items: { type: 'string' } },
  }),
  required: FINDING.required.concat(['outcome', 'notFixedBecause', 'fixes', 'treeBefore', 'treeAfter', 'files']),
}
const LITE_RESULT = {
  type: 'object',
  properties: {
    escalate: { type: 'string', description: 'why this change needs the full review, or "" (then nothing was edited)' },
    findings: { type: 'array', items: LITE_FINDING, maxItems: MAX_FINDINGS },
    treeAfter: { type: 'string' },
    skipped: { type: 'array', items: { type: 'string' } },
  },
  required: ['escalate', 'findings', 'treeAfter', 'skipped'],
}
const RUN_RESULT = {
  type: 'object',
  properties: {
    result: { type: 'string', enum: ['ok', 'fail', 'infra', 'timeout'] },
    firstError: { type: 'string', maxLength: 500 },
    seconds: { type: 'integer' },
  },
  required: ['result', 'firstError', 'seconds'],
}

// ---------------------------------------------------------------------------------------
// State and helpers
// ---------------------------------------------------------------------------------------
const A = args || {}
const R = {
  stop: '', rounds: 0, degraded: [], capped: false, baseline: null,
  fixed: [], ask: [], atLimit: [], unverified: [], minor: [], preexisting: [], wouldFix: [], stale: [],
  rejected: 0, duplicates: 0, builds: [], notes: [],
}
const seen = new Map() // fp -> finding (every finding ever seen this run, plus the ledger)
for (const e of A.ledger || []) if (e && e.fp) seen.set(e.fp, Object.assign({}, e, { status: e.status || 'answered' }))
const blocked = new Set() // path|symbol keys where auto-fixing was stopped (oscillation, failed fix)
let agentsUsed = 0
let tree = A.beforeTree
let delta = null // { from, to, applied: [finding] } — the last fix round's change
let carry = [] // fixes deferred because they overlapped another fix
let knownTrimLogged = false
let baselineP = null
let baselineBad = !!A.baselineFailed

const norm = s => String(s || '').trim().replace(/^\.\//, '').replace(/\s+/g, ' ').toLowerCase()
const fpOf = f => `${norm(f.path)}|${norm(f.symbol)}|${f.category}`
const symKey = f => `${norm(f.path)}|${norm(f.symbol)}`
const rank = s => { const i = SEV.indexOf(s); return i < 0 ? SEV.length : i }
const errText = e => String((e && e.message) || e).slice(0, 120)
// Findings that are only ever reported: no need to spend the verifier on them.
const reportOnly = f => f.severity === 'minor' || f.origin === 'pre-existing' ||
  ((f.category === 'test-gap' || f.origin === 'fix-regression') && rank(f.severity) > rank('P2'))

function remember(f, status) { f.status = status; seen.set(f.fp, f); return f }
function bucket(f, name) { remember(f, name); R[name].push(f); return 'drop' }
function ask(f, reason, note, block) {
  f.askReason = reason
  f.note = note || f.note || ''
  if (block) blocked.add(symKey(f))
  remember(f, 'ask')
  R.ask.push(f)
  return 'drop'
}

async function spawn(role, prompt, opts) {
  if (agentsUsed >= MAX_AGENTS) {
    R.capped = true
    log(`Agent limit (${MAX_AGENTS}) reached; skipped: ${role}`)
    return null
  }
  agentsUsed++
  try {
    return await agent(prompt, opts)
  } catch (e) {
    if (!opts.agentType) { log(`${role} failed: ${errText(e)}`); return null }
    log(`${opts.agentType} unavailable (${errText(e)}); running ${role} as a default agent`)
    const o = Object.assign({}, opts)
    delete o.agentType
    try { return await agent(prompt, o) } catch (e2) { log(`${role} failed: ${errText(e2)}`); return null }
  }
}

function dedupe(found) {
  const byFp = new Map()
  for (const f of found) {
    f.lines = Array.isArray(f.lines) && f.lines.length === 2 ? f.lines : [0, 0]
    f.fp = fpOf(f)
    const prev = byFp.get(f.fp)
    if (!prev) { byFp.set(f.fp, f); continue }
    const keep = rank(f.severity) < rank(prev.severity) ? f : prev
    keep.lens = [...new Set(`${prev.lens}+${f.lens}`.split('+'))].join('+')
    byFp.set(f.fp, keep)
  }
  const out = []
  for (const f of byFp.values()) {
    if (seen.has(f.fp)) {
      // Same path, symbol and category as something already known: the verifier decides
      // whether it is the same problem. If not, it continues under a new id.
      f.possibleDuplicateOf = f.fp
      let i = 2
      while (seen.has(`${f.fp}#${i}`)) i++
      f.fp = `${f.fp}#${i}`
    }
    out.push(f)
  }
  // Most severe first: a finding can only be a duplicate of one routed before it.
  out.sort((a, b) => rank(a.severity) - rank(b.severity))
  // Lenses often report one problem under different categories; flag the pairs.
  for (const f of out) {
    const same = out.filter(g => g !== f && symKey(g) === symKey(f)).map(g => g.fp)
    if (same.length) f.sameSymbolAs = same
  }
  return out
}

// Two fixes collide only on the same symbol or truly intersecting lines; adjacent
// functions are fine, since the fixer applies tasks one after another.
function overlaps(a, b) {
  if (norm(a.path) !== norm(b.path)) return false
  if (symKey(a) === symKey(b)) return true
  const [a1, a2] = a.lines || [0, 0]
  const [b1, b2] = b.lines || [0, 0]
  if (!a1 || !b1) return false
  return a1 <= b2 && b1 <= a2
}

function fixTask(f) {
  return {
    kind: 'fix', fp: f.fp, path: f.path, symbol: f.symbol, lines: f.lines, title: f.title,
    problem: f.mechanism || '', fix: f.chosenFix || (f.fixes && f.fixes[0]) || f.fix || '',
  }
}

// ---------------------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------------------
const repo = A.repoRoot
const S = A.skillDir
const build = A.build || {}
const buildArgs = build.script ? `-- bash "${build.script}"` : build.command ? `'${build.command}'` : ''
const buildLimit = Math.min(Number(build.timeout) || 570, 570)

const COMMON = [
  `Repository root: ${repo}. Run shell commands from there (cd "${repo}" && ...) and give Read, Edit and Grep absolute paths. Batch independent reads: issue all the Read/Grep calls you need in one turn.`,
  `Project rules: the repo's CLAUDE.md / AGENTS.md (read ${repo}/CLAUDE.md if it isn't already in your context) and the docs they point to. The repo config adds review rules, skip paths, things that must never be used, and intentional patterns (waivers) that must never be reported or "fixed".`,
  A.configText ? `<repo-config file=".claude/nomistakes.md">\n${A.configText}\n</repo-config>`
    : A.configPath ? `Repo config: ${A.configPath}`
      : '(This repo has no nomistakes config.)',
  // The parent thread's brief: what was changed and why. It tells you the intent; it doesn't prove the code is right.
  A.brief ? `<parent-brief>\n${A.brief}\n</parent-brief>\nUse the brief to judge intent and scope: don't flag deliberate decisions it states as bugs. Do still flag code that doesn't do what the brief says.` : '',
].filter(Boolean).join('\n')

const SEVERITY_TEXT = 'Severity: P0 = blocks build/commit/release · P1 = crash, data loss, security · P2 = wrong behaviour · P3 = quality (structure, redundancy, conciseness) · minor = taste only (naming, comments, formatting); minor is reported, never fixed.'
const SYMBOL_TEXT = 'symbol: canonical form. Swift/Kotlin/C#/TS: Type.member (Swift methods with labels, e.g. Cart.add(_:quantity:)); Objective-C: -[Class selector:] or +[Class selector:]; free functions: name; the whole file: <file>.'
const FORMAT_TEXT = 'Keep text short: a title under 12 words; mechanism, evidence and fix at most 2 sentences each.'
const READ_ONLY = 'You are read-only: never edit, create, delete, stage or commit anything; run only commands that read (git diff/show/log/grep/ls-files, grep, find, cat, sed -n, head, tail, wc). No builds.'

// The security checklist joins the bug-hunting reviewer when the diff touches the
// config's Sensitive paths (args.security). It's a checklist, not another agent.
function lensFiles(lens) {
  const names = LENS_FILES[lens]
  return A.security && (lens === 'bugs' || lens === 'combined' || lens === 'lite') ? names.concat('security') : names
}

function checklist(lens) {
  const names = lensFiles(lens)
  if (A.lenses) return names.map(n => `<checklist name="${n}">\n${A.lenses[n] || ''}\n</checklist>`).join('\n')
  return `Checklist file(s): ${names.map(n => `${A.lensDir}/${n}.md`).join(', ')}`
}

function scopeText(lens) {
  const read = A.lenses ? '' : ` together with ${lensFiles(lens).length > 1 ? 'your checklist files' : 'your checklist file'}`
  if (A.contextPath) {
    return `Start by reading ${A.contextPath}${read} in ONE turn (parallel Read calls). The context file lists the files to review and holds their frozen diff with 20 lines of context. Read more code only where you need it. Files listed there as "context only" were reviewed earlier: report on them only if the change under review breaks them.`
  }
  return `The change set is frozen in a snapshot. See it with:\n  cd "${repo}" && ${A.diffCmd}\nFiles: ${(A.files || []).join(', ')}${read ? `\nRead${read.replace(' together with', '')} first.` : ''}`
}

function knownText() {
  const items = [...seen.values()]
  if (!items.length) return '(none)'
  const shown = items.slice(-MAX_KNOWN_IN_PROMPT)
  if (shown.length < items.length && !knownTrimLogged) {
    knownTrimLogged = true
    log(`Prompts list only the last ${MAX_KNOWN_IN_PROMPT} of ${items.length} known findings`)
  }
  return shown.map(k => `- ${k.fp} [${k.status}] ${k.title || ''}`).join('\n')
}

function lensPrompt(lens) {
  return `You are ${LENS_ROLE[lens]} in /nomistakes, a pre-commit review. ${READ_ONLY}

${COMMON}

${checklist(lens)}

${scopeText(lens)}
Skip files that match the config's skip paths.

Already known; do not report these again, even reworded:
${knownText()}

Allowed categories: ${CATS.join(', ')}.
${SEVERITY_TEXT}
origin: "introduced" if the problem is in the change or caused by it; "pre-existing" for problems in code the change didn't touch (at most 3, never worth fixing now). causedByFix: "".
${SYMBOL_TEXT}
${FORMAT_TEXT}
Return at most ${MAX_FINDINGS} findings, most severe first. Each needs evidence you actually looked at. An empty list is the right answer for a clean change.`
}

function recheckPrompt() {
  const patches = delta.applied.map(f =>
    `- ${f.fp}: ${f.title}\n  problem: ${f.mechanism || ''}\n  patch: git diff ${f.treeBefore} ${f.treeAfter} -- ${(f.files || []).join(' ')}`).join('\n')
  return `You are the recheck of /nomistakes, a pre-commit review. An automated fixer just changed the code to address the findings below. Review ONLY that change. ${READ_ONLY}

${COMMON}

${checklist('recheck')}
Use the structure and concise rules only to judge whether a patch made the code worse.

The fixer's whole change:  cd "${repo}" && git diff ${delta.from} ${delta.to}
Each applied fix with the finding it addresses:
${patches}

For each patch: does it fix exactly that finding, and nothing else, without changing any other behaviour or breaking a project rule? Report each problem as a finding with origin "fix-regression" and causedByFix = that fix's id (the part before the colon above). Report any other new P0–P2 problem the change introduced the same way, with causedByFix = the most likely fix. Don't report style, taste or new improvement ideas.

Already known; do not report again:
${knownText()}

Allowed categories: ${CATS.join(', ')}.
${SEVERITY_TEXT}
${SYMBOL_TEXT}
${FORMAT_TEXT}
Return at most ${MAX_FINDINGS} findings. An empty list means every patch is good.`
}

function verifyPrompt(items) {
  const applied = R.fixed.map(f => `- ${f.fp}: ${f.title}`).join('\n') || '(none)'
  const list = items.map(f => ({
    fp: f.fp, lens: f.lens, severity: f.severity, category: f.category, path: f.path, symbol: f.symbol,
    lines: f.lines, title: f.title, mechanism: f.mechanism, evidence: f.evidence, fix: f.fix,
    origin: f.origin, causedByFix: f.causedByFix || '', possibleDuplicateOf: f.possibleDuplicateOf || '',
    sameSymbolAs: f.sameSymbolAs || [],
  }))
  return `You are the skeptic verifier of /nomistakes, a pre-commit review. Reviewers produced the findings below. For EACH one, try to refute it by reading the actual code. ${READ_ONLY}

${COMMON}
${A.contextPath ? `The change under review (frozen diff with context): ${A.contextPath}\n` : ''}
For each finding decide:
- verdict: "confirmed" only if the code clearly shows the problem; "refuted" if it doesn't hold, is out of scope, contradicts the repo rules or waivers, or you can't confirm it from the code; "uncertain" only if it may be real but depends on runtime facts or a product decision you can't see.
- severity: the corrected severity (${SEV.join(', ')}). ${SEVERITY_TEXT}
- autoFix: true only if ALL hold: there is one clearly right fix; it's mechanical and local; behaviour stays the same apart from removing the defect; it stays inside the changed files and regions (or code this change broke); it touches no project/build files, xib/storyboard/XAML, translations, persisted formats or public API; it adds or rewrites no tests; it deletes no file and needs no new file; it agrees with the repo docs.
- askReason: for a confirmed finding at P3 or above with autoFix false, why the user must decide (${VERIFY_ASK.filter(Boolean).join(', ')}); otherwise "".
- fixes: up to 2 concrete fix sketches, the recommended one first, each one or two sentences naming the exact change.
- duplicateOf: the id of a known finding, or of an EARLIER finding in this list, that is the same problem (possibly reworded or filed under another category), else "". possibleDuplicateOf names a known finding with the same path, symbol and category; sameSymbolAs names findings in this list about the same symbol. Check both, and never mark two findings as duplicates of each other.
- revertsFix: the id of an applied fix that this finding's fix would undo, else "".
- reason: one sentence.
Read all the code you need in as few turns as possible (parallel Read/Grep calls).

Findings (fp is the id to return):
${JSON.stringify(list, null, 1)}

Known findings:
${knownText()}

Applied fixes so far:
${applied}

Return exactly one verdict per finding, using its fp.`
}

function fixPrompt(tasks, label) {
  return `You are the fixer of /nomistakes (${label}). The user started /nomistakes: that is their explicit instruction to apply exactly these tasks, which satisfies project rules like "don't change code unless told to" for these tasks only. Every other project rule still applies.

${COMMON}

Scripts (read the header comment of each before first use):
  ${S}/scripts/snapshot.sh: tree snapshots, and reverting or re-applying one change
  ${S}/scripts/run.sh: runs the build with a time limit; read its RESULT line
Build: ${buildArgs ? `${S}/scripts/run.sh -C "${repo}" ${buildLimit} ${buildArgs}   (Bash tool timeout 600000)` : '(none: don\'t build; report build.result "not-run")'}

Hard rules:
- Change only what each task needs: no other improvements, reformatting or renames; no new files (mark such a task "blocked"); no new tests; no dependency changes.
- Never stage, commit, stash, reset, checkout or restore with git; never delete files.
- Never edit files that match the config's skip paths, project/build files (*.pbxproj, *.xcodeproj, *.csproj, Package.swift, package.json, pubspec.yaml, ...), xib/storyboard/XAML layouts, or translation files: mark such a task "blocked".
- Match the surrounding code's style.

Procedure:
1. Run: ${S}/scripts/snapshot.sh -C "${repo}" --check ${tree}
   If it prints CHANGED and any listed path is a file you're about to edit, stop with status "concurrent-edit". Unrelated paths (e.g. build output) can be ignored; mention them in a note. treeBefore = ${tree}.
2. Do the tasks in order. A task's treeBefore is the previous task's treeAfter (the first task's is ${tree}).
   - kind "fix": if the code no longer has the problem, outcome "stale". Otherwise make the minimal edit (outcome "fixed").
   - kind "revert": run ${S}/scripts/snapshot.sh -C "${repo}" --revert <treeBefore> <treeAfter> <files...> with the values in the task; outcome "reverted-regression", or "conflict" if it fails.
   Right after EACH task (not once at the end), run ${S}/scripts/snapshot.sh -C "${repo}" (no other arguments) and use its output as that task's treeAfter. List the files the task changed. These per-task hashes are how one fix gets undone later without touching the others, so never batch them.
3. If anything changed and there is a build, build once.
   - RESULT fail: if the first error is in a file you edited, repair it (at most 2 repairs, each followed by a build). If it still fails, undo the task(s) that caused it with snapshot.sh --revert <task treeBefore> <task treeAfter> <files> (latest first), mark them "reverted-build", and build again. If the build still fails, undo every task of this round the same way and stop with status "failed". Never run more than 4 builds.
   - RESULT infra or timeout: retry once. If it is still not ok, keep the edits and report that result with status "blocked-infra".
4. Run ${S}/scripts/snapshot.sh -C "${repo}" one last time: that is treeAfter.

Status: "ok" if every task ended "fixed" or "reverted-regression" and the build is ok or not-run; "partial" if some tasks didn't apply but the build is ok or not-run; "concurrent-edit", "blocked-infra", "failed" as above; "blocked-permission" if a tool call was denied.
build.firstError: the first compiler or test error (one line), or "".

Tasks (JSON):
${JSON.stringify(tasks, null, 1)}`
}

function runnerPrompt() {
  return `Run this exact command once and report its result. Do nothing else: no edits, no other commands, no retries.
  ${S}/scripts/run.sh -C "${repo}" ${buildLimit} ${buildArgs}
Use the Bash tool with timeout 600000. The output ends with "RESULT: <result> (exit N, Ss)". Return that result, the first line under "--- first errors ---" (or "" if there is none), and S as seconds.`
}

function litePrompt() {
  const edits = A.reportOnly
    ? 'This is a report-only run: edit nothing. Where you would fix something, report it with outcome "reported" and notFixedBecause "".'
    : `Fix a finding yourself only when ALL hold: the code clearly shows the defect; there is one obvious, local fix; behaviour stays the same apart from removing the defect; it stays inside the changed files; it touches no project/build files, layouts, translations, persisted formats, access rules or public API; it adds no file and no test. Everything else: outcome "reported", with notFixedBecause (${['uncertain', ...VERIFY_ASK.filter(Boolean)].join(', ')}) and up to 2 fix sketches.
Right after EACH fix run ${S}/scripts/snapshot.sh -C "${repo}" and use its output as that fix's treeAfter; its treeBefore is the previous fix's treeAfter (the first one's is ${tree}). Don't build or run tests: the session does that next.`
  return `You are the single reviewer of /nomistakes lite, a fast pre-commit review of a small change: bugs, structure and conciseness in one pass, and you apply the fixes that are certain. The session that started you wrote the code; you are the fresh eyes.

${COMMON}

${checklist('lite')}

${scopeText('lite')}
Skip files that match the config's skip paths.

Step 1, escalate: if the change alters a public API used outside the changed files, a persisted format or schema, or access rules; or spreads across many files; or has a P0–P1 problem whose fix isn't obvious: stop right there, edit nothing, and return escalate with one sentence why. Otherwise escalate is "".
Step 2, review: after the first read, use at most about ${LITE_TOOL_BUDGET} more tool calls. Read callers only when a signature, return value or contract changed. Prefer a few certain findings to many weak ones; an empty list is fine.
Step 3, fix: ${edits}
Never stage, commit, stash, reset, checkout or restore with git; never delete files; never write new tests.

Already known; do not report again:
${knownText()}

Allowed categories: ${CATS.join(', ')}.
${SEVERITY_TEXT}
origin: "introduced" or "pre-existing" (at most 3, never fixed). causedByFix: "". For a reported finding, treeBefore/treeAfter are "" and files is [].
${SYMBOL_TEXT}
${FORMAT_TEXT}
Return at most ${MAX_FINDINGS} findings, and treeAfter = the last snapshot (or ${tree} if you edited nothing).`
}

// Lite: map the single agent's findings onto the usual result buckets.
function routeLite(out) {
  let prev = tree
  let chainOk = true
  for (const f of out.findings || []) {
    f.lens = 'lite'
    f.lines = Array.isArray(f.lines) && f.lines.length === 2 ? f.lines : [0, 0]
    f.fp = fpOf(f)
    f.fixes = (f.fixes && f.fixes.length ? f.fixes : [f.fix]).filter(Boolean).slice(0, 2)
    if (f.outcome === 'fixed' && !A.reportOnly) {
      if (f.treeBefore !== prev || !HASH_RE.test(f.treeAfter || '') || f.treeBefore === f.treeAfter) chainOk = false
      prev = f.treeAfter
      remember(f, 'fixed')
      R.fixed.push(f)
      continue
    }
    if (f.origin === 'pre-existing') { bucket(f, 'preexisting'); continue }
    if (f.severity === 'minor') { bucket(f, 'minor'); continue }
    if (f.category === 'test-gap') {
      if (rank(f.severity) <= rank('P2')) ask(f, 'tests', '', false)
      else { f.note = 'test coverage note: tests are never added automatically'; bucket(f, 'minor') }
      continue
    }
    if (A.reportOnly && !f.notFixedBecause) { bucket(f, 'wouldFix'); continue }
    if (f.notFixedBecause === 'uncertain' || !f.notFixedBecause) {
      rank(f.severity) <= rank('P1') ? ask(f, 'uncertain', 'not verified (lite)', false) : bucket(f, 'unverified')
      continue
    }
    ask(f, f.notFixedBecause, '', false)
  }
  const finalOk = typeof out.treeAfter === 'string' && HASH_RE.test(out.treeAfter)
  if (!chainOk) {
    log("The lite reviewer didn't snapshot each fix; undoing one of them undoes all of them")
    for (const f of R.fixed) Object.assign(f, { treeBefore: A.beforeTree, treeAfter: finalOk ? out.treeAfter : f.treeAfter, coarse: true })
  }
  if (finalOk) tree = out.treeAfter
}

// ---------------------------------------------------------------------------------------
// Routing: where each verified finding goes
// ---------------------------------------------------------------------------------------
function route(f, x, floor) {
  if (SEV.includes(x.severity)) f.severity = x.severity
  f.fixes = ((x.fixes && x.fixes.length) ? x.fixes : [f.fix]).filter(Boolean).slice(0, 2)
  f.verdict = x.verdict
  f.why = x.reason || ''
  if (x.verdict === 'refuted') { R.rejected++; remember(f, 'rejected'); return 'drop' }
  const dup = x.duplicateOf ? seen.get(x.duplicateOf) : null
  if (dup) {
    if (dup.status === 'fixed') return ask(f, 'oscillation', `came back after "${dup.title}" was fixed`, true)
    R.duplicates++
    return 'drop'
  }
  if (x.revertsFix && seen.has(x.revertsFix)) {
    return ask(f, 'oscillation', `fixing it would undo the fix for "${seen.get(x.revertsFix).title}"`, true)
  }
  if (f.origin === 'fix-regression') {
    if (rank(f.severity) > rank('P2')) return bucket(f, 'minor')
    const cause = seen.get(f.causedByFix)
    if (cause && cause.status === 'fixed' && cause.treeBefore && cause.treeAfter) { f.cause = cause; remember(f, 'regression'); return 'revert' }
    return ask(f, 'regression', 'caused by an automatic fix that could not be identified', false)
  }
  if (f.origin === 'pre-existing') return bucket(f, 'preexisting')
  if (f.severity === 'minor') return bucket(f, 'minor')
  if (f.category === 'test-gap') {
    // Tests are never added or rewritten automatically; the repo's rules make that call.
    if (rank(f.severity) <= rank('P2') && x.verdict === 'confirmed') return ask(f, 'tests', f.why, false)
    f.note = f.note || 'test coverage note: tests are never added automatically'
    return bucket(f, 'minor')
  }
  if (x.verdict !== 'confirmed') {
    return rank(f.severity) <= rank('P1') ? ask(f, 'uncertain', f.why, false) : bucket(f, 'unverified')
  }
  if (!x.autoFix) return ask(f, x.askReason || 'other', f.why, false)
  if (blocked.has(symKey(f))) return ask(f, 'oscillation', 'auto-fixing this code was stopped earlier in this run', false)
  if (A.reportOnly) return bucket(f, 'wouldFix')
  if (floor === null || rank(f.severity) > rank(floor)) return bucket(f, 'atLimit')
  remember(f, 'pending') // visible to later duplicates in the same batch
  return 'fix'
}

function planTasks(toFix, toRevert, round) {
  const tasks = []
  for (const f of toRevert) {
    const c = f.cause
    remember(f, 'regression')
    if (tasks.some(t => t.fp === c.fp || (t.together || []).includes(c.fp))) continue
    let files = [...(c.files || [])]
    const together = []
    if (c.coarse) {
      // Snapshots were taken per round, not per fix: undoing this fix undoes every fix of
      // that round in the same files (and, transitively, in theirs).
      let grew = true
      while (grew) {
        grew = false
        for (const g of R.fixed) {
          if (g === c || together.includes(g) || !g.coarse || g.treeAfter !== c.treeAfter) continue
          if ((g.files || []).some(p => files.includes(p))) {
            together.push(g)
            files = [...new Set(files.concat(g.files || []))]
            grew = true
          }
        }
      }
    }
    tasks.push({
      kind: 'revert', fp: c.fp, together: together.map(g => g.fp), because: `${f.title} (${f.path})`,
      treeBefore: c.treeBefore, treeAfter: c.treeAfter, files,
    })
  }
  // A deferred fix was already approved at this round's floor; it goes through in the
  // next fix round whatever that round's floor is.
  const nextFixRound = round + 1 < MAX_ROUNDS && FIX_FLOOR[round + 1] !== null
  const candidates = carry.concat(toFix).sort((a, b) => rank(a.severity) - rank(b.severity))
  carry = []
  const kept = []
  for (const f of candidates) {
    if (kept.length >= MAX_FIXES) {
      log(`Fix limit (${MAX_FIXES}) reached: "${f.title}" is not fixed in this run`)
      bucket(f, 'atLimit')
      continue
    }
    if (kept.some(k => overlaps(k, f))) {
      if (nextFixRound) {
        log(`"${f.title}" overlaps another fix; deferred to the next round`)
        carry.push(f)
      } else {
        bucket(f, 'atLimit')
      }
      continue
    }
    kept.push(f)
  }
  for (const f of kept) { remember(f, 'pending'); tasks.push(fixTask(f)) }
  return tasks
}

async function runFixer(tasks, label) {
  const fx = await spawn('fixer', fixPrompt(tasks, label), {
    agentType: 'nomistakes-fixer', schema: FIX_RESULT, model: MODEL.fixer, effort: EFFORT.fixer,
    phase: 'Fix', label: `fix · ${label}`,
  })
  if (!fx) {
    if (!R.capped) R.degraded.push(`fixer (${label})`)
    for (const t of tasks) if (t.kind === 'fix') ask(seen.get(t.fp), 'fix-failed', R.capped ? 'agent limit reached before fixing' : 'the fixer failed; check the working tree', false)
    R.stop = R.capped ? 'agent limit' : 'fixer failed (check the working tree)'
    return false
  }
  if (fx.build) R.builds.push(Object.assign({ label }, fx.build))
  const out = new Map((fx.applied || []).map(a => [a.fp, a]))
  const roundFrom = tree
  const treeOk = typeof fx.treeAfter === 'string' && HASH_RE.test(fx.treeAfter)

  // Per-task trees let a single fix be undone later. Trust them only if they chain.
  let prev = roundFrom
  let chainOk = true
  for (const t of tasks) {
    const a = out.get(t.fp)
    if (!a) continue
    const changed = a.outcome === 'fixed' || a.outcome === 'reverted-regression'
    if (a.treeBefore !== prev || !HASH_RE.test(a.treeAfter || '') || (changed && a.treeBefore === a.treeAfter)) chainOk = false
    prev = a.treeAfter
  }
  if (!chainOk) log(`The fixer didn't snapshot each task (${label}); undoing one of these fixes undoes all of them in the same files`)

  const appliedNow = []
  for (const t of tasks) {
    const a = out.get(t.fp)
    if (t.kind === 'revert') {
      const undone = a && a.outcome === 'reverted-regression'
      for (const fp of [t.fp].concat(t.together || [])) {
        R.fixed = R.fixed.filter(f => f.fp !== fp)
        const why = fp === t.fp ? `it caused: ${t.because}` : `it was undone together with "${seen.get(t.fp).title}", which caused: ${t.because}`
        ask(seen.get(fp), 'regression', undone
          ? `the automatic fix was reverted because ${why}`
          : `${why}; reverting it failed (${a ? a.note : 'no result'}). Undo by hand: snapshot.sh --revert ${t.treeBefore} ${t.treeAfter} ${t.files.join(' ')}`, true)
      }
      continue
    }
    const f = seen.get(t.fp)
    if (!a) { ask(f, 'fix-failed', 'the fixer did not report this task', false); continue }
    if (a.outcome === 'fixed') {
      Object.assign(f, chainOk
        ? { treeBefore: a.treeBefore, treeAfter: a.treeAfter, coarse: false }
        : { treeBefore: roundFrom, treeAfter: treeOk ? fx.treeAfter : roundFrom, coarse: true },
      { files: a.files || [], note: a.note || '' })
      remember(f, 'fixed')
      R.fixed.push(f)
      appliedNow.push(f)
    } else if (a.outcome === 'stale') {
      f.note = a.note || ''
      bucket(f, 'stale')
    } else {
      ask(f, 'fix-failed', `${a.outcome}: ${a.note || ''}`, a.outcome === 'reverted-build')
    }
  }
  if (fx.status === 'concurrent-edit') { R.stop = 'files changed during the run'; return false }
  if (treeOk && fx.treeAfter !== tree) {
    delta = { from: tree, to: fx.treeAfter, applied: appliedNow }
    tree = fx.treeAfter
  } else {
    delta = null
  }
  if (fx.status === 'blocked-permission') { R.stop = 'the fixer was denied a tool (permissions)'; return false }
  if (fx.status === 'blocked-infra') { R.stop = 'the build could not run (infrastructure); fixes are applied but not compiled'; return false }
  if (fx.status === 'failed') { R.stop = 'the fixer failed and undid its changes'; return false }
  if (fx.build && fx.build.result === 'fail') { R.stop = 'the build fails after the fixes'; return false }
  if (!treeOk) { R.stop = 'the fixer returned no valid tree hash (check the working tree)'; return false }
  if (!delta) { R.stop = 'no net change'; return false }
  if (!appliedNow.length) { R.stop = 'reverted fixes that caused regressions'; return false }
  return true
}

async function awaitBaseline() {
  if (!baselineP) return
  const b = await baselineP
  baselineP = null
  R.baseline = b || { result: 'unknown', firstError: 'the baseline build agent failed', seconds: 0 }
  if (b && b.result === 'fail') baselineBad = true
}

function finish() {
  for (const f of carry) bucket(f, 'atLimit')
  carry = []
  const uniq = list => [...new Map(list.map(f => [f.fp, f])).values()]
  const brief = f => ({ fp: f.fp, severity: f.severity, category: f.category, lens: f.lens || '', path: f.path, lines: f.lines || [0, 0], title: f.title, note: f.note || '' })
  const full = f => Object.assign(brief(f), {
    symbol: f.symbol, origin: f.origin || '', problem: f.mechanism || '', evidence: f.evidence || '',
    fixes: f.fixes || (f.fix ? [f.fix] : []), askReason: f.askReason || '', why: f.why || '',
  })
  const withTrees = f => Object.assign(brief(f), { treeBefore: f.treeBefore || '', treeAfter: f.treeAfter || '', files: f.files || [] })
  return {
    stop: R.stop, rounds: R.rounds, agents: agentsUsed, degraded: R.degraded, capped: R.capped, escalate: R.escalate || '',
    baseline: R.baseline, startTree: A.beforeTree, finalTree: tree,
    fixed: uniq(R.fixed).map(withTrees), ask: uniq(R.ask).map(full), atLimit: uniq(R.atLimit).map(full),
    unverified: uniq(R.unverified).map(full), wouldFix: uniq(R.wouldFix).map(full),
    minor: uniq(R.minor).map(brief), preexisting: uniq(R.preexisting).map(brief), stale: uniq(R.stale).map(brief),
    rejected: R.rejected, duplicates: R.duplicates, builds: R.builds, notes: R.notes,
  }
}

// ---------------------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------------------
const missing = ['repoRoot', 'skillDir', 'beforeTree'].filter(k => !A[k])
if (!A.contextPath && !A.diffCmd) missing.push('contextPath or diffCmd')
if (!A.lenses && !A.lensDir) missing.push('lensDir or lenses')
if (missing.length) return { stop: `bad args: missing ${missing.join(', ')}`, rounds: 0, agents: 0 }

log(`${A.mode === 'decisions' ? 'Applying your decisions' : A.mode === 'lite' ? 'Lite: one reviewer that fixes what is certain' : A.tiny ? 'Small change: one combined reviewer' : 'Review: bugs + quality lenses'}${A.security ? ' · security checklist' : ''}${A.reportOnly ? ' · report only' : ''}`)

if (A.mode === 'lite') {
  R.rounds = 1
  const out = await spawn('lite', litePrompt(), {
    agentType: 'nomistakes-lite', schema: LITE_RESULT, model: MODEL.lite, effort: EFFORT.lite, phase: 'Review', label: 'lite review',
  })
  if (!out) { R.degraded.push('lite (round 1)'); R.stop = 'the lite reviewer failed'; return finish() }
  if (out.skipped && out.skipped.length) R.notes.push(`lite did not check: ${out.skipped.join('; ')}`)
  if (out.escalate) { R.escalate = out.escalate; R.stop = `needs the full review: ${out.escalate}`; return finish() }
  routeLite(out)
  log(`Lite: ${R.fixed.length} fixed, ${R.ask.length} to decide, ${R.minor.length} minor`)
  R.stop = A.reportOnly ? 'report only' : R.fixed.length ? 'lite: fixed what was certain' : 'lite: nothing certain to fix'
  return finish()
}

let round = 0
if (A.mode === 'decisions') {
  const items = (A.apply || []).filter(d => d && d.fp)
  if (!items.length) { R.stop = 'no decisions to apply'; return finish() }
  const tasks = items.map(d => fixTask(remember(Object.assign({ origin: 'introduced', lens: 'you' }, d), 'pending')))
  if (!(await runFixer(tasks, 'your decisions'))) return finish()
  if (A.lite) { R.stop = 'lite: decisions applied (no recheck; the tests check them)'; return finish() }
  round = 1
} else if (A.baseline === 'parallel' && buildArgs) {
  // Started now, awaited only before the first fix: the build overlaps the review.
  baselineP = spawn('baseline build', runnerPrompt(), {
    agentType: 'nomistakes-runner', schema: RUN_RESULT, model: MODEL.runner, effort: EFFORT.runner,
    phase: 'Build', label: 'baseline build',
  })
}

for (; round < MAX_ROUNDS; round++) {
  R.rounds = round + 1
  const floor = A.reportOnly ? null : FIX_FLOOR[round]
  const atLimitBefore = R.atLimit.length
  let outs
  let lenses
  if (round === 0) {
    lenses = A.tiny ? ['combined'] : ['bugs', 'quality']
    outs = await parallel(lenses.map(l => () => spawn(l, lensPrompt(l), {
      agentType: 'nomistakes-reviewer', schema: FINDINGS, model: MODEL[l], effort: EFFORT[l], phase: 'Review', label: l,
    })))
  } else {
    // Opus rechecks bug fixes; Sonnet is enough when every fix in the patch was P3.
    const heavy = delta.applied.some(f => rank(f.severity) <= rank('P2'))
    lenses = ['recheck']
    outs = [await spawn('recheck', recheckPrompt(), {
      agentType: 'nomistakes-reviewer', schema: FINDINGS, model: heavy ? 'opus' : 'sonnet', effort: heavy ? 'high' : 'medium',
      phase: 'Recheck', label: `recheck · round ${round + 1}`,
    })]
  }
  lenses.forEach((l, i) => { if (!outs[i] && !R.capped) R.degraded.push(`${l} (round ${round + 1})`) })
  if (R.capped) { R.stop = 'agent limit'; break }
  if (!outs.some(Boolean)) { R.stop = 'reviewers failed'; break }

  const found = []
  outs.forEach((o, i) => {
    if (!o) return
    for (const f of o.findings || []) found.push(Object.assign({ lens: lenses[i] }, f))
    if (o.skipped && o.skipped.length) R.notes.push(`${lenses[i]} did not check: ${o.skipped.join('; ')}`)
  })
  const fresh = dedupe(found)
  // Report-only findings skip the verifier.
  const actionable = []
  for (const f of fresh) {
    if (!reportOnly(f)) { actionable.push(f); continue }
    f.fixes = [f.fix].filter(Boolean)
    f.note = f.note || (f.category === 'test-gap' ? 'test coverage note: tests are never added automatically' : '')
    bucket(f, f.origin === 'pre-existing' ? 'preexisting' : 'minor')
  }
  log(`Round ${round + 1}: ${found.length} finding(s), ${fresh.length} new, ${actionable.length} to verify`)
  if (!actionable.length && !carry.length) {
    R.stop = fresh.length ? 'nothing to fix (only minor or pre-existing findings)' : round === 0 ? 'clean' : 'recheck clean'
    break
  }

  const toFix = []
  const toRevert = []
  if (actionable.length) {
    const v = await spawn('verifier', verifyPrompt(actionable), {
      agentType: 'nomistakes-reviewer', schema: VERDICTS, model: MODEL.verifier, effort: EFFORT.verifier,
      phase: 'Verify', label: `verify · round ${round + 1}`,
    })
    if (!v && !R.capped) R.degraded.push(`verifier (round ${round + 1})`)
    const verdicts = new Map(((v && v.verdicts) || []).map(x => [x.fp, x]))
    for (const f of actionable) {
      const x = verdicts.get(f.fp) || {
        verdict: 'uncertain', severity: f.severity, autoFix: false, askReason: '', fixes: [],
        duplicateOf: '', revertsFix: '', reason: v ? 'the verifier returned no verdict for it' : 'not verified (verifier failed)',
      }
      const r = route(f, x, floor)
      if (r === 'fix') toFix.push(f)
      else if (r === 'revert') toRevert.push(f)
    }
    log(`Verified: ${toFix.length} to fix, ${toRevert.length} regression(s), ${R.rejected} rejected so far`)
    if (R.capped) { R.stop = 'agent limit'; break }
    if (!v) { R.stop = 'verifier failed'; break }
  }
  if (A.reportOnly) { R.stop = 'report only'; break }
  if (round === 0) {
    await awaitBaseline()
    if (baselineBad) {
      for (const f of toFix) bucket(f, 'wouldFix')
      R.stop = "your code doesn't build (baseline), so nothing was fixed"
      break
    }
  }

  const tasks = planTasks(toFix, toRevert, round)
  if (!tasks.length) {
    R.stop = floor === null && R.atLimit.length > atLimitBefore ? 'round limit'
      : round === 0 ? 'nothing auto-fixable' : 'nothing more to fix'
    break
  }
  if (!(await runFixer(tasks, `round ${round + 1}`))) break
}
if (!R.stop) R.stop = 'round limit'
await awaitBaseline()
return finish()
