// Deterministic tests for workflow.js with stub agents. Run: node tests/workflow.test.mjs
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'

const WF = new URL('../workflow.js', import.meta.url)
const src = readFileSync(WF, 'utf8').replace(/^export const meta/m, 'const meta')
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor

const baseArgs = (over = {}) => Object.assign({
  repoRoot: '/repo', skillDir: '/skill', beforeTree: 'a'.repeat(40),
  contextPath: '/repo/.git/nomistakes/run/context.md', lensDir: '/repo/.git/nomistakes/run/lenses',
  configPath: '/repo/.claude/nomistakes.md', build: { script: '/repo/.git/nomistakes/run/build.sh', timeout: 300 },
  ledger: [], reportOnly: false, mode: 'review',
}, over)

let n = 0
const finding = (o = {}) => Object.assign({
  severity: 'P2', category: 'logic', path: 'Sources/A.swift', symbol: `Thing.f${++n}()`, lines: [n * 10, n * 10 + 2],
  title: `problem ${n}`, mechanism: 'm', evidence: 'e', fix: 'do x', origin: 'introduced', causedByFix: '',
}, o)

const between = (s, a, b) => s.slice(s.indexOf(a) + a.length, b ? s.indexOf(b, s.indexOf(a) + a.length) : undefined)
const verifierItems = p => JSON.parse(between(p, 'Findings (fp is the id to return):\n', '\n\nKnown findings:'))
const fixerTasks = p => JSON.parse(p.slice(p.indexOf('Tasks (JSON):\n') + 'Tasks (JSON):\n'.length))

function okFixer() {
  let t = 0
  return (prompt) => {
    const tasks = fixerTasks(prompt)
    const before = between(prompt, '--check ', '\n').trim()
    let cur = before
    const applied = tasks.map(task => {
      const next = (++t).toString(16).padStart(40, 'b')
      const r = { fp: task.fp, outcome: task.kind === 'revert' ? 'reverted-regression' : 'fixed', treeBefore: cur, treeAfter: next, files: [task.path || 'Sources/A.swift'], note: '' }
      cur = next
      return r
    })
    return { status: 'ok', treeBefore: before, treeAfter: cur, applied, build: { result: 'ok', runs: 1, firstError: '' } }
  }
}
const confirmAll = (over = {}) => prompt => ({
  verdicts: verifierItems(prompt).map(f => Object.assign({ fp: f.fp, verdict: 'confirmed', severity: f.severity, autoFix: true, askReason: '', fixes: ['do x'], duplicateOf: '', revertsFix: '', reason: 'ok' }, typeof over === 'function' ? over(f) : over)),
})
const none = () => ({ findings: [], skipped: [] })

async function run(name, args, handlers) {
  const calls = []
  const logs = []
  const env = {
    args,
    log: m => logs.push(m),
    phase: () => {},
    parallel: async thunks => Promise.all(thunks.map(t => t().catch(() => null))),
    pipeline: undefined,
    budget: { total: null, spent: () => 0, remaining: () => Infinity },
    agent: async (prompt, opts) => {
      calls.push({ phase: opts.phase, label: opts.label, model: opts.model, prompt })
      const h = handlers[opts.phase]
      if (!h) throw new Error(`no handler for ${opts.phase}`)
      return h(prompt, opts, calls)
    },
  }
  const fn = new AsyncFunction(...Object.keys(env), src)
  const result = await fn(...Object.values(env))
  return { name, result, calls, logs }
}

const results = []
async function test(name, args, handlers, check) {
  const r = await run(name, args, handlers)
  try {
    check(r.result, r)
    results.push(`PASS ${name}  (stop: ${r.result.stop}; agents ${r.result.agents}; rounds ${r.result.rounds})`)
  } catch (e) {
    results.push(`FAIL ${name}: ${e.message}\n  calls: ${r.calls.map(c => `${c.phase}:${c.label}`).join(' | ')}\n  logs: ${r.logs.join(' | ')}\n  result: ${JSON.stringify(r.result).slice(0, 600)}`)
  }
}
const phases = x => x.calls.map(c => c.phase)

