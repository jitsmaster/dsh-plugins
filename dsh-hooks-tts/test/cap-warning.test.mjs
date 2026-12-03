import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installContextCap } from '../cap.js'
import { createSettings } from '../settings.js'
import { createGroups, deriveGroupName } from '../groups.js'
import { createHandoffTracker } from '../handoffs.js'
import { withHandover } from '../pr-archive-guard.js'

function harness({ cap = 400_000, prLines, archiveFails = false, noArchive = false, archiveGuard, dir: givenDir, config: extraConfig = {}, ...extra } = {}) {
  const dir = givenDir ?? mkdtempSync(join(tmpdir(), 'cap-'))
  const settings = createSettings(dir, { contextCapTokens: cap, ...extra })
  const state = { tokens: 0, title: undefined, events: [], workspace: undefined, messages: [] }
  let sink
  const calls = { create: 0, prompt: 0, rename: [] }
  const controller = {
    create: async () => { calls.create++; return { sessionId: `s${calls.create + 1}` } },
    resolveAgent: async (id) => (id === 'a' ? { agent } : { agent: { session: { append() {} } } }),
    rename: async (r) => { calls.rename.push(r) },
    prompt: async (req) => { calls.prompt++; sink?.push(req) },
  }
  const archives = []
  const registry = { archiveSession: async (id, opts) => { if (archiveFails) throw new Error('archive broke'); archives.push([id, opts]) } }
  const handlers = {}
  const ctx = {
    logger: { warn() {}, info() {} },
    get: (name) => {
      if (name === 'sessionProjections') return { snapshot: () => ({ values: { contextPressure: { projectedTokens: state.tokens } } }) }
      if (name === 'sessionTitle') return { get: () => (state.title === undefined ? undefined : { title: state.title }) }
      if (name === 'sessionController') return controller
      if (name === 'workspaceRegistry') return { list: () => (state.workspace ? [{ id: state.workspace, sessionIds: ['a'] }] : []), ...(noArchive ? {} : registry) }
      return undefined
    },
    on: (event, fn) => { handlers[event] = fn },
  }
  const groups = createGroups(dir)
  const handoffs = createHandoffTracker(dir)
  const cap_ = installContextCap(ctx, { handoffDir: dir, sparcCommandPath: join(dir, 'sparc.md'), archiveDelayMs: 0, ...extraConfig }, { skip: () => false, makeMessage: (text) => ({ text }), settings, prHandoff: prLines ? () => prLines : undefined, groups, handoffs, archiveGuard })
  const steered = []
  const agent = { id: 'a', session: { header: { cwd: 'C:/proj' }, snapshotEvents: () => state.events, deriveMessages: () => state.messages }, steer: (m) => steered.push(m) }
  const step = async (tokens) => {
    state.tokens = tokens
    const out = await handlers['agent/pre-step']({ agent }, async () => ({ kind: 'enter', messages: [] }))
    return out.messages.map((m) => m.text.split(':')[0])
  }
  const stepFull = async (tokens) => {
    state.tokens = tokens
    return (await handlers['agent/pre-step']({ agent }, async () => ({ kind: 'enter', messages: [] }))).messages
  }
  const stop = async (tokens) => { state.tokens = tokens; await handlers['agent/turn-stopping']({ agent }) }
  return { handlers, archives, settled: cap_.settled, agentRef: agent, groups, handoffs, dir, prCreated: cap_.prCreated, handingOver: cap_.handingOver, followUp: cap_.followUp, controller, step, stepFull, stop, steered, settings, state, calls, setPromptSink: (s) => { sink = s } }
}

test('warns once at warnPercent, then hands off at the cap', async () => {
  const h = harness()
  assert.deepEqual(await h.step(300_000), [])
  assert.deepEqual(await h.step(340_000), ['CONTEXT CAP WARNING'])
  assert.deepEqual(await h.step(350_000), [])
  assert.deepEqual(await h.step(400_000), ['CONTEXT CAP REACHED'])
  assert.deepEqual(await h.step(410_000), [])
})

test('re-arms the warning after context drops', async () => {
  const h = harness()
  assert.deepEqual(await h.step(340_000), ['CONTEXT CAP WARNING'])
  assert.deepEqual(await h.step(100_000), [])
  assert.deepEqual(await h.step(345_000), ['CONTEXT CAP WARNING'])
})

test('warnPercent 0 disables the warning but keeps the handoff', async () => {
  const h = harness({ warnPercent: 0 })
  assert.deepEqual(await h.step(390_000), [])
  assert.deepEqual(await h.step(400_000), ['CONTEXT CAP REACHED'])
})

test('never steers a warning when a turn is stopping', async () => {
  const h = harness()
  await h.stop(345_000)
  assert.equal(h.steered.length, 0)
  await h.stop(400_000)
  assert.equal(h.steered.length, 1)
})

test('warnPercent is validated', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cap-'))
  const settings = createSettings(dir, {})
  assert.throws(() => settings.set({ warnPercent: 120 }))
  assert.equal(settings.set({ warnPercent: 70 }).warnPercent, 70)
})

test('auto-handoff off: only notices, never a handoff instruction', async () => {
  const h = harness({ autoResumeHandoff: false })
  assert.deepEqual(await h.step(300_000), [])
  assert.deepEqual(await h.step(340_000), ['CONTEXT NOTICE'])
  assert.deepEqual(await h.step(399_000), [])
  assert.deepEqual(await h.step(400_000), ['CONTEXT NOTICE'])
  assert.deepEqual(await h.step(450_000), [])
})

test('auto-handoff off: never steers the agent to stop when a turn ends over the cap', async () => {
  const h = harness({ autoResumeHandoff: false })
  await h.stop(450_000)
  assert.equal(h.steered.length, 0)
})

test('auto-handoff off: notice wording says nothing will stop or write a note', async () => {
  const h = harness({ autoResumeHandoff: false })
  const out = await h.stepFull(450_000)
  assert.match(out[0].text, /Automatic handoff is OFF/)
  assert.match(out[0].text, /will NOT be stopped/)
  assert.match(out[0].text, /Never say or imply that the session will stop/)
  assert.doesNotMatch(out[0].text, /Stop the current work|Write a handoff note NOW/)
})

test('turning auto-handoff off mid-session stops handoff instructions', async () => {
  const h = harness()
  assert.deepEqual(await h.step(340_000), ['CONTEXT CAP WARNING'])
  h.settings.set({ autoResumeHandoff: false })
  assert.deepEqual(await h.step(400_000), ['CONTEXT NOTICE'])
})

test('PR-titled session at the cap gets the notice, never the handoff instruction', async () => {
  const h = harness()
  h.state.title = 'PR 12345 - fix login'
  assert.deepEqual(await h.step(340_000), ['CONTEXT NOTICE'])
  const out = await h.stepFull(450_000)
  assert.match(out[0].text, /PR state/)
  assert.match(out[0].text, /no new session opens/)
  assert.doesNotMatch(out[0].text, /Stop the current work|Write a handoff note NOW/)
  await h.stop(450_000)
  assert.equal(h.steered.length, 0)
})

test('PR-titled session is not auto-respawned and the setting value is untouched', async () => {
  const h = harness()
  h.state.title = 'PR 7'
  await h.stop(450_000)
  assert.equal(h.calls.create, 0)
  assert.equal(h.settings.get().autoResumeHandoff, true)
})

