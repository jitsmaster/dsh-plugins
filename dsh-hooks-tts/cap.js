/**
 * Context cap: when a session's context grows past `contextCapTokens` (default
 * 400k), the next step is entered with an instruction to stop the current work
 * and write a handoff note immediately. Checked before every step
 * (agent/pre-step) and again when a turn is about to close (agent/turn-stopping),
 * so the agent never keeps working past the cap.
 */
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'

import { isPrSession, PR_TITLE, TICKET_TITLE, prTitleFor } from './pr.js'
import { firstRequest, afterPrTitle } from './groups.js'
import { recordSpawn } from './spawned.js'
import { stripHold } from './hold.js'
import { createGrowthTracker, effectiveLimit, handOffAhead } from './forecast.js'
import { loadLean, SPARC_INLINED_NOTE } from './lean-lookup.js'
const DEFAULT_HANDOFF_DIR = join(homedir(), '.dsh', 'handoffs')

export function contextWindow(ctx, agent) {
  try { return ctx.get('sessionProjections')?.snapshot(agent.session, ['contextPressure'])?.values?.contextPressure?.contextWindow } catch { return undefined }
}

export function contextTokens(ctx, agent) {
  try {
    const view = ctx.get('sessionProjections')?.snapshot(agent.session, ['contextPressure'])?.values?.contextPressure
    return view?.projectedTokens ?? view?.pressureTokens
  } catch {
    return undefined
  }
}

function handoffPath(dir, agent) {
  const cwd = agent.session?.header?.cwd ?? ''
  const project = cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? 'session'
  const d = new Date()
  const p = n => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`
  return join(dir, `${project}-${stamp}-handoff.md`)
}

/** True when the session loaded the modes:sparc skill text (its content block carries this marker). */
function ranSparc(agent) {
  try { return /Boomerang Commander Mode|modes:sparc skill content/.test(JSON.stringify(agent.session.snapshotEvents())) } catch { return false }
}

/** A resumed session that hits the cap within this long counts as a "short" session. */
const SHORT_SESSION_MS = 20 * 60 * 1000
/** This many consecutive short resumed sessions switch the next handoff to forward mode. */
const SHORT_STREAK_FOR_FORWARD = 3

function instruction(tokens, cap, path, forward, previousNote, prLines = [], headline) {
  const k = n => `${Math.round(n / 1000)}k`
  const sections = forward
    ? [
      'FORWARD MODE: the last several sessions each hit the cap within 20 minutes, so keep this handoff lean (the modes:sparc "Forward Mode" format). Do NOT write Previous Work, Key Decisions or a narrative Current State.',
      'Use exactly these sections: "# <short title> Handoff", "## Context Carried Forward", "## What\'s Left" (numbered, concrete next actions), and "## Open Questions" only if something still blocks execution.',
      `"## Context Carried Forward" starts with the line "Worktree: <absolute path> · branch <branch>" (the directory your commands and edits actually run in; verify with \`git rev-parse --show-toplevel\`, \`git branch --show-current\` and \`git worktree list\`; if no linked worktree is used write "Worktree: none (main checkout <path>, branch <branch>)"), then "Supersedes: ${previousNote ?? 'none'}" (history lives there and in git log, not repeated), then only facts the next session cannot re-derive from the code or git log (tokens, env quirks, transient blockers, anomalies in git status/log).`,
      'Also tell the user in your final reply that sessions are hitting the cap quickly and the context cap may be too low or the resume too heavy.',
    ]
    : [
      'Use exactly these sections: "# <short title> Handoff", "## Previous Work (summary only)", "## Key Decisions", "## Current State" (branch, repo/worktree, commits, uncommitted changes, running processes), "## What\'s Left" (numbered, concrete next actions), "## Open Questions".',
      'In "## Current State" the FIRST line must be "Worktree: <absolute path> · branch <branch>": the directory your commands and edits actually run in (may differ from the session launch directory, e.g. a .claude/worktrees/<name> checkout). Verify with `git rev-parse --show-toplevel`, `git branch --show-current` and `git worktree list`; if no linked worktree is used write "Worktree: none (main checkout <path>, branch <branch>)". The resuming session continues in exactly that worktree.',
    ]
  return [
    headline ?? `CONTEXT CAP REACHED: this session's context is ${k(tokens)} tokens, over the ${k(cap)} limit.`,
    'Stop the current work immediately — do not start or continue any task, tool exploration, or edit beyond what the handoff needs.',
    `Write a handoff note NOW to: ${path}`,
    'Directly under the title put one line: "Mode: sparc" if this session is running under the modes:sparc / sparcr skill (SPARC mode), otherwise "Mode: plain". The resuming session uses this line to decide whether to continue in SPARC mode.',
    ...sections,
    ...(prLines.length ? ['In "## Current State" include these lines verbatim (each on its own line) so a resuming session can re-register the PR comment poll:', ...prLines] : []),
    'Be specific (file paths, commands, ids) so a fresh session can resume without this conversation. Create the folder if it is missing.',
    'After the file is written, reply with the file path and a two-line summary, then stop. A new session should pick the work up from the note.',
  ].join('\n')
}

const kTokens = n => `${Math.round(n / 1000)}k`

/** Headline for a handoff requested ahead of the cap: the next chunk of work would not fit. */
function aheadHeadline(tokens, estimate, limit) {
  return [
    `CONTEXT CAP AHEAD: this session's context is ${kTokens(tokens)} tokens and the next chunk of work is estimated at ~${kTokens(estimate)} tokens (the largest of the last few turns), which would not fit in the ${kTokens(limit - tokens)} left before the ${kTokens(limit)} limit.`,
    "The user's latest request has not been started: do not start it. Copy it verbatim into the handoff note's \"What's Left\" as the first item, so the new session picks it up.",
  ].join('\n')
}