// 1. Worst case: every reviewer always finds something new, every fix "works", and the
//    baseline build runs as an extra agent.
await test('never converges -> round limit within agent cap', baseArgs({ baseline: 'parallel' }), {
  Review: () => ({ findings: [finding()], skipped: [] }),
  Build: () => ({ result: 'ok', firstError: '', seconds: 40 }),
  Recheck: () => ({ findings: [finding()], skipped: [] }),
  Verify: confirmAll(),
  Fix: okFixer(),
}, (r, x) => {
  assert.equal(r.rounds, 3)
  assert.ok(r.agents <= 12, `agents ${r.agents}`)
  assert.equal(r.stop, 'round limit')
  assert.equal(r.atLimit.length, 1, 'last-round finding is reported, not fixed')
  assert.equal(phases(x).filter(p => p === 'Fix').length, 2, 'only two fix rounds')
})

// 2. Clean change: two lenses, nothing else.
await test('clean change -> 2 agents', baseArgs(), { Review: none }, (r, x) => {
  assert.equal(r.stop, 'clean')
  assert.equal(r.agents, 2)
  assert.deepEqual(x.calls.map(c => c.label).sort(), ['bugs', 'quality'])
  assert.ok(x.calls.find(c => c.label === 'bugs').prompt.includes('/lenses/bugs.md'))
  assert.ok(x.calls.find(c => c.label === 'quality').prompt.includes('/lenses/structure.md, /repo/.git/nomistakes/run/lenses/concise.md'))
})

// 3. Tiny diff: one combined Opus reviewer.
await test('tiny diff -> one combined reviewer', baseArgs({ tiny: true }), { Review: none }, (r, x) => {
  assert.equal(r.agents, 1)
  assert.equal(x.calls[0].label, 'combined')
  assert.equal(x.calls[0].model, 'opus')
  assert.ok(x.calls[0].prompt.includes('bugs.md') && x.calls[0].prompt.includes('concise.md'))
})

// 4. Report only: nothing is fixed.
await test('report only -> no fixer', baseArgs({ reportOnly: true }), {
  Review: (p, o) => ({ findings: o.label === 'bugs' ? [finding({ severity: 'P1', category: 'crash' })] : [], skipped: [] }),
  Verify: confirmAll(),
}, (r, x) => {
  assert.equal(r.stop, 'report only')
  assert.equal(r.wouldFix.length, 1)
  assert.ok(!phases(x).includes('Fix'))
})

// 5. Oscillation: the recheck finds something whose fix would undo the earlier fix.
await test('oscillation -> ask + symbol blocked', baseArgs(), {
  Review: (p, o) => ({ findings: o.label === 'quality' ? [finding({ severity: 'P3', category: 'simplify', symbol: 'Osc.f()' })] : [], skipped: [] }),
  Recheck: () => ({ findings: [finding({ symbol: 'Osc.f()', category: 'logic' })], skipped: [] }),
  Verify: confirmAll(f => (f.category === 'logic' ? { revertsFix: 'sources/a.swift|osc.f()|simplify' } : {})),
  Fix: okFixer(),
}, r => {
  assert.equal(r.fixed.length, 1)
  assert.equal(r.ask.length, 1)
  assert.equal(r.ask[0].askReason, 'oscillation')
  assert.equal(r.stop, 'nothing more to fix')
})

// 6. A fix that causes a regression is reverted and becomes a question.
await test('regression -> revert fix, ask', baseArgs(), {
  Review: (p, o) => ({ findings: o.label === 'bugs' ? [finding({ symbol: 'Reg.f()' })] : [], skipped: [] }),
  Recheck: () => ({ findings: [finding({ severity: 'P1', category: 'crash', origin: 'fix-regression', causedByFix: 'sources/a.swift|reg.f()|logic' })], skipped: [] }),
  Verify: confirmAll(),
  Fix: okFixer(),
}, (r, x) => {
  assert.equal(r.fixed.length, 0, 'reverted fix is no longer "fixed"')
  assert.equal(r.ask.length, 1)
  assert.equal(r.ask[0].askReason, 'regression')
  assert.equal(r.stop, 'reverted fixes that caused regressions')
  assert.equal(phases(x).filter(p => p === 'Fix').length, 2)
})