test('a mid-run rename to PR <n> after the handoff request cancels the respawn', async () => {
  const h = harness()
  h.state.title = 'feature work'
  const [msg] = await h.stepFull(450_000)
  const path = /Write a handoff note NOW to: (.+)/.exec(msg.text)[1]
  writeFileSync(path, '# note\nMode: plain\n')
  h.state.title = 'PR 99'
  await h.stop(450_000)
  assert.equal(h.calls.create, 0)
  assert.equal(h.settings.get().autoResumeHandoff, true)
})

test('non-PR session with auto-resume on still gets instructed and respawned', async () => {
  const h = harness()
  h.state.title = 'Project PR 12 review' // does not start with "PR <n>"
  const [msg] = await h.stepFull(450_000)
  assert.match(msg.text, /CONTEXT CAP REACHED/)
  writeFileSync(/Write a handoff note NOW to: (.+)/.exec(msg.text)[1], '# note\nMode: plain\n')
  await h.stop(450_000)
  assert.equal(h.calls.create, 1)
  assert.equal(h.calls.prompt, 1)
  assert.equal(h.settings.get().autoResumeHandoff, true)
})

test('handoff instruction carries the PR lines when a poll is registered', async () => {
  const h = harness({ prLines: ['PR: 42', 'PR-POLL: 42 seen=5:9'] })
  const [msg] = await h.stepFull(450_000)
  assert.match(msg.text, /^PR: 42$/m)
  assert.match(msg.text, /^PR-POLL: 42 seen=5:9$/m)
})

test('resume prompt re-emits the PR-POLL marker found in the note', async () => {
  const h = harness()
  const [msg] = await h.stepFull(450_000)
  writeFileSync(/Write a handoff note NOW to: (.+)/.exec(msg.text)[1], '# note\nMode: plain\nPR: 42\nPR-POLL: 42 seen=5:9\n')
  const prompts = []
  h.setPromptSink(prompts)
  await h.stop(450_000)
  assert.match(prompts[0].content[0].text, /^PR-POLL: 42 seen=5:9$/m)
})
// ---- SPARC mode on resume ----

const SPARC_EVENT = { type: 'message', data: { content: '--- modes:sparc skill content ---\n# Boomerang Commander Mode: Multi-Phase Workflow Orchestration' } }

async function resumeWith(h, noteBody) {
  const [msg] = await h.stepFull(450_000)
  writeFileSync(/Write a handoff note NOW to: (.+)/.exec(msg.text)[1], noteBody)
  const prompts = []
  h.setPromptSink(prompts)
  await h.stop(450_000)
  return prompts[0]?.content[0].text
}

test('resume: note without a Mode line resumes in SPARC when the source session ran SPARC', async () => {
  const h = harness()
  h.state.title = 'feature'
  h.state.events = [SPARC_EVENT]
  assert.match(await resumeWith(h, '# note\n'), /Remain in SPARC mode/)
})

test('resume: note without a Mode line and a non-SPARC source stays plain', async () => {
  const h = harness()
  h.state.title = 'feature'
  assert.doesNotMatch(await resumeWith(h, '# note\n'), /SPARC/)
})

test('resume: an explicit "Mode: plain" wins over a SPARC source; "Mode: sparc" wins over a plain source', async () => {
  const a = harness()
  a.state.title = 'feature'
  a.state.events = [SPARC_EVENT]
  assert.doesNotMatch(await resumeWith(a, '# note\nMode: plain\n'), /SPARC/)
  const b = harness()
  b.state.title = 'feature'
  assert.match(await resumeWith(b, '# note\nMode: sparc\n'), /Remain in SPARC mode/)
})

test('resume (SPARC): the inlined sparc text is the DSH-lean one plus a do-not-reload note; sparcLean:false keeps the full text', async () => {
  const body = '## Role\nROLE-KEEP\n\n## Step 0: Complexity (not in DSH)\nSTEP0-DROP\n'
  const run = async (config) => {
    const dir = mkdtempSync(join(tmpdir(), 'cap-lean-'))
    writeFileSync(join(dir, 'sparc.md'), body)
    // Hermetic: the explicit script (the bundled copy) wins the lookup, so the machine's own ~/.claude or env never matters.
    const bundled = fileURLToPath(new URL('../sparc-lean.cjs', import.meta.url))
    const h = harness({ dir, config: { sparcLeanScript: bundled, ...config } })
    h.state.title = 'feature'
    return resumeWith(h, '# note\nMode: sparc\n')
  }
  const lean = await run({})
  assert.match(lean, /ROLE-KEEP/)
  assert.doesNotMatch(lean, /STEP0-DROP/)
  assert.match(lean, /already included below: do not load the skill again/)
  const full = await run({ sparcLean: false })
  assert.match(full, /STEP0-DROP/)
  assert.match(full, /already included below: do not load the skill again/)
})

test('resume (SPARC): without the sparc command file the prompt still asks for the skill and has no do-not-reload note', async () => {
  const h = harness()
  h.state.title = 'feature'
  const text = await resumeWith(h, '# note\nMode: sparc\n')
  assert.match(text, /Invoke Skill\(modes:sparc\) if available/)
  assert.doesNotMatch(text, /do not load the skill again/)
})

// ---- PR created: two hand-overs, two sessions ----

const pathsOf = (msg) => ({ pr: /PR handoff note path: (.+)/.exec(msg.text)[1], rest: /Remaining-work handoff note path: (.+)/.exec(msg.text)[1] })

async function startHandover(h, title = 'feature') {
  h.state.title = title
  await h.prCreated(h.agentRef, '42')
  assert.equal(h.steered.length, 0) // the skill's remaining steps run first
  await h.stop(10_000) // turn ends: both notes are requested
  assert.equal(h.steered.length, 1)
  return pathsOf(h.steered[0])
}

test('prCreated: spawns "PR 42" (plain, poll marker) and a gated SPARC "<title> - after PR 42", even with auto-resume off', async () => {
  const h = harness({ autoResumeHandoff: false })
  const p = await startHandover(h)
  assert.match(h.steered[0].text, /PR 42/)
  writeFileSync(p.pr, '# pr\nMode: plain\n')
  writeFileSync(p.rest, '# rest\nMode: sparc\n')
  const prompts = []
  h.setPromptSink(prompts)
  await h.stop(10_000)
  assert.equal(h.calls.create, 2)
  assert.deepEqual(h.calls.rename, [{ sessionId: 's2', title: 'PR 42' }, { sessionId: 's3', title: 'feature - after PR 42' }])
  const [a, b] = prompts.map((r) => r.content[0].text)
  assert.match(a, /^PR-POLL: 42$/m)
  assert.doesNotMatch(a, /SPARC/)
  assert.doesNotMatch(b, /PR-POLL/)
  assert.match(b, /ask_user_question/)
  assert.match(b, /Start now/)
  assert.match(b, /Wait for PR approval/)
  assert.match(b, /echo PR-WAIT: 42/)
  assert.match(b, /origin\/develop/)
  assert.match(b, /Remain in SPARC mode/)
  await h.stop(10_000) // only once
  assert.equal(h.calls.create, 2)
})

// ---- the pending hand-over survives a restart (PR 6825: the job lived in memory only) ----