/** Heads-up before the cap, with auto-handoff ON: the agent will stop and hand off at the cap. */
function warning(tokens, cap, pct) {
  return [
    `CONTEXT CAP WARNING: this session's context is ${kTokens(tokens)} tokens, ${pct}% of the way to the ${kTokens(cap)} handoff limit.`,
    `In your next reply, tell the user plainly that the session is nearing the limit and that at ${kTokens(cap)} you will stop, write a handoff note and a new session will open automatically to continue it.`,
    'Suggest they wrap up or redirect now if they want a clean stopping point. Finish the current step cleanly; do not start large new tasks. Do not write the handoff note yet.',
  ].join('\n')
}

/** Notice with auto-handoff OFF: nothing will stop or hand off on its own, so only inform the user. */
function notice(tokens, cap, over, prState = false, prLines = []) {
  // A session in PR state is never handed off, whatever the global setting says.
  const why = prState ? 'This session is in PR state (titled "PR <n>"), so it is never handed off automatically' : 'Automatic handoff is OFF'
  return [
    over
      ? `CONTEXT NOTICE: this session's context is ${kTokens(tokens)} tokens, over the ${kTokens(cap)} cap. ${why}, so you will NOT be stopped: the session continues past the cap and no new session opens.`
      : `CONTEXT NOTICE: this session's context is ${kTokens(tokens)} tokens, nearing the ${kTokens(cap)} cap. ${why}, so you will NOT be stopped when it is reached: the session continues past the cap and no new session opens.`,
    'In your next reply, tell the user briefly that you will keep working past the cap, and recommend handing off (compacting the conversation or starting a new session) as soon as it is convenient. Never say or imply that the session will stop at the cap. Do not write a handoff note unless the user asks, and continue the current work normally.',
    ...(prLines.length ? ['If you do write a handoff note yourself, include these lines verbatim so a resuming session can re-register the PR comment poll:', ...prLines] : []),
  ].join('\n')
}

/** Title of a continuation session: "x" -> "x - 2", "x - 2" / "x -2" -> "x - 3"; a PR title gets a prefix instead. */
export function continuationTitle(old) {
  old = stripHold(old)
  const m = /^(.*?)\s*-\s*(\d+)$/.exec(old)
  // A numbered "PR 12 - 2" would itself be PR-titled (never respawned, polled), so prefix instead.
  if (PR_TITLE.test(old)) return `Continue ${old}`
  // "Fix: <ticket title> - 12345": the ticket number is not a counter, so the first continuation adds one (" - 2").
  const ticket = TICKET_TITLE.exec(old)
  if (ticket) return `${ticket[1]} - ${ticket[2] ? Number(ticket[2]) + 1 : 2}`
  return m ? `${m[1]} - ${Number(m[2]) + 1}` : `${old} - 2`
}