// 7. Custom agent type missing: falls back to the default agent.
await test('missing agentType -> default agent fallback', baseArgs(), {
  Review: (p, o) => { if (o.agentType) throw new Error('unknown agent type'); return none() },
}, (r, x) => {
  assert.equal(r.stop, 'clean')
  assert.ok(x.logs.some(l => l.includes('unavailable')))
  assert.equal(r.degraded.length, 0)
})

// 8. A lens dies: run continues, marked degraded.
await test('dead lens -> degraded', baseArgs(), {
  Review: (p, o) => (o.label === 'quality' ? null : none()),
}, r => { assert.equal(r.stop, 'clean'); assert.deepEqual(r.degraded, ['quality (round 1)']) })

// 9. Verifier dies: P0–P1 become questions, others unverified.
await test('dead verifier -> uncertain routing', baseArgs(), {
  Review: (p, o) => ({ findings: o.label === 'bugs' ? [finding({ severity: 'P1', category: 'crash' }), finding({ severity: 'P2' })] : [], skipped: [] }),
  Verify: () => null,
}, r => {
  assert.equal(r.stop, 'verifier failed')
  assert.equal(r.ask.length, 1)
  assert.equal(r.unverified.length, 1)
})

// 10. Overlapping fixes: the second waits for the next round even if the recheck is clean.
await test('overlap -> deferred and fixed next round', baseArgs(), {
  Review: (p, o) => ({ findings: o.label === 'bugs' ? [finding({ symbol: 'Ov.f()', category: 'logic' }), finding({ symbol: 'Ov.f()', category: 'crash', severity: 'P1' })] : [], skipped: [] }),
  Recheck: none,
  Verify: confirmAll(),
  Fix: okFixer(),
}, (r, x) => {
  assert.equal(r.fixed.length, 2)
  assert.equal(r.fixed[0].severity, 'P1', 'most severe fixed first')
  assert.equal(phases(x).filter(p => p === 'Fix').length, 2)
})

// 11. Answered in an earlier run: the verifier marks it a duplicate; not asked again.
await test('ledger duplicate -> not re-asked', baseArgs({ ledger: [{ fp: 'sources/a.swift|led.f()|logic', title: 'old', status: 'answered' }] }), {
  Review: (p, o) => ({ findings: o.label === 'bugs' ? [finding({ symbol: 'Led.f()' })] : [], skipped: [] }),
  Verify: confirmAll(f => ({ duplicateOf: f.possibleDuplicateOf })),
}, r => {
  assert.equal(r.duplicates, 1)
  assert.equal(r.ask.length, 0)
  assert.equal(r.stop, 'nothing auto-fixable')
})

// 12. Decisions mode: apply, recheck, done. No baseline build.
await test('decisions mode', baseArgs({ mode: 'decisions', baseline: 'parallel', apply: [{ fp: 'x|y|logic', path: 'Sources/A.swift', symbol: 'Y.y()', category: 'logic', severity: 'P2', title: 't', mechanism: 'm', lines: [1, 2], chosenFix: 'option B' }] }), {
  Recheck: none,
  Fix: p => { assert.ok(p.includes('option B'), 'chosen option is passed to the fixer'); return okFixer()(p) },
}, (r, x) => { assert.equal(r.stop, 'recheck clean'); assert.equal(r.fixed.length, 1); assert.equal(r.agents, 2); assert.ok(!phases(x).includes('Build')) })

// 13. Routing: minor and pre-existing skip the verifier; ambiguous fixes are asked.
await test('routing buckets, report-only skip the verifier', baseArgs(), {
  Review: (p, o) => ({
    findings: o.label === 'bugs'
      ? [finding({ severity: 'minor', category: 'other' }), finding({ origin: 'pre-existing' }), finding({ symbol: 'Amb.f()' })]
      : [], skipped: [],
  }),
  Verify: p => {
    assert.equal(verifierItems(p).length, 1, 'only the actionable finding is verified')
    return confirmAll(() => ({ autoFix: false, askReason: 'multiple-fixes' }))(p)
  },
}, r => {
  assert.equal(r.minor.length, 1)
  assert.equal(r.preexisting.length, 1)
  assert.equal(r.ask.length, 1)
  assert.equal(r.ask[0].askReason, 'multiple-fixes')
  assert.equal(r.stop, 'nothing auto-fixable')
})