test('restart: notes requested, plugin restarted, notes written -> the next turn end still spawns both sessions', async () => {
  const a = harness()
  const p = await startHandover(a)
  writeFileSync(p.pr, '# pr\nMode: plain\n')
  writeFileSync(p.rest, '# rest\nMode: sparc\n')
  const b = harness({ dir: a.dir }) // a new plugin instance over the same state folder
  b.state.title = 'feature'
  const prompts = []
  b.setPromptSink(prompts)
  await b.stop(10_000)
  assert.equal(b.calls.create, 2)
  assert.deepEqual(b.calls.rename, [{ sessionId: 's2', title: 'PR 42' }, { sessionId: 's3', title: 'feature - after PR 42' }])
  assert.match(prompts[0].content[0].text, /^PR-POLL: 42$/m)
  await b.settled()
  assert.equal(b.archives.length, 1)
})

test('restart: PR created but the turn had not ended -> the restarted plugin requests the notes at the next turn end', async () => {
  const a = harness()
  a.state.title = 'feature'
  await a.prCreated(a.agentRef, '42')
  const b = harness({ dir: a.dir })
  b.state.title = 'feature'
  await b.stop(10_000)
  assert.equal(b.steered.length, 1)
  assert.match(b.steered[0].text, /PR 42 WAS JUST CREATED/)
  assert.equal(b.calls.create, 0)
})

test('restart: a hand-over that finished is not repeated after another restart', async () => {
  const a = harness()
  const p = await startHandover(a)
  writeFileSync(p.pr, '# pr\n')
  writeFileSync(p.rest, 'NO-REMAINING-WORK\n')
  await a.stop(10_000)
  assert.equal(a.calls.create, 1)
  const b = harness({ dir: a.dir })
  b.state.title = 'feature'
  await b.stop(10_000)
  assert.equal(b.calls.create, 0)
  assert.equal(b.steered.length, 0)
})

test('restart: a restored job counts as a hand-over in progress (no cap handoff over it)', async () => {
  const a = harness()
  a.state.title = 'feature'
  await a.prCreated(a.agentRef, '42')
  const b = harness({ dir: a.dir })
  assert.equal(b.handingOver('a'), '42')
})

const pendingFileOf = (h) => join(h.dir, 'pending-handovers.json')

test('restart: notes asked once and one still missing -> reminder, then the PR session alone from a fallback note', async () => {
  const a = harness()
  const p = await startHandover(a) // attempts is 1 and saved
  writeFileSync(p.pr, '# pr\n')
  const b = harness({ dir: a.dir })
  b.state.title = 'feature'
  await b.stop(10_000) // remaining-work note missing: the reminder
  assert.equal(b.steered.length, 1)
  assert.match(b.steered[0].text, /REMINDER/)
  assert.equal(b.calls.create, 0)
  await b.stop(10_000)
  assert.equal(b.calls.create, 1)
  assert.equal(b.calls.rename[0].title, 'PR 42')
})

test('restart: a joined PR is saved and restored (two PR sessions)', async () => {
  const a = harness()
  a.state.title = 'feature'
  await a.prCreated(a.agentRef, '42')
  await a.prCreated(a.agentRef, '43')
  const saved = JSON.parse(readFileSync(pendingFileOf(a), 'utf8'))
  assert.deepEqual(saved.a.prIds, ['42', '43'])
  const b = harness({ dir: a.dir })
  b.state.title = 'feature'
  await b.stop(10_000)
  const msg = b.steered[0].text
  const notes = [...msg.matchAll(/PR (\d+) handoff note path: (.+)/g)].map((m) => [m[1], m[2]])
  assert.deepEqual(notes.map(([id]) => id), ['42', '43'])
  for (const [, path] of notes) writeFileSync(path, '# pr\n')
  writeFileSync(/Remaining-work handoff note path: (.+)/.exec(msg)[1], 'NO-REMAINING-WORK\n')
  await b.stop(10_000)
  assert.equal(b.calls.create, 2)
})

test('restart: a cap handoff that replaces the PR job removes it from the saved file', async () => {
  const realNow = Date.now
  let now = Date.now()
  Date.now = () => now
  try {
    const a = harness()
    a.state.title = 'feature'
    await a.prCreated(a.agentRef, '42')
    assert.equal(JSON.parse(readFileSync(pendingFileOf(a), 'utf8')).a.prId, '42')
    now += 61 * 60_000 // the hand-over entry expired (session never reached the notes pass), so the cap handoff is allowed to replace the job
    await a.step(400_000)
    assert.deepEqual(JSON.parse(readFileSync(pendingFileOf(a), 'utf8')), {})
    const b = harness({ dir: a.dir })
    assert.equal(b.handingOver('a'), undefined)
  } finally { Date.now = realNow }
})

test('restart: one malformed entry is skipped, a good one is restored', async () => {
  const a = harness()
  a.state.title = 'feature'
  await a.prCreated(a.agentRef, '42')
  const file = JSON.parse(readFileSync(pendingFileOf(a), 'utf8'))
  writeFileSync(pendingFileOf(a), JSON.stringify({ bad: { prId: '9', at: Date.now() }, other: null, ...file }))
  const b = harness({ dir: a.dir })
  assert.equal(b.handingOver('a'), '42')
  assert.equal(b.handingOver('bad'), undefined)
})

test('restart: a tampered entry (non-numeric PR id, note path outside the handoff folder, future timestamp) is not restored', async () => {
  const a = harness()
  a.state.title = 'feature'
  await a.prCreated(a.agentRef, '42')
  const good = JSON.parse(readFileSync(pendingFileOf(a), 'utf8')).a
  const variants = {
    id: { ...good, prId: '42; calc', prIds: ['42; calc'], prNotes: { '42; calc': good.pr } },
    outside: { ...good, rest: join(tmpdir(), 'elsewhere', 'x-handoff.md') },
    sibling: { ...good, rest: `${a.dir}-other${join('/', 'x-handoff.md')}` },
    suffix: { ...good, rest: join(a.dir, 'x.txt') },
    future: { ...good, at: Date.now() + 3600_000 },
    cwd: { ...good, cwd: 42 },
  }
  for (const [name, job] of Object.entries(variants)) {
    writeFileSync(pendingFileOf(a), JSON.stringify({ a: job }))
    const b = harness({ dir: a.dir })
    assert.equal(b.handingOver('a'), undefined, `${name} must be rejected`)
  }
  writeFileSync(pendingFileOf(a), JSON.stringify({ a: good }))
  assert.equal(harness({ dir: a.dir }).handingOver('a'), '42', 'the untouched job is restored')
})

test('restart: a save that fails does not break the hand-over', async () => {
  const a = harness()
  mkdirSync(pendingFileOf(a)) // a directory where the file should go: every write fails
  a.state.title = 'feature'
  await a.prCreated(a.agentRef, '42')
  await a.stop(10_000)
  assert.equal(a.steered.length, 1)
})

test('restart: an unreadable or stale job file is ignored', async () => {
  const a = harness()
  writeFileSync(join(a.dir, 'pending-handovers.json'), '{ not json')
  const b = harness({ dir: a.dir })
  b.state.title = 'feature'
  await b.stop(10_000)
  assert.equal(b.steered.length, 0)
  writeFileSync(join(a.dir, 'pending-handovers.json'), JSON.stringify({ a: { prId: '42', prIds: ['42'], base: 'x', stamp: '', attempts: 0, pr: 'x', prNotes: { 42: 'x' }, rest: 'y', at: Date.now() - 30 * 24 * 3600_000 } }))
  const c = harness({ dir: a.dir })
  c.state.title = 'feature'
  await c.stop(10_000)
  assert.equal(c.steered.length, 0)
})