export function installContextCap(ctx, config, { skip, makeMessage, settings, prHandoff, groups, waitForPr, handoffs, archiveGuard, onHandedOver }) {
  const dir = config.handoffDir ?? DEFAULT_HANDOFF_DIR
  const instructed = new Set()
  const warned = new Set()
  /** agent.id -> { path, cwd } for handoffs requested but not yet picked up by a new session. */
  const pending = new Map()
  /** Resumed session id -> { startedAt, streak, note }: streak = consecutive short sessions before it; note = the handoff it resumed from. */
  const resumed = new Map()
  let lastCap
  /** Diagnostic trail for the auto-resume flow: <stateDir>/spawn.log. */
  const trace = (line) => {
    try { appendFileSync(join(dirname(settings.path), 'spawn.log'), `${new Date().toISOString()} ${line}\n`) } catch { /* best effort */ }
  }

  const growth = createGrowthTracker()
  /** agent.id -> context tokens when the early (next chunk) handoff was requested; cleared when the context shrinks a lot. */
  const aheadAsked = new Map()
  const turnOpen = new Set()

  /** Record the handoff request for this session and build the instruction message. */
  const requestHandoff = (agent, tokens, cap, prLines, headline) => {
    instructed.add(agent.id)
    const path = handoffPath(dir, agent)
    // Short-session streak: only a session that was itself spawned from a handoff can count; its
    // age is time since the spawn. Under 20 min extends the streak, otherwise it resets.
    const origin = resumed.get(agent.id)
    const ageMs = origin ? Date.now() - origin.startedAt : undefined
    const streak = origin && ageMs < SHORT_SESSION_MS ? origin.streak + 1 : 0
    const forward = streak >= SHORT_STREAK_FOR_FORWARD
    // A cap handoff replaces a pending PR hand-over job (handleHandover never runs for it): that hand-over is over, so its entry must not veto the archive after this handoff.
    // prHandovers keeps the id on purpose: a second PR created after this cap handoff is not protected (as before), because the PR job is gone and nothing re-arms the entry.
    const replacedPrJob = Boolean(pending.get(agent.id)?.prId)
    if (replacedPrJob) handingOverPrs.delete(String(agent.id))
    pending.set(agent.id, { path, cwd: agent.session?.header?.cwd, streak })
    if (replacedPrJob) savePending()
    handoffs?.record(agent.id, path) // offered by the session menu once the note exists
    ctx.logger.warn(`hooks-tts: context ${tokens} ${headline ? 'is close to' : 'exceeds'} cap ${cap}; requesting handoff`)
    trace(`handoff requested for ${agent.id} (${tokens}/${cap}) -> ${path}; session age ${ageMs === undefined ? 'n/a (not a resumed session)' : `${Math.round(ageMs / 60000)}min`}, short streak ${streak}, mode ${forward ? 'FORWARD' : 'normal'}`)
    return makeMessage(instruction(tokens, cap, path, forward, origin?.note, prLines, headline))
  }

  /**
   * The message to add for this agent, or undefined. With auto-handoff on: a heads-up near the cap, then the
   * stop-and-write-a-handoff instruction over it. With auto-handoff off: only informational notices, never an
   * instruction to stop or write a note. `allowWarn` is false when a turn is stopping (a steer would restart it).
   */
  const check = (agent, allowWarn = true, turnStart = false) => {
    if (skip(agent)) return undefined
    // A pending PR hand-over already carries the continuation (PR notes + "after PR" session): a cap handoff would replace that job.
    if (isHandingOver(agent)) return undefined
    // Read the live setting on every check, so a change applies from the very next step.
    const cap = settings.get().contextCapTokens
    if (cap !== lastCap) { lastCap = cap; instructed.clear(); warned.clear() } // a changed cap re-arms every session
    if (!cap) return undefined // 0 = disabled
    const tokens = contextTokens(ctx, agent)
    if (tokens === undefined) return undefined
    // A session titled "PR <n>" is never handed off or respawned; the global setting itself is left alone.
    const prState = isPrSession(ctx, agent)
    const prLines = prHandoff?.(agent) ?? []
    const autoResume = settings.get().autoResumeHandoff && !prState
    const warnPct = settings.get().warnPercent
    const warnAt = warnPct ? cap * warnPct / 100 : undefined
    // Re-arm once context drops well below the cap or the warning point (compaction, a new baseline).
    if (tokens < cap * 0.9) instructed.delete(agent.id)
    if (warnAt === undefined || tokens < warnAt * 0.9) warned.delete(agent.id)
    const askedAt = aheadAsked.get(agent.id)
    if (askedAt !== undefined && tokens < askedAt * 0.5) aheadAsked.delete(agent.id)
    if (tokens < cap) {
      // The next chunk of work (a turn about to start) is estimated to pass the limit: hand off now, at a clean boundary.
      if (turnStart && autoResume && settings.get().handoffAhead !== false && !aheadAsked.has(agent.id)) {
        const estimate = growth.estimate(agent.id)
        const limit = effectiveLimit(cap, contextWindow(ctx, agent))
        if (handOffAhead({ tokens, limit, estimate })) {
          aheadAsked.set(agent.id, tokens)
          warned.add(agent.id) // this message says more than the plain warning would
          trace(`next chunk ~${estimate} would pass ${limit} from ${tokens} for ${agent.id}`)
          return requestHandoff(agent, tokens, cap, prLines, aheadHeadline(tokens, estimate, limit))
        }
      }
      // Once per session, only when entering a step.
      if (allowWarn && warnAt !== undefined && tokens >= warnAt && !warned.has(agent.id)) {
        warned.add(agent.id)
        trace(`cap warning for ${agent.id} (${tokens}/${cap}, autoResume ${autoResume})`)
        return makeMessage(autoResume ? warning(tokens, cap, Math.round(tokens / cap * 100)) : notice(tokens, cap, false, prState, prLines))
      }
      return undefined
    }
    if (instructed.has(agent.id)) return undefined
    if (!autoResume) {
      // Auto-handoff is off: tell the user once that the cap is passed, but never stop the agent or request a note.
      if (!allowWarn) return undefined
      instructed.add(agent.id)
      trace(`over cap, auto-handoff off: notice only for ${agent.id} (${tokens}/${cap})`)
      return makeMessage(notice(tokens, cap, true, prState, prLines))
    }
    return requestHandoff(agent, tokens, cap, prLines)
  }

  const fullAccessChecked = new Set()
  const PERMISSION_EVENT_TYPES = new Set(['permission/preset', 'sandbox/mode', 'approval/policy'])

  /**
   * "Always allow full access": start NEW sessions at full access / never ask. Runs once per session
   * and only while the session has no finished turn and no permission change beyond the initial pin,
   * so a mode the user picks later (or an existing/resumed session) is never reset.
   */
  function enforceFullAccess(agent) {
    if (!settings.get().alwaysFullAccess) return
    if (fullAccessChecked.has(agent.id)) return
    fullAccessChecked.add(agent.id)
    try {
      const session = agent.session
      const events = session.snapshotEvents()
      if (events.some((e) => e.type === 'turn/end')) return
      const permissionEvents = events.filter((e) => PERMISSION_EVENT_TYPES.has(e.type))
      const perType = (type) => permissionEvents.filter((e) => e.type === type).length
      if ([...PERMISSION_EVENT_TYPES].some((type) => perType(type) > 1)) return
      const last = (type) => events.findLast((e) => e.type === type)?.data
      if (last('permission/preset')?.preset !== 'danger-full-access') session.append('permission/preset', { preset: 'danger-full-access' })
      if (last('sandbox/mode')?.mode !== 'danger-full-access') session.append('sandbox/mode', { mode: 'danger-full-access' })
      if (last('approval/policy')?.policy !== 'never') session.append('approval/policy', { policy: 'never' })
    } catch (error) { trace(`full access enforce failed: ${error?.stack ?? error}`) }
  }

  ctx.on('agent/pre-step', async ({ agent }, next) => {
    enforceFullAccess(agent)
    const downstream = await next()
    if (downstream.kind !== 'enter') return downstream
    // The first step after a turn ended is the start of a new chunk of work.
    const turnStart = !turnOpen.has(agent.id)
    if (turnStart && !skip(agent)) {
      turnOpen.add(agent.id)
      const tokens = contextTokens(ctx, agent)
      if (tokens !== undefined) growth.turnStart(agent.id, tokens)
    }
    const message = check(agent, true, turnStart)
    return message ? { ...downstream, messages: [...downstream.messages, message] } : downstream
  })

  /**
   * Build the first prompt of the resumed session. The handoff's "Mode:" line decides:
   * sparc -> the sparcr flow (the note is already the chosen handoff, so go straight to
   * modes:sparc "Resuming from a Handoff"), with the modes:sparc command text inlined because
   * DSH exposes no Skill for it; plain -> a simple resume instruction.
   */
  function resumePrompt(path, fromPr = false, prId, sourceSparc = false, forceMode) {
    let note = ''
    try { note = readFileSync(path, 'utf8') } catch { /* fall through to plain */ }
    // An explicit "Mode:" line in the note decides; without one, follow the source session (SPARC in, SPARC out).
    const modeLine = /^\s*mode\s*:\s*(sparc|plain)\b/im.exec(note)?.[1]?.toLowerCase()
    const sparc = forceMode ? forceMode === 'sparc' : modeLine ? modeLine === 'sparc' : sourceSparc
    // The note's PR-POLL line is repeated on its own line; the PR poller re-registers from it (pr.js).
    // Not for a spawn out of a merged PR: that session must not re-enter PR state.
    // A hand-over after PR creation always starts the poll in the new session.
    const prMarker = prId ? `PR-POLL: ${prId}` : fromPr ? undefined : /^PR-POLL:.*$/m.exec(note)?.[0]
    const withMarker = (value) => (prMarker ? `${value}\n${prMarker.trim()}` : value)
    if (!sparc) {
      return { sparc: false, value: withMarker(`Resume the work from this handoff note. Read it first, then continue with its "What's Left" items. First read the "Worktree:" line (in "Current State", or "Context Carried Forward" in a forward-mode note) and run every command and edit in that absolute path (use it as workdir; do not create a new worktree). Keep the same worktree in any further handoff:\n${path}`) }
    }
    const file = config.sparcCommandPath ?? join(homedir(), '.claude', 'commands', 'modes', 'sparc.md')
    let body = ''
    try { body = readFileSync(file, 'utf8').replace(/^---[\s\S]*?\n---\s*/, '') } catch (error) { trace(`could not read ${file}: ${error}`) }
    // DSH-lean text: drops the "(not in DSH" sections a DSH session never uses (shared script, bundled fallback; sparcLean:false keeps the full text).
    if (body && config.sparcLean !== false) {
      try { body = loadLean({ explicit: config.sparcLeanScript, log: trace }).leanSparc(body) || body } catch (error) { trace(`lean sparc failed: ${error}`) }
    }
    const head = [
      `Continue from handoff at ${path}.`,
      'This is the /sparcr flow: the user already selected this handoff, so treat it as the answer to Step -1 and go directly to the "Resuming from a Handoff" steps of modes:sparc below (skip the handoff listing; do not run Step 0 onward until the handoff says so).',
      'Remain in SPARC mode for the whole session, including writing the next handoff in the sparc format when needed.',
      ...(body ? [SPARC_INLINED_NOTE] : []),
    ].join('\n')
    return { sparc: true, value: withMarker(body ? `${head}\n\n--- modes:sparc skill content ---\n${body}` : `${head}\nInvoke Skill(modes:sparc) if available.`) }
  }

  /** The workspace the session belongs to, if the registry knows it. */
  function workspaceOf(agent) {
    try {
      const registry = ctx.get('workspaceRegistry') ?? ctx.workspaceRegistry
      return registry?.list().find((w) => w.sessionIds?.includes(agent.id))?.id
    } catch (error) { trace(`workspace lookup failed: ${error}`); return undefined }
  }

  /**
   * The session's group, created when it has none (PR creation and handoff both start one). Named after the
   * session: its title if it names the work, else a summary of its first request.
   */
  function groupFor(agent) {
    if (!groups) return undefined
    try {
      // Naming scans the whole conversation, so it is built only when a group is actually created.
      const naming = () => ({ title: stripHold(ctx.get('sessionTitle')?.get(agent.session)?.title), request: () => firstRequest(agent), cwd: agent.session?.header?.cwd })
      const group = groups.ensureGroup(agent.id, workspaceOf(agent), naming)
      trace(`group for ${agent.id}: ${group.id}, ${group.sessionIds.length} member(s)`)
      return group
    } catch (error) { trace(`group failed: ${error?.stack ?? error}`); return undefined }
  }

  /** Once the handoff note exists, open a fresh session in the same folder that resumes from it. */
  async function spawnResume(agent) {
    const job = pending.get(agent.id)
    if (!job) return
    if (job.prId) return handleHandover(agent, job)
    // Checked live: a rename to "PR <n>" after the handoff was requested still cancels the respawn.
    if (isPrSession(ctx, agent)) { pending.delete(agent.id); trace(`PR-state session ${agent.id}: no auto-respawn`); return }
    if (!existsSync(job.path)) { trace(`turn ended for ${agent.id}; note not found yet: ${job.path}`); return }
    pending.delete(agent.id)
    if (!settings.get().autoResumeHandoff) { trace('autoResumeHandoff is off'); return }
    if (await spawnSession(agent, job)) archiveSource(agent)
  }

  // ---- the handoff session is archived once its new session(s) exist ----
  const archiveDelayMs = Number.isFinite(config?.archiveDelayMs) ? config.archiveDelayMs : 2000
  const archiving = new Set()
  const archiveWanted = () => settings.get().archiveAfterHandoff !== false && typeof ctx.get('workspaceRegistry')?.archiveSession === 'function'
  /**
   * Archives the session a handoff came from. Spawning runs inside the agent/turn-stopping hook of that very session, so the archive is a later step (archiveDelayMs);
   * it never throws and never touches the spawn. settled() resolves when every pending archive has run (tests).
   */
  function archiveSource(agent) {
    if (!archiveWanted()) return
    const run = new Promise((resolve) => {
      const timer = setTimeout(async () => {
        try {
          // A session that polls a PR which is still open keeps its poll: it stays. A verdict that cannot be read keeps it as well (the throw lands below).
          const verdict = await archiveGuard?.(agent.id)
          if (verdict?.protected) { trace(`not archived ${agent.id} after its handoff: ${verdict.status === 'handover' ? `hand-over of PR ${verdict.prId} is in progress` : `PR ${verdict.prId} is still open`}`); return resolve() }
          await ctx.get('workspaceRegistry').archiveSession(agent.id, { stopActivity: true })
          trace(`archived ${agent.id} after its handoff`)
        } catch (error) { trace(`archive of ${agent.id} failed: ${error?.stack ?? error}`) }
        resolve()
      }, archiveDelayMs)
      timer.unref?.()
    })
    archiving.add(run)
    run.finally(() => archiving.delete(run))
  }
  const settled = async () => { while (archiving.size) await Promise.all([...archiving]) }
  /** The last line of a new session's first prompt: where the session it continues is (a plain line, not a dsh-session mention: that would attach a copy of the old session). */
  function previousSessionLine(agent, old) {
    const name = old ? ` "${old.replace(/"/g, "'")}"` : ''
    return archiveWanted()
      ? `Previous session (archived after this handoff; open it from the archived sessions if you need it):${name} (session id ${agent.id})`
      : `Previous session:${name} (session id ${agent.id})`
  }

  const prHandovers = new Set()
  /** agent.id -> { prId, at }: the (first) PR it is handing over, from the moment the PR is created until the sessions that take over exist (or the hand-over failed). */
  const handingOverPrs = new Map()
  /** An entry older than this is stale (the session was disposed, or never reached the second hand-over pass) and no longer blocks archiving. */
  const HANDOVER_MAX_AGE_MS = 60 * 60_000
  /** Restarts the hour of a live hand-over (a joined PR, the notes asked for, the reminder): the age limit is an idle timeout, not a deadline from the PR creation. */
  const touchHandover = (agent) => { const entry = handingOverPrs.get(String(agent.id)); if (entry) entry.at = Date.now() }
  /** The PR a session is handing over right now, else undefined: such a session is neither polling yet nor titled "PR <n>", so the archive guard asks this. */
  const handingOver = (sessionId) => {
    const key = String(sessionId)
    const entry = handingOverPrs.get(key)
    if (!entry) return undefined
    if (Date.now() - entry.at > HANDOVER_MAX_AGE_MS) { handingOverPrs.delete(key); return undefined }
    return entry.prId
  }
  /** True while a live (not expired) PR hand-over of this session is in progress: the cap handoff must not replace it. */
  const isHandingOver = (agent) => handingOver(agent.id) !== undefined
  const NO_REMAINING = /^\s*NO-REMAINING-WORK\s*$/

  // The pending PR hand-over jobs live on disk too: a restart between "PR created" and "sessions spawned" (PR 6825) must not lose them.
  // Only jobs with a PR are kept (job.at = when the PR was created; a job older than PENDING_MAX_AGE_MS is dropped, at load and at every save).
  // The file is rewritten after every change and read once at install. A job is deliberately NOT removed on agent/disposed: a shutdown may dispose every agent, which would wipe the job the restart needs.
  // The job is removed before finishHandover runs (a restart during the spawn must not spawn twice), so a restart inside that short window can still lose it.
  const pendingFile = join(dirname(settings.path), 'pending-handovers.json')
  const PENDING_MAX_AGE_MS = 7 * 24 * 3600_000
  const savePending = () => {
    try {
      const out = {}
      for (const [id, job] of pending) if (job.prId && Date.now() - job.at <= PENDING_MAX_AGE_MS) out[id] = job
      const tmp = `${pendingFile}.tmp`
      writeFileSync(tmp, JSON.stringify(out))
      renameSync(tmp, pendingFile) // atomic: a crash mid-write must not leave a truncated file that drops every job
    } catch (error) { trace(`could not save pending hand-overs: ${error}`) }
  }
  // A restored job feeds file paths, steer text and a shell line, so it is checked like the values parsePrCreated and handoffPath produced: digit-only PR ids, note paths inside the handoff folder.
  const handoffRoot = resolve(dir)
  const insideHandoffDir = (p) => typeof p === 'string' && p.endsWith('-handoff.md') && resolve(p).startsWith(handoffRoot + sep)
  const validJob = (job) => Boolean(job) && typeof job.prId === 'string' && /^\d{1,10}$/.test(job.prId) && typeof job.at === 'number' && job.at <= Date.now() && Number.isFinite(job.attempts)
    && Array.isArray(job.prIds) && job.prIds.length > 0 && job.prIds.every((id) => /^\d{1,10}$/.test(String(id)))
    && Boolean(job.prNotes) && job.prIds.every((id) => insideHandoffDir(job.prNotes[id]))
    && insideHandoffDir(job.rest) && insideHandoffDir(job.pr) && typeof job.base === 'string' && typeof job.stamp === 'string'
    && (job.cwd === undefined || typeof job.cwd === 'string')
  try {
    const saved = JSON.parse(readFileSync(pendingFile, 'utf8'))
    for (const [id, job] of Object.entries(saved ?? {})) {
      if (!validJob(job) || Date.now() - job.at > PENDING_MAX_AGE_MS) continue
      pending.set(id, job)
      prHandovers.add(id)
      handingOverPrs.set(id, { prId: job.prId, at: Date.now() })
      trace(`restored the pending hand-over of PR ${job.prId} for ${id} (attempts ${job.attempts})`)
    }
  } catch (error) { if (error?.code !== 'ENOENT') trace(`could not read pending hand-overs: ${error}`) }

  /**
   * A session just created PR `id`. At the end of its turn it writes TWO notes (the PR note and the remaining-work
   * note); two new sessions then take over: "PR <id>" (polls the PR comments, never respawned at the cap) and
   * "<title> - after PR <id>" (asks the user before doing anything). Spawned whatever the auto-resume setting says.
   */
  async function prCreated(agent, id) {
    if (skip(agent) || isPrSession(ctx, agent)) return
    if (prHandovers.has(agent.id)) {
      // Another PR of the same run (e.g. all-4-1): it joins the hand-over until the notes are requested.
      const job = pending.get(agent.id)
      if (job?.prIds && job.attempts === 0 && !job.prIds.includes(id)) {
        job.prIds.push(id)
        touchHandover(agent)
        job.prNotes[id] = `${job.base}-pr-${id}${job.stamp}-handoff.md`
        savePending()
        trace(`PR ${id} joined the hand-over of ${agent.id}`)
      }
      return
    }
    prHandovers.add(agent.id)
    handingOverPrs.set(String(agent.id), { prId: id, at: Date.now() })
    groupFor(agent) // the PR starts the group; the spawned PR and follow-up sessions join it
    const base = handoffPath(dir, agent).replace(/-\d{8}-\d{4}-handoff\.md$/, '')
    const stamp = /(-\d{8}-\d{4})-handoff\.md$/.exec(handoffPath(dir, agent))?.[1] ?? ''
    // The notes are requested when the turn ends (handleHandover), so the rest of the PR skill (reviewer,
    // auto-complete, work item, notification) still runs in this session first.
    handoffs?.record(agent.id, `${base}-after-pr-${id}${stamp}-handoff.md`) // offered once written
    pending.set(agent.id, {
      prId: String(id), at: Date.now(), prIds: [id], base, stamp, attempts: 0, cwd: agent.session?.header?.cwd, streak: 0,
      pr: `${base}-pr-${id}${stamp}-handoff.md`, prNotes: { [id]: `${base}-pr-${id}${stamp}-handoff.md` },
      rest: `${base}-after-pr-${id}${stamp}-handoff.md`,
    })
    savePending()
    trace(`PR ${id} created in ${agent.id}: hand-over notes are requested at the end of the turn`)
  }

  const prInstruction = (job) => job.prIds.length > 1 ? multiPrInstruction(job) : [
    `PR ${job.prId} WAS JUST CREATED. Two new sessions take over from this one, so write TWO handoff notes now, then stop. Do not do any other work.`,
    `PR handoff note path: ${job.pr}`,
    `Remaining-work handoff note path: ${job.rest}`,
    '',
    `1) PR handoff note: cover ONLY PR ${job.prId} and nothing about remaining work. Title "# PR ${job.prId} Handoff", then the line "Mode: plain". Include the PR URL, source and target branch, and "Worktree: <absolute path> · branch <branch>" (the directory your commands and edits actually run in; verify with \`git rev-parse --show-toplevel\`, \`git branch --show-current\` and \`git worktree list\`). Its only job is to poll the PR's review comments (the plugin does the polling) and run the ado-pr-implement skill on new comments up to its approval gate.`,
    `2) Remaining-work handoff note: ONLY the tasks still remaining after this PR. Use the lean Forward Mode sections ("# <short title> Handoff", "## Context Carried Forward", "## What's Left" with numbered concrete steps, "## Open Questions" only if something still blocks execution); do NOT write Previous Work, Key Decisions or Current State (the PR and git log hold the history). "## Context Carried Forward" holds the "Worktree:" line, then only facts the next session cannot re-derive from the code or git log. Directly under the title put "Mode: sparc" if this session runs under the modes:sparc / sparcr skill, otherwise "Mode: plain". Mark every task that needs code from PR ${job.prId} with "(after merge)". The resuming session creates its own worktree from origin/develop, so the "Worktree:" line must read: "Worktree: none (the resuming session creates its own from origin/develop)". If nothing remains, write the file with the single line NO-REMAINING-WORK.`,
    'Be specific (file paths, commands, ids). Create the folder if it is missing. When both files are written, reply with the two paths and a two-line summary, then stop.',
  ].join('\n')

  const prList = (ids) => ids.length > 1 ? `PRs ${ids.join(', ')}` : `PR ${ids[0]}`

  /** Several PRs from one run: one PR note per PR, one remaining-work note for all of them. */
  const multiPrInstruction = (job) => [
    `${prList(job.prIds)} WERE JUST CREATED. ${job.prIds.length} PR sessions and one follow-up session take over from this one, so write ${job.prIds.length + 1} handoff notes now, then stop. Do not do any other work.`,
    ...job.prIds.map((id) => `PR ${id} handoff note path: ${job.prNotes[id]}`),
    `Remaining-work handoff note path: ${job.rest}`,
    '',
    `1) One PR handoff note per PR: each covers ONLY its own PR (cover ONLY PR <n> and nothing about the other PRs or remaining work). Title "# PR <n> Handoff", then the line "Mode: plain". Include the PR URL, source and target branch, and "Worktree: <absolute path> · branch <branch>" (the directory that PR's branch is checked out in; verify with \`git worktree list\`). Its only job is to poll that PR's review comments (the plugin does the polling) and run the ado-pr-implement skill on new comments up to its approval gate.`,
    `2) ONE remaining-work handoff note for all of ${prList(job.prIds)}: ONLY the tasks still remaining after these PRs. Use the lean Forward Mode sections ("# <short title> Handoff", "## Context Carried Forward", "## What's Left" with numbered concrete steps, "## Open Questions" only if something still blocks execution); do NOT write Previous Work, Key Decisions or Current State (the PR and git log hold the history). "## Context Carried Forward" holds the "Worktree:" line, then only facts the next session cannot re-derive from the code or git log. Directly under the title put "Mode: sparc" if this session runs under the modes:sparc / sparcr skill, otherwise "Mode: plain". Mark every task that needs code from one of these PRs with "(after merge of PR <n>)". The resuming session creates its own worktree from origin/develop, so the "Worktree:" line must read: "Worktree: none (the resuming session creates its own from origin/develop)". If nothing remains, write the file with the single line NO-REMAINING-WORK.`,
    'Be specific (file paths, commands, ids). Create the folder if it is missing. When all files are written, reply with the paths and a two-line summary, then stop.',
  ].join('\n')

  /** PR hand-over state machine: ask once, remind once, then spawn what exists (the PR session is the priority). */
  async function handleHandover(agent, job) {
    if (job.attempts === 0) {
      job.attempts = 1
      savePending()
      touchHandover(agent)
      agent.steer(makeMessage(prInstruction(job)))
      trace(`requested hand-over notes for PR ${job.prId} from ${agent.id}`)
      return
    }
    const notes = job.prIds.map((id) => [job.prIds.length > 1 ? `PR ${id} handoff note` : 'PR handoff note', job.prNotes[id]])
    const missing = [...notes, ['Remaining-work handoff note', job.rest]].filter(([, p]) => !existsSync(p))
    if (missing.length && job.attempts === 1) {
      job.attempts = 2
      savePending()
      touchHandover(agent)
      agent.steer(makeMessage(`REMINDER: these ${prList(job.prIds)} hand-over notes are still missing, write them now and then stop:\n${missing.map(([label, p]) => `${label} path: ${p}`).join('\n')}`))
      trace(`reminded ${agent.id} about ${missing.length} missing hand-over note(s)`)
      return
    }
    pending.delete(agent.id)
    savePending()
    // Over once the sessions exist (or it failed). archiveSource() inside finishHandover only runs its guard check after archiveDelayMs (2 s),
    // by when this entry is already cleared: the archive after a hand-over is not blocked by its own entry.
    try { await finishHandover(agent, job) } finally { handingOverPrs.delete(String(agent.id)) }
  }

  /** The last step of the PR hand-over: fallback notes, then the PR session(s) and the remaining-work session, then the archive of the source. */
  async function finishHandover(agent, job) {
    for (const id of job.prIds) {
      const note = job.prNotes[id]
      if (existsSync(note)) continue
      try {
        writeFileSync(note, `# PR ${id} Handoff\nMode: plain\n\nPR ${id} was created. Worktree: ${job.cwd ?? 'unknown'} · branch (check \`git branch --show-current\`)\n\nOnly job: poll the PR's review comments and run ado-pr-implement on new ones up to its approval gate.\n`)
        handoffs?.record(agent.id, note)
        trace(`PR note missing: wrote fallback ${note}`)
      } catch (error) { trace(`fallback PR note failed: ${error}`); return }
    }
    const rest = existsSync(job.rest) ? readFileSync(job.rest, 'utf8') : undefined
    const extra = rest === undefined
      ? '\n\nNote: the previous session\'s remaining-work handoff was not written (or not found). Tell the user; the remaining work may need to be handed over manually.'
      : ''
    let ok = true
    for (const [index, id] of job.prIds.entries()) {
      // every PR gets its own session; the first carries the note about a missing remaining-work handoff
      ok = Boolean(await spawnSession(agent, { ...job, prId: id, path: job.prNotes[id], kind: 'pr', extra: index === 0 ? extra : '' })) && ok
    }
    if (ok && rest !== undefined && !NO_REMAINING.test(rest)) ok = Boolean(await spawnSession(agent, { ...job, path: job.rest, kind: 'after' }))
    // Once, when every session that was asked for exists: the PR session(s) took over, so the created-PR record (archive guard) is released first, then the source is archived.
    if (ok) { try { onHandedOver?.(agent) } catch (error) { trace(`hand-over release failed: ${error}`) } archiveSource(agent) }
  }

  /** The first message of the remaining-work session: it asks before doing anything. */
  const afterPrPrompt = (job, resume) => [
    `${prList(job.prIds)} ${job.prIds.length > 1 ? 'were' : 'was'} just created by the session this one continues. Do NOT start any work yet and do not read or edit anything.`,
    `Use the \`ask_user_question\` tool now to ask the user: "${prList(job.prIds)} ${job.prIds.length > 1 ? 'were' : 'was'} created. Start the remaining work now, or wait for PR approval (merge)?" with exactly two options: "Start now" / "Wait for PR approval".`,
    '- If the user answers "Start now": start as described below.',
    `- If the user answers "Wait for PR approval": run this shell command and nothing else: \`${job.prIds.map((id) => `echo PR-WAIT: ${id}`).join('; ')}\`, then stop and do nothing. A later message will tell you when ${job.prIds.length > 1 ? 'each of these PRs is' : `PR ${job.prId} is`} merged or abandoned; then ask the user again and start on Yes.`,
    `When you start: FIRST create your own git worktree from the latest origin/develop in the repository the handoff names (\`git fetch origin develop\`, \`git worktree add <new path> -b <new branch> origin/develop\`, then \`pnpm install\` in it) and work ONLY there; ignore any other Worktree line. Tasks marked "(after merge)" need ${job.prIds.length > 1 ? 'the code of the PR they name' : `PR ${job.prId}'s code`}: do the others first, and for those wait until ${job.prIds.length > 1 ? 'that PR is' : `PR ${job.prId} is`} merged, then rebase onto origin/develop. Your work lands in a NEW follow-up PR from your own branch.`,
    '',
    resume,
  ].join('\n')

  /** Create the continuation session for a handoff note. Returns the new session id, or undefined on failure. */
  async function spawnSession(agent, job) {
    try {
      const sc = ctx.get('sessionController') ?? ctx.sessionController
      trace(`spawning from ${job.path}; controller=${sc ? 'found' : 'MISSING'}`)
      // Prefer the source session's workspace so the new session is grouped with it (not "Ungrouped").
      const workspaceId = workspaceOf(agent)
      trace(`workspace: ${workspaceId ?? 'none (using cwd)'}`)
      const created = await sc.create(workspaceId ? { workspaceId } : job.cwd ? { cwd: job.cwd } : {})
      // Handoff and PR continuations all live in the group of the session they come from (created if it has none).
      // A follow-up from the session menu joins the source's group only when it already has one.
      const group = job.kind === 'followup' ? groups?.groupOf(agent.id) : groupFor(agent)
      if (group) groups.addToGroup(group.id, created.sessionId)
      // Same access level as the source: copy its last permission/preset, sandbox/mode and approval/policy.
      // Session.append writes the log only, so no other side effects are triggered.
      try {
        const resolved = await sc.resolveAgent(created.sessionId)
        if (!resolved.agent) throw new Error(`resolveAgent returned no agent: ${JSON.stringify(resolved.error ?? resolved)}`)
        const target = resolved.agent.session
        const events = agent.session.snapshotEvents()
        for (const type of ['permission/preset', 'sandbox/mode', 'approval/policy']) {
          const last = events.findLast((e) => e.type === type)
          if (last) {
            const { source, ...data } = last.data ?? {}
            target.append(type, data)
            trace(`copied ${type}: ${JSON.stringify(data)}`)
          }
        }
      } catch (error) { trace(`access copy failed: ${error?.stack ?? error}`) }
      // Numbered title: "x" -> "x - 2", "x - 2" / "x -2" -> "x - 3".
      try {
        const titles = ctx.get('sessionTitle')
        const old = stripHold(titles?.get(agent.session)?.title)
        if (old) {
          const next = job.kind === 'pr' ? prTitleFor(old, job.prId) : job.kind === 'after' ? afterPrTitle(old, job.prIds ?? job.prId) : continuationTitle(old)
          await sc.rename({ sessionId: created.sessionId, title: next })
          trace(`renamed "${old}" -> "${next}"`)
        } else trace('source has no title; not renaming')
      } catch (error) { trace(`rename failed: ${error?.stack ?? error}`) }
      const old = (() => { try { return stripHold(ctx.get('sessionTitle')?.get(agent.session)?.title) } catch { return undefined } })()
      let text
      if (job.kind === 'pr') {
        text = {
          sparc: false,
          value: [
            `This is the PR session for PR ${job.prId}. Read the handoff note first: ${job.path}`,
            `Your ONLY job: the plugin polls PR ${job.prId}'s review comments and queues new ones into this session; when a message reports new comments, run the ado-pr-implement skill on PR ${job.prId} up to its user-approval gate. Do not start any other work. Reply with one line confirming you are ready, then wait.${job.extra ?? ''}`,
            `PR-POLL: ${job.prId}`,
          ].join('\n'),
        }
      } else if (job.kind === 'after') {
        const resume = resumePrompt(job.path, undefined, undefined, true, 'sparc')
        text = { sparc: true, value: afterPrPrompt(job, resume.value) }
      } else if (job.kind === 'followup') text = resumePrompt(job.path, undefined, undefined, true, 'sparc') // the menu always resumes with sparcr
      else text = resumePrompt(job.path, undefined, undefined, ranSparc(agent))
      trace(`prompt kind: ${job.kind ?? (text.sparc ? 'sparc' : 'plain')}`)
      await sc.prompt({
        requestId: `handoff-${randomUUID()}`,
        sessionId: created.sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: text.value.trimEnd() + '\n\n' + previousSessionLine(agent, old) }],
      }, AbortSignal.timeout(30_000)) // the Remote method requires a caller signal
      // The remaining-work session starts by itself once its PR is merged, whatever the user answered to its question.
      if (job.kind === 'after') { try { for (const id of job.prIds ?? [job.prId]) waitForPr?.(created.sessionId, id) } catch (error) { trace(`could not register the PR wait: ${error?.message ?? error}`) } }
      resumed.set(created.sessionId, { startedAt: Date.now(), streak: job.streak ?? 0, note: job.path })
      recordSpawn(agent.id, created.sessionId)
      ctx.logger.info(`hooks-tts: spawned ${created.sessionId} from handoff ${job.path}`)
      trace(`spawned ${created.sessionId}`)
      return created.sessionId
    } catch (error) {
      trace(`FAILED: ${error?.stack ?? error}`)
      ctx.logger.warn(`hooks-tts: could not spawn resume session: ${String(error)}`)
      return undefined
    }
  }

  /** The session's last assistant reply, as text. */
  function lastReply(agent) {
    try {
      const last = agent.session.deriveMessages().filter((m) => m.role === 'assistant').at(-1)
      const c = last?.content
      return typeof c === 'string' ? c : (c ?? []).filter((b) => b?.type === 'text').map((b) => b.text).join('\n')
    } catch { return '' }
  }

  // A disposed session can no longer finish its hand-over: drop its entry now instead of waiting for the lazy hour expiry.
  ctx.on('agent/disposed', (payload) => { const id = payload?.agent?.id ?? payload?.id; if (id !== undefined) handingOverPrs.delete(String(id)) })

  ctx.on('agent/turn-stopping', async ({ agent }) => {
    // A reply that says "Handoff written to <path>" (the SPARC stop message) makes the session offer a follow-up.
    if (handoffs && !skip(agent)) handoffs.observeText(agent.id, lastReply(agent))
    const handedOver = Boolean(pending.get(agent.id)?.prId) // a live job, not the expiring entry (expiry must not run before touchHandover); this stop belongs to the PR hand-over: no cap handoff on top of it, even once the hand-over finished
    await spawnResume(agent)
    if (turnOpen.delete(agent.id)) { const tokens = contextTokens(ctx, agent); if (tokens !== undefined) growth.turnEnd(agent.id, tokens) }
    const message = handedOver ? undefined : check(agent, false)
    if (message) agent.steer(message)
  })

  const followingUp = new Set()

  /**
   * "Follow-up from handoff" (session menu): a new session that resumes the session's latest handoff note with the
   * sparcr flow, in the source's group when it has one. Runs whatever the auto-resume setting says.
   * @returns {Promise<{ status: number, sessionId?: string, error?: string }>}
   */
  async function followUp(sessionId) {
    const path = handoffs?.latest(sessionId)
    if (!path) return { status: 404, error: 'this session has no handoff note' }
    if (followingUp.has(sessionId)) return { status: 409, error: 'a follow-up session is already being created' }
    followingUp.add(sessionId)
    try {
      const sc = ctx.get('sessionController') ?? ctx.sessionController
      let agent
      try { agent = (await sc.resolveAgent(sessionId))?.agent } catch (error) { trace(`follow-up: resolve ${sessionId} failed: ${error}`) }
      if (!agent) return { status: 404, error: 'unknown session' }
      if (!agent.id) agent = Object.assign(Object.create(agent), { id: sessionId })
      trace(`follow-up from handoff requested for ${sessionId}: ${path}`)
      const created = await spawnSession(agent, { path, cwd: agent.session?.header?.cwd, streak: 0, kind: 'followup' })
      if (created) archiveSource(agent)
      return created ? { status: 200, sessionId: created } : { status: 500, error: 'the follow-up session could not be created or started (see spawn.log)' }
    } finally { followingUp.delete(sessionId) }
  }

  return { prCreated, handingOver, followUp, settled }
}