// 14. Only report-only findings: no verifier at all.
await test('only minor findings -> no verifier', baseArgs(), {
  Review: (p, o) => ({ findings: o.label === 'quality' ? [finding({ severity: 'minor', category: 'idiom' }), finding({ severity: 'P3', category: 'test-gap', path: 'Tests/T.swift', symbol: 'TTests' })] : [], skipped: [] }),
}, (r, x) => {
  assert.ok(!phases(x).includes('Verify'))
  assert.equal(r.minor.length, 2)
  assert.equal(r.agents, 2)
  assert.equal(r.stop, 'nothing to fix (only minor or pre-existing findings)')
})

// 15. Concurrent edit: stop immediately.
await test('concurrent edit -> stop', baseArgs(), {
  Review: (p, o) => ({ findings: o.label === 'bugs' ? [finding()] : [], skipped: [] }),
  Verify: confirmAll(),
  Fix: () => ({ status: 'concurrent-edit', treeBefore: 'a'.repeat(40), treeAfter: 'a'.repeat(40), applied: [], build: { result: 'not-run', runs: 0, firstError: '' } }),
}, r => { assert.equal(r.stop, 'files changed during the run'); assert.equal(r.rounds, 1) })

// 16. Test gaps: P2 (an existing test is now wrong) is asked; never auto-fixed.
await test('test-gap P2 -> ask (tests)', baseArgs(), {
  Review: (p, o) => ({ findings: o.label === 'bugs' ? [finding({ severity: 'P2', category: 'test-gap' })] : [], skipped: [] }),
  Verify: confirmAll(),
}, r => { assert.equal(r.ask.length, 1); assert.equal(r.ask[0].askReason, 'tests') })

// 17. The fixer batches its snapshots: a regression in one fix undoes the round's fixes in
//     the same files, and all of them are reported.
function batchFixer() {
  return prompt => {
    const tasks = fixerTasks(prompt)
    const before = between(prompt, '--check ', '\n').trim()
    const final = 'c'.repeat(40)
    return {
      status: 'ok', treeBefore: before, treeAfter: final,
      applied: tasks.map((t, i) => ({ fp: t.fp, outcome: 'fixed', treeBefore: i ? final : before, treeAfter: final, files: ['Sources/A.swift'], note: 'batched' })),
      build: { result: 'ok', runs: 1, firstError: '' },
    }
  }
}
let revertTask = null
await test('batched snapshots -> grouped revert', baseArgs(), {
  Review: (p, o) => ({ findings: o.label === 'bugs' ? [finding({ symbol: 'G.one()', lines: [1, 3] }), finding({ symbol: 'G.two()', lines: [40, 44] })] : [], skipped: [] }),
  Recheck: () => ({ findings: [finding({ severity: 'P1', category: 'crash', origin: 'fix-regression', causedByFix: 'sources/a.swift|g.two()|logic' })], skipped: [] }),
  Verify: confirmAll(),
  Fix: (() => { let k = 0; const batch = batchFixer(); const ok = okFixer(); return p => (k++ === 0 ? batch(p) : (revertTask = fixerTasks(p)[0], ok(p))) })(),
}, (r, x) => {
  assert.ok(x.logs.some(l => l.includes("didn't snapshot each task")))
  assert.equal(revertTask.kind, 'revert')
  assert.deepEqual(revertTask.together, ['sources/a.swift|g.one()|logic'])
  assert.equal(revertTask.treeBefore, 'a'.repeat(40))
  assert.equal(r.fixed.length, 0)
  assert.equal(r.ask.length, 2)
  assert.ok(r.ask.every(f => f.askReason === 'regression'))
})