test('prCreated: a remaining-work note saying NO-REMAINING-WORK spawns only the PR session', async () => {
  const h = harness()
  const p = await startHandover(h)
  writeFileSync(p.pr, '# pr\n')
  writeFileSync(p.rest, 'NO-REMAINING-WORK\n')
  await h.stop(10_000)
  assert.equal(h.calls.create, 1)
  assert.equal(h.calls.rename[0].title, 'PR 42')
})

test('prCreated: missing notes get one reminder, then the PR session is spawned alone from a fallback note', async () => {
  const h = harness()
  const p = await startHandover(h)
  await h.stop(10_000) // nothing written: one reminder
  assert.equal(h.steered.length, 2)
  assert.equal(h.calls.create, 0)
  const prompts = []
  h.setPromptSink(prompts)
  await h.stop(10_000) // still nothing: fall back
  assert.equal(h.calls.create, 1)
  assert.equal(existsSync(p.pr), true)
  assert.equal(h.calls.rename[0].title, 'PR 42')
  assert.match(prompts[0].content[0].text, /^PR-POLL: 42$/m)
  assert.match(prompts[0].content[0].text, /remaining-work handoff was not written/i)
})

test('prCreated: PR note written but remaining-work note missing -> PR session alone, with a note to tell the user', async () => {
  const h = harness()
  const p = await startHandover(h)
  writeFileSync(p.pr, '# pr\n')
  await h.stop(10_000)
  await h.stop(10_000)
  assert.equal(h.calls.create, 1)
  assert.match(h.steered[1].text, /Remaining-work/)
})

test('prCreated: repeated or from a session already titled PR <n> does nothing', async () => {
  const h = harness()
  h.state.title = 'PR 42'
  await h.prCreated(h.agentRef, '42')
  await h.stop(10_000)
  assert.equal(h.steered.length, 0)
  h.state.title = 'feature'
  await h.prCreated(h.agentRef, '42')
  await h.prCreated(h.agentRef, '42')
  await h.stop(10_000)
  assert.equal(h.steered.length, 1)
})

test('the spawned PR session is not respawned at the cap', async () => {
  const h = harness()
  h.state.title = 'PR 42'
  assert.deepEqual(await h.step(450_000), ['CONTEXT NOTICE'])
})

// ---- session groups ----

test('groups: PR creation creates a group named after the session title; PR and follow-up sessions join it', async () => {
  const h = harness({ autoResumeHandoff: false })
  const p = await startHandover(h, 'Add dark mode to settings')
  writeFileSync(p.pr, '# pr\nMode: plain\n')
  writeFileSync(p.rest, '# rest\nMode: sparc\n')
  await h.stop(10_000)
  const groups = h.groups.list()
  assert.equal(groups.length, 1)
  assert.equal(groups[0].name, 'Add dark mode to settings')
  assert.deepEqual(groups[0].sessionIds, ['a', 's2', 's3'])
})

test('groups: a handoff-spawned session creates the group when the source has none, and a later handoff reuses it', async () => {
  const h = harness()
  h.state.title = 'Refactor the billing module'
  assert.match(await resumeWith(h, '# note\nMode: plain\n'), /Resume the work from this handoff/)
  let [g] = h.groups.list()
  assert.equal(g.name, 'Refactor the billing module')
  assert.deepEqual(g.sessionIds, ['a', 's2'])
  assert.equal(h.groups.groupOf('s2').id, g.id)
})

test('groups: a title that does not name the work falls back to the first request, then the project folder', async () => {
  const { deriveGroupName } = await import('../groups.js')
  assert.equal(deriveGroupName({ title: 'PR 42', request: 'Fix flaky login test', cwd: 'C:/proj' }), 'Fix flaky login test')
  assert.equal(deriveGroupName({ title: 'New session', cwd: 'C:/proj' }), 'proj work')
  assert.equal(deriveGroupName({ title: 'ab - after PR 5', request: 'Use the request' }), 'Use the request')
  assert.equal(deriveGroupName({ title: 'Upgrade deps - 2024' }), 'Upgrade deps - 2024')
  assert.equal(deriveGroupName({ title: 'Billing cleanup - 3' }), 'Billing cleanup')
  assert.equal(deriveGroupName({ title: 'Billing cleanup - after PR 5' }), 'Billing cleanup')
})

test('groups: persisted across restarts and one group per session', async () => {
  const h = harness()
  const g = h.groups.ensureGroup('x', 'ws1', { title: 'Alpha work' })
  h.groups.addToGroup(g.id, 'y')
  const again = createGroups(h.dir)
  assert.deepEqual(again.groupOf('y').sessionIds, ['x', 'y'])
  assert.equal(again.list('ws1').length, 1)
  assert.equal(again.list('other').length, 0)
  const g2 = again.ensureGroup('z', 'ws1', { title: 'Beta work' })
  again.addToGroup(g2.id, 'y')
  assert.deepEqual(again.groupOf('x').sessionIds, ['x'])
})

test('groups: the group records the session workspace, and backfills it when it was unknown at creation', async () => {
  const h = harness({ autoResumeHandoff: false })
  h.state.workspace = 'ws-7'
  const p = await startHandover(h, 'Add dark mode to settings')
  writeFileSync(p.pr, '# pr\nMode: plain\n')
  writeFileSync(p.rest, 'NO-REMAINING-WORK\n')
  await h.stop(10_000)
  assert.equal(h.groups.list('ws-7').length, 1)
  const g = h.groups.ensureGroup('late', undefined, { title: 'Late work' })
  assert.equal(g.workspaceId, undefined)
  assert.equal(h.groups.ensureGroup('late', 'ws-9').workspaceId, 'ws-9')
})

test('groups: a follow-up PR created from the "after PR" session reuses the original group', async () => {
  const h = harness({ autoResumeHandoff: false })
  const first = await startHandover(h, 'Add dark mode to settings')
  writeFileSync(first.pr, '# pr\nMode: plain\n')
  writeFileSync(first.rest, '# rest\nMode: sparc\n')
  await h.stop(10_000)
  const [group] = h.groups.list()
  assert.ok(group.sessionIds.includes('s3'))
  assert.equal(h.groups.ensureGroup('s3').id, group.id)
  assert.equal(h.groups.list().length, 1)
})

test('groups: naming skips boilerplate opening lines and the name is only computed when a group is created', async () => {
  const h = harness({ autoResumeHandoff: false })
  h.state.title = 'New session'
  h.state.messages = [{ role: 'user', content: '/modes:sparc\nSession start: do vault things\nAdd retry to the upload client' }]
  let calls = 0
  const origDerive = h.agentRef.session.deriveMessages
  h.agentRef.session.deriveMessages = () => { calls++; return origDerive() }
  await h.prCreated(h.agentRef, '42')
  assert.equal(h.groups.list()[0].name, 'Add retry to the upload client')
  assert.equal(calls, 1)
  // A meaningful title never scans the conversation.
  let scanned = 0
  assert.equal(deriveGroupName({ title: 'Real title', request: () => { scanned++; return 'x' } }), 'Real title')
  assert.equal(scanned, 0)
  let again = 0
  h.groups.ensureGroup('a', undefined, () => { again++; return {} }) // group exists: naming is not evaluated
  assert.equal(again, 0)
})