// 18. Two lenses report one problem under different categories.
let verifierSaw = null
await test('in-batch duplicate -> dropped, one fix', baseArgs(), {
  Review: (p, o) => ({
    findings: o.label === 'bugs' ? [finding({ severity: 'P1', category: 'crash', symbol: 'Dup.f()' })]
      : [finding({ severity: 'P1', category: 'logic', symbol: 'Dup.f()' })],
    skipped: [],
  }),
  Verify: p => {
    const items = verifierItems(p)
    verifierSaw = items
    return { verdicts: items.map((f, i) => ({ fp: f.fp, verdict: 'confirmed', severity: 'P1', autoFix: true, askReason: '', fixes: ['x'], duplicateOf: i === 1 ? items[0].fp : '', revertsFix: '', reason: '' })) }
  },
  Fix: okFixer(),
  Recheck: none,
}, r => {
  assert.deepEqual(verifierSaw[0].sameSymbolAs, [verifierSaw[1].fp], 'pair is flagged to the verifier')
  assert.equal(r.fixed.length, 1)
  assert.equal(r.duplicates, 1)
  assert.equal(r.ask.length, 0)
})

// 19. The verifier marks both of a pair as duplicates of each other: one must survive.
await test('mutual duplicates -> one survives', baseArgs(), {
  Review: (p, o) => ({
    findings: o.label === 'bugs' ? [finding({ severity: 'P1', category: 'crash', symbol: 'Mut.f()' })]
      : [finding({ severity: 'P1', category: 'logic', symbol: 'Mut.f()' })],
    skipped: [],
  }),
  Verify: p => {
    const items = verifierItems(p)
    return { verdicts: items.map((f, i) => ({ fp: f.fp, verdict: 'confirmed', severity: 'P1', autoFix: true, askReason: '', fixes: ['x'], duplicateOf: items[1 - i].fp, revertsFix: '', reason: '' })) }
  },
  Fix: okFixer(),
  Recheck: none,
}, r => { assert.equal(r.fixed.length, 1); assert.equal(r.duplicates, 1) })

// 20. Parallel baseline build fails: the review still reports, but nothing is fixed.
await test('baseline fails -> no fixes, would-fix list', baseArgs({ baseline: 'parallel' }), {
  Review: (p, o) => ({ findings: o.label === 'bugs' ? [finding({ severity: 'P1', category: 'crash' })] : [], skipped: [] }),
  Build: () => ({ result: 'fail', firstError: 'A.swift:3:1: error: boom', seconds: 50 }),
  Verify: confirmAll(),
}, (r, x) => {
  assert.ok(!phases(x).includes('Fix'))
  assert.equal(r.wouldFix.length, 1)
  assert.equal(r.baseline.result, 'fail')
  assert.ok(r.stop.includes("doesn't build"))
  assert.ok(x.calls.find(c => c.phase === 'Build').prompt.includes('-- bash "/repo/.git/nomistakes/run/build.sh"'))
})

// 21. Parallel baseline passes: fixes go ahead; result carries the baseline.
await test('baseline ok -> fixes proceed', baseArgs({ baseline: 'parallel' }), {
  Review: (p, o) => ({ findings: o.label === 'bugs' ? [finding()] : [], skipped: [] }),
  Build: () => ({ result: 'ok', firstError: '', seconds: 45 }),
  Verify: confirmAll(),
  Fix: okFixer(),
  Recheck: none,
}, r => { assert.equal(r.fixed.length, 1); assert.equal(r.baseline.seconds, 45); assert.equal(r.stop, 'recheck clean') })

// 22. Baseline already failed in preflight: nothing is fixed, no Build agent.
await test('baselineFailed arg -> no fixes', baseArgs({ baselineFailed: true }), {
  Review: (p, o) => ({ findings: o.label === 'bugs' ? [finding()] : [], skipped: [] }),
  Verify: confirmAll(),
}, (r, x) => { assert.ok(!phases(x).includes('Fix')); assert.ok(!phases(x).includes('Build')); assert.equal(r.wouldFix.length, 1) })

// 23. Recheck model: Sonnet when every fix was P3, Opus when a bug was fixed.
let recheckModels = []
await test('recheck model: sonnet after P3-only fixes', baseArgs(), {
  Review: (p, o) => ({ findings: o.label === 'quality' ? [finding({ severity: 'P3', category: 'simplify' })] : [], skipped: [] }),
  Verify: confirmAll(),
  Fix: okFixer(),
  Recheck: (p, o) => { recheckModels.push(o.model); return none() },
}, () => assert.deepEqual(recheckModels, ['sonnet']))
recheckModels = []
await test('recheck model: opus after a bug fix', baseArgs(), {
  Review: (p, o) => ({ findings: o.label === 'bugs' ? [finding({ severity: 'P1', category: 'crash' })] : [], skipped: [] }),
  Verify: confirmAll(),
  Fix: okFixer(),
  Recheck: (p, o) => { recheckModels.push(o.model); return none() },
}, () => assert.deepEqual(recheckModels, ['opus']))

// 24. Adjacent functions don't collide (seen in a real run: lines 19-22 and 24-37).
await test('adjacent fixes -> both fixed in round 1', baseArgs(), {
  Review: (p, o) => ({ findings: o.label === 'bugs' ? [finding({ symbol: 'Adj.a()', lines: [19, 22], severity: 'P1', category: 'crash' }), finding({ symbol: 'Adj.b()', lines: [24, 37], severity: 'P3', category: 'simplify' })] : [], skipped: [] }),
  Verify: confirmAll(),
  Fix: okFixer(),
  Recheck: none,
}, (r, x) => {
  assert.equal(r.fixed.length, 2)
  assert.equal(r.atLimit.length, 0)
  assert.equal(phases(x).filter(p => p === 'Fix').length, 1)
})

// 25. A deferred P3 (same symbol as a P1 fix) is still fixed in round 2, whose floor is P2.
await test('deferred P3 -> fixed next round despite the P2 floor', baseArgs(), {
  Review: (p, o) => ({ findings: o.label === 'bugs' ? [finding({ symbol: 'Def.f()', severity: 'P1', category: 'crash' }), finding({ symbol: 'Def.f()', severity: 'P3', category: 'simplify' })] : [], skipped: [] }),
  Verify: confirmAll(),
  Fix: okFixer(),
  Recheck: none,
}, (r, x) => {
  assert.equal(r.fixed.length, 2)
  assert.equal(r.atLimit.length, 0)
  assert.equal(phases(x).filter(p => p === 'Fix').length, 2)
})

// 27. The parent's brief reaches every agent.
await test('brief reaches the lenses', baseArgs({ brief: '- Renamed Cart.add to Cart.insert on purpose' }), { Review: none }, (r, x) => {
  assert.ok(x.calls.every(c => c.prompt.includes('<parent-brief>') && c.prompt.includes('Cart.insert on purpose')))
})

// 28. Sensitive paths: the security checklist joins the bugs lens only, and only when flagged.
await test('security flag -> bugs lens reads security.md', baseArgs({ security: true }), { Review: none }, (r, x) => {
  assert.ok(x.calls.find(c => c.label === 'bugs').prompt.includes('/lenses/security.md'))
  assert.ok(!x.calls.find(c => c.label === 'quality').prompt.includes('security.md'))
  assert.equal(r.agents, 2, 'no extra agent')
})
await test('no security flag -> no security checklist', baseArgs(), { Review: none }, (r, x) => {
  assert.ok(x.calls.every(c => !c.prompt.includes('security.md')))
})
await test('security flag on a tiny diff -> combined reviewer reads it', baseArgs({ security: true, tiny: true }), { Review: none }, (r, x) => {
  assert.ok(x.calls[0].prompt.includes('/lenses/security.md'))
})
await test('security flag, inline lenses -> security text included', baseArgs({ security: true, lensDir: undefined, lenses: { bugs: 'B', structure: 'S', concise: 'C', security: 'SEC-CHECKLIST' } }), { Review: none }, (r, x) => {
  assert.ok(x.calls.find(c => c.label === 'bugs').prompt.includes('SEC-CHECKLIST'))
})

// ---- Lite mode ----
const liteF = (o = {}) => Object.assign(finding(), { outcome: 'reported', notFixedBecause: '', fixes: [], treeBefore: '', treeAfter: '', files: [] }, o)
const T1 = '1'.repeat(40), T2 = '2'.repeat(40)