test('groups: an unreadable groups.json is kept aside instead of being overwritten', async () => {
  const h = harness()
  writeFileSync(h.groups.path, '{not json')
  const traced = []
  const again = createGroups(h.dir, { trace: (l) => traced.push(l) })
  assert.equal(again.list().length, 0)
  assert.equal(existsSync(h.groups.path + '.corrupt'), true)
  assert.match(traced[0], /unreadable/)
  again.ensureGroup('x', 'ws', { title: 'Fresh start' })
  assert.equal(createGroups(h.dir).list().length, 1)
})

test('groups: malformed entries in groups.json are dropped and extra keys are never served', async () => {
  const h = harness()
  writeFileSync(h.groups.path, JSON.stringify({ groups: [{ id: 'g1', name: 'Ok', createdAt: 1, sessionIds: ['a'], secret: 'x' }, { id: 'g2', name: 'Bad' }, { id: 'g3', name: 'Bad2', createdAt: 1, sessionIds: [1] }] }))
  const again = createGroups(h.dir)
  assert.deepEqual(again.list(), [{ id: 'g1', workspaceId: undefined, name: 'Ok', createdAt: 1, sessionIds: ['a'] }])
  assert.equal(again.groupOf('zzz'), undefined)
})

// ---- "Follow-up from handoff" (session menu) ----

function withNote(h, name, body = '# note\nMode: plain\n') {
  const path = join(h.dir, name)
  writeFileSync(path, body)
  h.handoffs.record('a', path)
  return path
}

test('followUp: a session without a handoff note gets 404 and no session is created', async () => {
  const h = harness()
  const out = await h.followUp('a')
  assert.equal(out.status, 404)
  assert.equal(h.calls.create, 0)
})