// 32. One agent; fixed, asked, unverified and minor land in the right buckets.
await test('lite -> one agent, routing', baseArgs({ mode: 'lite', baseline: 'parallel' }), {
  Review: (p, o) => {
    assert.equal(o.agentType, 'nomistakes-lite')
    assert.ok(p.includes('concise.md') && p.includes('Step 1, escalate'))
    return { escalate: '', treeAfter: T2, skipped: [], findings: [
      liteF({ severity: 'P1', category: 'crash', outcome: 'fixed', treeBefore: 'a'.repeat(40), treeAfter: T1, files: ['Sources/A.swift'] }),
      liteF({ severity: 'P3', category: 'simplify', outcome: 'fixed', treeBefore: T1, treeAfter: T2, files: ['Sources/A.swift'] }),
      liteF({ severity: 'P2', notFixedBecause: 'multiple-fixes' }),
      liteF({ severity: 'P2', notFixedBecause: 'uncertain' }),
      liteF({ severity: 'minor', category: 'idiom' }),
    ] }
  },
}, (r, x) => {
  assert.equal(r.agents, 1, 'no verifier, recheck or baseline agent')
  assert.ok(!phases(x).includes('Build'))
  assert.equal(r.fixed.length, 2)
  assert.equal(r.fixed[1].treeBefore, T1, 'per-fix trees kept when they chain')
  assert.equal(r.ask.length, 1)
  assert.equal(r.unverified.length, 1)
  assert.equal(r.minor.length, 1)
  assert.equal(r.finalTree, T2)
})

// 33. Escalation: nothing routed, the reason comes back.
await test('lite -> escalate', baseArgs({ mode: 'lite' }), {
  Review: () => ({ escalate: 'changes the persisted key "visits"', treeAfter: 'a'.repeat(40), skipped: [], findings: [] }),
}, r => { assert.equal(r.escalate, 'changes the persisted key "visits"'); assert.ok(r.stop.startsWith('needs the full review')); assert.equal(r.fixed.length, 0) })

// 34. Report only: nothing counts as fixed; would-fix items are listed.
await test('lite report only -> would fix', baseArgs({ mode: 'lite', reportOnly: true }), {
  Review: p => { assert.ok(p.includes('report-only run: edit nothing')); return { escalate: '', treeAfter: 'a'.repeat(40), skipped: [], findings: [liteF({ severity: 'P2' })] } },
}, r => { assert.equal(r.wouldFix.length, 1); assert.equal(r.fixed.length, 0); assert.equal(r.stop, 'report only') })

// 35. Decisions after a lite run: applied by the fixer, no recheck.
await test('lite decisions -> no recheck', baseArgs({ mode: 'decisions', lite: true, apply: [{ fp: 'x|y|logic', path: 'Sources/A.swift', symbol: 'Y.y()', category: 'logic', severity: 'P2', title: 't', mechanism: 'm', lines: [1, 2], chosenFix: 'B' }] }), {
  Fix: okFixer(),
}, (r, x) => { assert.equal(r.fixed.length, 1); assert.ok(!phases(x).includes('Recheck')); assert.equal(r.agents, 1) })

// 36. Lite fixes without per-fix snapshots: undone together.
await test('lite batched snapshots -> coarse trees', baseArgs({ mode: 'lite' }), {
  Review: () => ({ escalate: '', treeAfter: T2, skipped: [], findings: [
    liteF({ outcome: 'fixed', treeBefore: 'a'.repeat(40), treeAfter: T2, files: ['A'] }),
    liteF({ outcome: 'fixed', treeBefore: T2, treeAfter: T2, files: ['A'] }),
  ] }),
}, (r, x) => { assert.ok(r.fixed.every(f => f.treeBefore === 'a'.repeat(40) && f.treeAfter === T2)); assert.ok(x.logs.some(l => l.includes("didn't snapshot each fix"))) })

// 37. Security flag reaches the lite reviewer.
await test('lite + security -> checklist included', baseArgs({ mode: 'lite', security: true }), {
  Review: p => { assert.ok(p.includes('/lenses/security.md')); return { escalate: '', treeAfter: 'a'.repeat(40), skipped: [], findings: [] } },
}, r => assert.equal(r.stop, 'lite: nothing certain to fix'))

console.log(results.join('\n'))
process.exit(results.some(r => r.startsWith('FAIL')) ? 1 : 0)