test('followUp: resumes the LATEST handoff in SPARC mode, numbered title, same group, even with auto-resume off', async () => {
  const h = harness({ autoResumeHandoff: false })
  h.state.title = 'Billing cleanup'
  const group = h.groups.ensureGroup('a', undefined, { title: 'Billing cleanup' })
  withNote(h, 'old-handoff.md')
  const latest = withNote(h, 'new-ph-2-handoff.md', '# note\nMode: plain\n') // the menu always resumes in SPARC
  const prompts = []
  h.setPromptSink(prompts)
  const out = await h.followUp('a')
  assert.deepEqual(out, { status: 200, sessionId: 's2' })
  assert.equal(h.calls.create, 1)
  assert.deepEqual(h.calls.rename, [{ sessionId: 's2', title: 'Billing cleanup - 2' }])
  const text = prompts[0].content[0].text
  assert.match(text, new RegExp('Continue from handoff at ' + latest.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')))
  assert.match(text, /Remain in SPARC mode/)
  assert.deepEqual(h.groups.groupOf('s2').id, group.id)
  assert.deepEqual(h.groups.groupOf('s2').sessionIds, ['a', 's2'])
})

test('followUp: the number increments from a numbered follow-up title', async () => {
  const h = harness()
  h.state.title = 'Billing cleanup - 2'
  withNote(h, 'x-handoff.md')
  await h.followUp('a')
  assert.equal(h.calls.rename[0].title, 'Billing cleanup - 3')
})

test('followUp: a session in no group stays ungrouped (no group is created)', async () => {
  const h = harness()
  h.state.title = 'Solo work'
  withNote(h, 'x-handoff.md')
  const out = await h.followUp('a')
  assert.equal(out.status, 200)
  assert.equal(h.groups.list().length, 0)
})

test('followUp: a second click while the first is running does not create a second session', async () => {
  const h = harness()
  h.state.title = 'feature'
  withNote(h, 'x-handoff.md')
  const [one, two] = await Promise.all([h.followUp('a'), h.followUp('a')])
  assert.deepEqual([one.status, two.status].sort(), [200, 409])
  assert.equal(h.calls.create, 1)
})

test('followUp: a consumed (deleted) note no longer offers a follow-up', async () => {
  const h = harness()
  const path = withNote(h, 'x-handoff.md')
  rmSync(path)
  assert.equal((await h.followUp('a')).status, 404)
})

test('followUp: a failing session create reports an error', async () => {
  const h = harness()
  withNote(h, 'x-handoff.md')
  h.controller.create = async () => { throw new Error('nope') }
  const out = await h.followUp('a')
  assert.equal(out.status, 500)
  assert.match(out.error, /could not/)
})

test('followUp: an unknown session is a 404', async () => {
  const h = harness()
  h.handoffs.record('ghost', withNote(h, 'g-handoff.md'))
  h.controller.resolveAgent = async () => ({ error: 'not found' })
  assert.equal((await h.followUp('ghost')).status, 404)
  assert.equal(h.calls.create, 0)
})

test('followUp: a cap handoff is offered as soon as the note exists, even before the session ends its turn', async () => {
  const h = harness()
  h.state.title = 'feature'
  const [msg] = await h.stepFull(450_000)
  const path = /Write a handoff note NOW to: (.+)/.exec(msg.text)[1]
  assert.equal((await h.followUp('a')).status, 404) // requested, not written yet
  writeFileSync(path, '# note\nMode: plain\n')
  const out = await h.followUp('a')
  assert.equal(out.status, 200)
})

test('followUp: PR hand-over notes are offered once written', async () => {
  const h = harness({ autoResumeHandoff: false })
  const p = await startHandover(h)
  writeFileSync(p.rest, '# rest\nMode: sparc\n')
  assert.equal(h.handoffs.latest('a'), p.rest)
})

test('turn end: a handoff note named in the closing reply is recorded for the session', async () => {
  const h = harness({ autoResumeHandoff: false })
  h.state.title = 'ADO Pipeline'
  const note = join(h.dir, 'ph-4-final-handoff.md')
  writeFileSync(note, '# note\n')
  h.state.messages = [
    { role: 'user', content: 'go' },
    { role: 'assistant', content: [{ type: 'text', text: '**Phase 3 complete.** Handoff written to `' + note + '`. The new session will open.' }] },
  ]
  assert.equal(h.handoffs.latest('a'), undefined)
  await h.stop(10_000)
  assert.equal(h.handoffs.latest('a'), note)
})

// ---- next chunk of work estimated to pass the limit: hand off ahead of the cap ----
async function turn(h, start, end) { const m = await h.step(start); await h.stop(end); return m }

test('hands off at the start of a turn whose estimated growth would pass the cap', async () => {
  const h = harness()
  assert.deepEqual(await turn(h, 100_000, 150_000), [])
  assert.deepEqual(await turn(h, 150_000, 200_000), [])
  assert.deepEqual(await turn(h, 300_000, 360_000), [])
  const out = await h.stepFull(360_000)
  assert.equal(out.length, 1)
  assert.match(out[0].text, /^CONTEXT CAP AHEAD/)
  assert.match(out[0].text, /60k/)
  assert.match(out[0].text, /Write a handoff note NOW/)
  assert.match(out[0].text, /latest request .* not been started/i)
})

test('ahead: asked once per session, only on the first step of a turn', async () => {
  const h = harness()
  await turn(h, 100_000, 150_000); await turn(h, 150_000, 200_000); await turn(h, 300_000, 360_000)
  assert.deepEqual(await h.step(360_000), ['CONTEXT CAP AHEAD'])
  assert.deepEqual(await h.step(365_000), []) // later steps of the same turn
  await h.stop(370_000)
  assert.deepEqual(await h.step(370_000), []) // next turn: already asked
})

test('ahead: re-armed after the context shrinks a lot', async () => {
  const h = harness()
  await turn(h, 100_000, 150_000); await turn(h, 150_000, 200_000); await turn(h, 300_000, 360_000)
  assert.deepEqual(await h.step(360_000), ['CONTEXT CAP AHEAD'])
  await h.stop(100_000)
  for (const [a, b] of [[100_000, 160_000], [160_000, 220_000], [330_000, 340_000]]) await turn(h, a, b)
  assert.deepEqual(await h.step(345_000), ['CONTEXT CAP AHEAD'])
})

test('ahead: not without an estimate, with auto-handoff off, the setting off, or in PR state', async () => {
  let h = harness()
  assert.deepEqual(await h.step(390_000), ['CONTEXT CAP WARNING']) // no finished turns yet: only the normal warning
  for (const extra of [{ autoResumeHandoff: false }, { handoffAhead: false }]) {
    h = harness(extra)
    await turn(h, 100_000, 150_000); await turn(h, 150_000, 200_000); await turn(h, 300_000, 360_000)
    assert.ok(!(await h.step(360_000)).includes('CONTEXT CAP AHEAD'), JSON.stringify(extra))
  }
  h = harness()
  h.state.title = 'PR 12'
  await turn(h, 100_000, 150_000); await turn(h, 150_000, 200_000); await turn(h, 300_000, 360_000)
  assert.ok(!(await h.step(360_000)).includes('CONTEXT CAP AHEAD'))
})

test('ahead: the handoff is spawned like any other once the note exists', async () => {
  const h = harness()
  await turn(h, 100_000, 150_000); await turn(h, 150_000, 200_000); await turn(h, 300_000, 360_000)
  const msg = (await h.stepFull(360_000))[0].text
  const path = /NOW to: (.+)/.exec(msg)[1].trim()
  writeFileSync(path, '# x Handoff\nMode: plain\n')
  await h.stop(365_000)
  assert.equal(h.calls.create, 1)
})

// ---- several PRs from one session (all-4-1): one PR session per PR, one follow-up for all ----

const multiPaths = (msg) => ({
  prs: [...msg.text.matchAll(/PR (\d+) handoff note path: (.+)/g)].map((m) => [m[1], m[2]]),
  rest: /Remaining-work handoff note path: (.+)/.exec(msg.text)[1],
})

async function startMultiHandover(h, ids, title = 'batch') {
  h.state.title = title
  for (const id of ids) await h.prCreated(h.agentRef, id)
  assert.equal(h.steered.length, 0)
  await h.stop(10_000)
  assert.equal(h.steered.length, 1)
  return multiPaths(h.steered[0])
}

test('several PRs: one note per PR plus one remaining-work note are requested once', async () => {
  const h = harness({ autoResumeHandoff: false })
  const p = await startMultiHandover(h, ['42', '43', '44'])
  assert.deepEqual(p.prs.map(([id]) => id), ['42', '43', '44'])
  assert.equal(new Set([...p.prs.map(([, path]) => path), p.rest]).size, 4)
  assert.match(h.steered[0].text, /PR 43 handoff note path/)
  assert.match(h.steered[0].text, /PRs 42, 43, 44/)
})

test('several PRs: the remaining-work note is requested in lean Forward Mode format too', async () => {
  const h = harness({ autoResumeHandoff: false })
  await startMultiHandover(h, ['42', '43'])
  const text = h.steered[0].text
  assert.match(text, /"## Context Carried Forward"/)
  assert.match(text, /"## What's Left"/)
  assert.doesNotMatch(text, /"## Previous Work/)
  assert.doesNotMatch(text, /"## Key Decisions"/)
  assert.doesNotMatch(text, /"## Current State"/)
  assert.match(text, /NO-REMAINING-WORK/)
  assert.match(text, /\(after merge of PR <n>\)/)
})

test('several PRs: one "PR <n>" session per PR, one follow-up session for all PRs, source archived once', async () => {
  const h = harness({ autoResumeHandoff: false })
  const p = await startMultiHandover(h, ['42', '43'])
  for (const [id, path] of p.prs) writeFileSync(path, `# PR ${id}\nMode: plain\n`)
  writeFileSync(p.rest, '# rest\nMode: sparc\n')
  const prompts = []
  h.setPromptSink(prompts)
  await h.stop(10_000)
  await h.settled()
  assert.equal(h.calls.create, 3)
  assert.deepEqual(h.calls.rename.map((r) => r.title), ['PR 42', 'PR 43', 'batch - after PR 42, 43'])
  const texts = prompts.map((r) => r.content[0].text)
  assert.match(texts[0], /^PR-POLL: 42$/m)
  assert.match(texts[1], /^PR-POLL: 43$/m)
  assert.doesNotMatch(texts[2], /PR-POLL/)
  assert.match(texts[2], /PRs 42, 43/)
  assert.match(texts[2], /echo PR-WAIT: 42; echo PR-WAIT: 43/)
  assert.equal(h.archives.length, 1)
  await h.stop(10_000)
  assert.equal(h.calls.create, 3)
})

test('several PRs: a PR whose note is missing still gets a session from a fallback note', async () => {
  const h = harness({ autoResumeHandoff: false })
  const p = await startMultiHandover(h, ['42', '43'])
  writeFileSync(p.prs[0][1], '# PR 42\nMode: plain\n')
  writeFileSync(p.rest, 'NO-REMAINING-WORK\n')
  await h.stop(10_000) // reminder for PR 43
  assert.equal(h.steered.length, 2)
  const prompts = []
  h.setPromptSink(prompts)
  await h.stop(10_000)
  assert.equal(h.calls.create, 2)
  assert.equal(existsSync(p.prs[1][1]), true)
  assert.match(prompts[1].content[0].text, /^PR-POLL: 43$/m)
})

test('several PRs: a PR created after the notes were requested is not added', async () => {
  const h = harness({ autoResumeHandoff: false })
  await startMultiHandover(h, ['42'])
  await h.prCreated(h.agentRef, '43')
  assert.doesNotMatch(h.steered[0].text, /\b43\b/) // whole number only: the note paths carry a HHMM timestamp that may end in 43
})

// ---- ticket sessions: "Fix: <ticket title> - <number>" ----

test('prCreated: a ticket session gets "PR 42 - Fix: ... - 12345" for the PR session and "<title> - after PR 42" for the follow-up', async () => {
  const h = harness({ autoResumeHandoff: false })
  const p = await startHandover(h, 'Fix: Login redirect loops - 12345')
  writeFileSync(p.pr, '# pr\nMode: plain\n')
  writeFileSync(p.rest, '# rest\nMode: sparc\n')
  h.setPromptSink([])
  await h.stop(10_000)
  assert.deepEqual(h.calls.rename, [{ sessionId: 's2', title: 'PR 42 - Fix: Login redirect loops - 12345' }, { sessionId: 's3', title: 'Fix: Login redirect loops - 12345 - after PR 42' }])
})

// ---- the handoff session is archived once its new session(s) exist, and the new session's prompt names it ----
const PREV = /Previous session \(archived after this handoff; open it from the archived sessions if you need it\): "(.*)" \(session id (.+)\)$/

test('archive: a cap handoff archives the old session after the new one is created and prompted, and the prompt ends with the previous-session line', async () => {
  const h = harness()
  h.state.title = 'feature work'
  const [msg] = await h.stepFull(450_000)
  writeFileSync(/Write a handoff note NOW to: (.+)/.exec(msg.text)[1], '# note\nMode: plain\n')
  const prompts = []
  h.setPromptSink(prompts)
  await h.stop(450_000)
  await h.settled()
  assert.equal(h.calls.create, 1)
  assert.deepEqual(h.archives, [['a', { stopActivity: true }]])
  const lines = prompts[0].content[0].text.trimEnd().split('\n')
  assert.deepEqual(PREV.exec(lines.at(-1)).slice(1), ['feature work', 'a'])
})

test('archive: not before the spawn has finished (the archive is a later step, never part of the hook)', async () => {
  const h = harness()
  h.state.title = 'feature'
  const [msg] = await h.stepFull(450_000)
  writeFileSync(/Write a handoff note NOW to: (.+)/.exec(msg.text)[1], '# note\nMode: plain\n')
  await h.stop(450_000)
  assert.equal(h.archives.length, 0, 'delayed: nothing archived inside the hook')
  await h.settled()
  assert.equal(h.archives.length, 1)
})

test('archive: setting off -> nothing archived and the line says nothing about archiving', async () => {
  const h = harness({ archiveAfterHandoff: false })
  h.state.title = 'feature'
  const [msg] = await h.stepFull(450_000)
  writeFileSync(/Write a handoff note NOW to: (.+)/.exec(msg.text)[1], '# note\nMode: plain\n')
  const prompts = []
  h.setPromptSink(prompts)
  await h.stop(450_000)
  await h.settled()
  assert.equal(h.archives.length, 0)
  const last = prompts[0].content[0].text.trimEnd().split('\n').at(-1)
  assert.match(last, /^Previous session: "feature" \(session id a\)$/)
})

test('archive: a PR hand-over archives once, after BOTH the PR session and the after-PR session exist', async () => {
  const h = harness({ autoResumeHandoff: false })
  h.state.title = 'feature'
  const p = await startHandover(h)
  writeFileSync(p.pr, '# pr\nMode: plain\n')
  writeFileSync(p.rest, '# rest\nMode: sparc\n')
  const prompts = []
  h.setPromptSink(prompts)
  await h.stop(10_000)
  await h.settled()
  assert.equal(h.calls.create, 2)
  assert.deepEqual(h.archives, [['a', { stopActivity: true }]])
  for (const r of prompts) assert.ok(PREV.test(r.content[0].text.trimEnd().split('\n').at(-1)))
  assert.match(prompts[0].content[0].text, /^PR-POLL: 42$/m)
})

test('archive: a PR hand-over with no remaining work archives after the PR session alone', async () => {
  const h = harness()
  const p = await startHandover(h)
  writeFileSync(p.pr, '# pr\n')
  writeFileSync(p.rest, 'NO-REMAINING-WORK\n')
  await h.stop(10_000)
  await h.settled()
  assert.equal(h.calls.create, 1)
  assert.equal(h.archives.length, 1)
})

test('archive: a PR hand-over where the second session cannot be created does not archive', async () => {
  const h = harness()
  const p = await startHandover(h)
  writeFileSync(p.pr, '# pr\n')
  writeFileSync(p.rest, '# rest\nMode: sparc\n')
  const create = h.controller.create
  let n = 0
  h.controller.create = async (...a) => { if (++n === 2) throw new Error('no second session'); return create(...a) }
  await h.stop(10_000)
  await h.settled()
  assert.equal(h.archives.length, 0)
})

test('archive: the menu follow-up archives the source session too', async () => {
  const h = harness()
  h.state.title = 'feature'
  const [msg] = await h.stepFull(450_000)
  writeFileSync(/Write a handoff note NOW to: (.+)/.exec(msg.text)[1], '# note\nMode: plain\n')
  const prompts = []
  h.setPromptSink(prompts)
  assert.equal((await h.followUp('a')).status, 200)
  await h.settled()
  assert.deepEqual(h.archives, [['a', { stopActivity: true }]])
  assert.ok(PREV.test(prompts[0].content[0].text.trimEnd().split('\n').at(-1)))
})

test('archive: a failed spawn archives nothing', async () => {
  const h = harness()
  h.state.title = 'feature'
  const [msg] = await h.stepFull(450_000)
  writeFileSync(/Write a handoff note NOW to: (.+)/.exec(msg.text)[1], '# note\nMode: plain\n')
  h.controller.create = async () => { throw new Error('no session') }
  await h.stop(450_000)
  await h.settled()
  assert.equal(h.archives.length, 0)
})

test('archive: a failing archive never throws and a registry without archiveSession is tolerated', async () => {
  for (const extra of [{ archiveFails: true }, { noArchive: true }]) {
    const h = harness(extra)
    h.state.title = 'feature'
    const [msg] = await h.stepFull(450_000)
    writeFileSync(/Write a handoff note NOW to: (.+)/.exec(msg.text)[1], '# note\nMode: plain\n')
    await h.stop(450_000)
    await h.settled()
    assert.equal(h.calls.create, 1)
  }
})

test('archive: the setting is a validated boolean, on by default', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cap-'))
  const settings = createSettings(dir, {})
  assert.equal(settings.get().archiveAfterHandoff, true)
  assert.throws(() => settings.set({ archiveAfterHandoff: 'yes' }))
  assert.equal(settings.set({ archiveAfterHandoff: false }).archiveAfterHandoff, false)
})

test('archive: a source session that polls a still-open PR is not archived, and the reason is traced', async () => {
  const asked = []
  const h = harness({ archiveGuard: async (id) => { asked.push(id); return { protected: true, prId: '5', status: 'active' } } })
  h.state.title = 'feature'
  const [msg] = await h.stepFull(450_000)
  writeFileSync(/Write a handoff note NOW to: (.+)/.exec(msg.text)[1], '# note\nMode: plain\n')
  await h.stop(450_000)
  await h.settled()
  assert.equal(h.calls.create, 1, 'the new session is still spawned')
  assert.deepEqual(asked, ['a'])
  assert.deepEqual(h.archives, [])
  assert.match(readFileSync(join(h.dir, 'spawn.log'), 'utf8'), /not archived a after its handoff: PR 5 is still open/)
})

test('archive: a source session that is not protected, or whose guard throws, is handled safely', async () => {
  const free = harness({ archiveGuard: async () => ({ protected: false }) })
  free.state.title = 'feature'
  const [msg] = await free.stepFull(450_000)
  writeFileSync(/Write a handoff note NOW to: (.+)/.exec(msg.text)[1], '# note\nMode: plain\n')
  await free.stop(450_000)
  await free.settled()
  assert.deepEqual(free.archives, [['a', { stopActivity: true }]])
  const broken = harness({ archiveGuard: async () => { throw new Error('guard broke') } })
  broken.state.title = 'feature'
  const [msg2] = await broken.stepFull(450_000)
  writeFileSync(/Write a handoff note NOW to: (.+)/.exec(msg2.text)[1], '# note\nMode: plain\n')
  await broken.stop(450_000)
  await broken.settled()
  assert.equal(broken.calls.create, 1)
  assert.deepEqual(broken.archives, [], 'an unreadable verdict keeps the session')
})

// ---- a session handing over a just-created PR must not be archived (it is neither polling nor titled "PR <n>" yet) ----

test('handingOver: names the PR from the moment it is created until its sessions exist', async () => {
  const h = harness()
  assert.equal(h.handingOver('a'), undefined)
  h.state.title = 'feature'
  await h.prCreated(h.agentRef, '42')
  assert.equal(h.handingOver('a'), '42', 'right after the PR was created, before the turn ends')
  assert.equal(h.handingOver('other'), undefined)
  await h.stop(10_000) // notes requested
  assert.equal(h.handingOver('a'), '42', 'still handing over while the notes are written')
  const p = pathsOf(h.steered[0])
  writeFileSync(p.pr, '# pr\n')
  writeFileSync(p.rest, 'NO-REMAINING-WORK\n')
  await h.stop(10_000) // sessions spawned
  assert.equal(h.handingOver('a'), undefined, 'the hand-over is over')
})

test('handingOver: a stale entry (session gone before the notes pass) expires after an hour, so it cannot block archiving forever', async () => {
  const realNow = Date.now
  let now = 1_000_000
  Date.now = () => now
  try {
    const h = harness()
    await h.prCreated(h.agentRef, '42')
    assert.equal(h.handingOver('a'), '42')
    now += 59 * 60_000
    assert.equal(h.handingOver('a'), '42', 'still within the hour')
    now += 2 * 60_000
    assert.equal(h.handingOver('a'), undefined, 'older than an hour: ignored')
  } finally { Date.now = realNow }
})

test('handingOver: the hour counts from the last hand-over step, not from the PR creation (a long turn keeps its protection)', async () => {
  const realNow = Date.now
  let now = 1_000_000
  Date.now = () => now
  try {
    const h = harness()
    h.state.title = 'feature'
    await h.prCreated(h.agentRef, '42')
    now += 90 * 60_000 // the rest of the PR skill ran for 90 minutes
    await h.stop(10_000) // notes requested
    assert.equal(h.handingOver('a'), '42', 'asking for the notes restarts the hour')
    now += 30 * 60_000
    assert.equal(h.handingOver('a'), '42')
    await h.stop(10_000) // reminder (notes still missing)
    now += 59 * 60_000
    assert.equal(h.handingOver('a'), '42', 'the reminder restarted it again')
  } finally { Date.now = realNow }
})

test('handingOver: a second PR joining the hand-over restarts the hour', async () => {
  const realNow = Date.now
  let now = 1_000_000
  Date.now = () => now
  try {
    const h = harness()
    h.state.title = 'feature'
    await h.prCreated(h.agentRef, '42')
    now += 50 * 60_000
    await h.prCreated(h.agentRef, '43')
    now += 50 * 60_000
    assert.equal(h.handingOver('a'), '42', '100 minutes after the first PR, 50 after the second')
  } finally { Date.now = realNow }
})

test('handingOver: crossing the cap mid-turn after a PR was created gives no cap handoff and keeps the PR hand-over', async () => {
  const h = harness()
  h.state.title = 'feature'
  await h.prCreated(h.agentRef, '42')
  assert.equal(h.handingOver('a'), '42')
  assert.deepEqual(await h.step(400_000), [], 'the PR notes + "after PR" session carry the continuation')
  assert.equal(h.handingOver('a'), '42', 'the PR job survives')
})

test('a stale PR hand-over (older than an hour) no longer suppresses the cap handoff', async () => {
  const realNow = Date.now
  let now = 1_000_000
  Date.now = () => now
  try {
    const h = harness()
    h.state.title = 'feature'
    await h.prCreated(h.agentRef, '42')
    now += 61 * 60_000
    assert.deepEqual(await h.step(400_000), ['CONTEXT CAP REACHED'])
  } finally { Date.now = realNow }
})

test('PR created while over the cap: turn end requests the PR notes only, then spawns "PR 42" and "after PR 42" (no plain continuation)', async () => {
  const h = harness()
  h.state.title = 'feature'
  await h.prCreated(h.agentRef, '42')
  await h.stop(400_000)
  assert.equal(h.steered.length, 1, 'only the PR hand-over instruction, no cap handoff on top')
  assert.match(h.steered[0].text, /PR 42 WAS JUST CREATED/)
  assert.doesNotMatch(h.steered[0].text, /CONTEXT CAP REACHED/)
  const p = pathsOf(h.steered[0])
  writeFileSync(p.pr, '# pr\nMode: plain\n')
  writeFileSync(p.rest, '# rest\nMode: sparc\n')
  await h.stop(400_000)
  assert.equal(h.steered.length, 1)
  assert.equal(h.calls.create, 2)
  assert.deepEqual(h.calls.rename, [{ sessionId: 's2', title: 'PR 42' }, { sessionId: 's3', title: 'feature - after PR 42' }])
  assert.equal(h.handingOver('a'), undefined, 'hand-over ends once the sessions exist')
})

test('PR created after the cap handoff was already requested: the PR hand-over still runs', async () => {
  const h = harness()
  h.state.title = 'feature'
  await h.step(450_000) // cap handoff instructed first
  await h.prCreated(h.agentRef, '42')
  assert.equal(h.handingOver('a'), '42')
  await h.stop(450_000)
  assert.equal(h.steered.length, 1)
  assert.match(h.steered[0].text, /PR 42 WAS JUST CREATED/)
})

test('handingOver: a disposed session drops its hand-over entry at once', async () => {
  const h = harness()
  h.state.title = 'feature'
  await h.prCreated(h.agentRef, '42')
  assert.equal(h.handingOver('a'), '42')
  await h.handlers['agent/disposed']({ agent: h.agentRef })
  assert.equal(h.handingOver('a'), undefined)
})

test('handingOver: a disposed payload that carries only an id drops the entry too', async () => {
  const h = harness()
  h.state.title = 'feature'
  await h.prCreated(h.agentRef, '42')
  assert.equal(h.handingOver('a'), '42')
  await h.handlers['agent/disposed']({ id: 'a' })
  assert.equal(h.handingOver('a'), undefined)
})

test('handingOver + withHandover wired like index.js: the session is protected during the hand-over and archived after it (the entry is cleared before the delayed guard check)', async () => {
  let ref
  const guard = withHandover({ check: async () => ({ protected: false }) }, { handoverOf: (id) => ref.handingOver(id) })
  const h = harness({ archiveGuard: (id) => guard.check(id) })
  ref = h
  const p = await startHandover(h)
  assert.deepEqual(await guard.check('a'), { protected: true, prId: '42', status: 'handover' }, 'protected while the notes are written')
  writeFileSync(p.pr, '# pr\n')
  writeFileSync(p.rest, 'NO-REMAINING-WORK\n')
  await h.stop(10_000) // sessions spawned, archive scheduled
  await h.settled()
  assert.deepEqual(h.archives, [['a', { stopActivity: true }]], 'the hand-over does not block its own archive')
})

test('handingOver: a failed hand-over (fallback note path) also ends', async () => {
  const h = harness()
  await startHandover(h)
  await h.stop(10_000) // reminder
  assert.equal(h.handingOver('a'), '42')
  await h.stop(10_000) // fallback, spawn
  assert.equal(h.handingOver('a'), undefined)
})


test('prCreated: the remaining-work note is requested in lean Forward Mode format (no Previous Work, Key Decisions or Current State)', async () => {
  const h = harness({ autoResumeHandoff: false })
  await startHandover(h)
  const text = h.steered[0].text
  assert.match(text, /"## Context Carried Forward"/)
  assert.match(text, /"## What's Left"/)
  assert.doesNotMatch(text, /"## Previous Work/)
  assert.doesNotMatch(text, /"## Key Decisions"/)
  assert.doesNotMatch(text, /"## Current State"/)
  assert.match(text, /Worktree: none \(the resuming session creates its own from origin\/develop\)/)
  assert.match(text, /NO-REMAINING-WORK/)
  assert.match(text, /\(after merge\)/)
})
