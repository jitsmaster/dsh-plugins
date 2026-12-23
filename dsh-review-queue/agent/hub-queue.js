/**
 * The `reviewQueue` service in hub mode (docs/hub.md 6.1): reads are synchronous, from a mirror of the hub's snapshot, so every
 * app lists every item with the same global positions; actions run through the hub (answer, approve ... are promises here, where
 * the local service answers at once); what only this app can do stays local (focus, reading aloud, show/hide, merged PRs, the
 * todo background work). While the hub is not connected (degraded, standalone, upgrade needed) the local service answers all of it.
 * Reading and focus use a second service over the mirror, so the play button reads the item of any app.
 * The tip of the day belongs to the local service (this app's model and speaker): tip() and readTip() always go there, and a tip being read here shows up as
 * `reading` of the hub view (the mirror service cannot know it).
 */
import { createReviewQueue, TIP_READING } from '../service.js'
import { todoStatesOf } from '../todo-states.js'
import { createMirrorStore } from './mirror-store.js'

const only = (condition, fields) => (condition ? fields : {})
// The session-link options: any of them sends the todo by the trusted 'todo-link' action (a plain 'todo' is stripped of them by the hub).
const excludes = (opts) => Array.isArray(opts.excludeSessionIds) && opts.excludeSessionIds.length > 0
const hasSource = (opts) => opts.source !== undefined && opts.source !== null
const linkOf = (opts) => opts.mode === 'steer' || excludes(opts) || hasSource(opts) || opts.requireConfirm === true

/**
 * @param {{ local: any, client: { state: string, mirror: any, onState?: Function, call: (kind: string, body: object) => Promise<any> },
 *   speaker?: any, controllerOf?: () => any, now?: () => number, log?: (line: string) => void }} deps
 */
export function createHubQueue({ local, client, speaker, controllerOf = () => undefined, now = Date.now, log = () => {} }) {
  const mirror = createMirrorStore({ now })
  // The view shares the show/hide state of the local service: uiCommand goes to the local one, the snapshot of either mode carries it.
  const view = createReviewQueue({ store: mirror, capture: {}, controllerOf, speaker, now, log, ui: local.uiState?.() })

  const hubMode = () => {
    if (client.state !== 'connected' || client.mirror.ready !== true) return false
    const snap = client.mirror.snapshot()
    if (snap) mirror.update(snap)
    return snap !== undefined
  }
  const active = () => (hubMode() ? view : local)
  const through = async (kind, body) => {
    try { return await client.call(kind, body) } catch (error) {
      log('hub-queue: ' + kind + ' failed (' + String(error?.code ?? error?.name ?? 'error').slice(0, 40) + ')') // the code or name only: an error text can carry a path or content
      return { ok: false, error: 'hub-unreachable' }
    }
  }
  /** An action: through the hub when connected, else the local service. */
  const action = (kind, body, locally) => (hubMode() ? through(kind, body) : locally())

  const listeners = new Set()
  const emit = () => { for (const l of [...listeners]) { try { l() } catch { /* one bad listener must not stop the others */ } } }
  view.onChange(() => {
    // The tip is only on screen while the merged list is empty: an item of any app ends its reading, even though this app's own store holds none.
    if (mirror.snapshot().open.some((i) => i.type !== 'onhold' && i.type !== 'dream')) local.stopTip?.() // held sessions and a dream card wait for nobody
    emit()
  })
  local.onChange(emit)
  client.mirror.onChange?.(() => { hubMode() })
  client.onState?.(emit)

  /** The snapshot of the active service; in hub mode a tip read by the local service ('tip:<id>') is its reading. */
  const snapshot = (opts) => {
    const hub = hubMode()
    if (hub) { const want = local.queueOrder?.(); if ((want === 'tier' || want === 'oldest') && view.queueOrder() !== want) view.setQueueOrder(want) } // the display order is this app's own switch; the view only follows it
    const snap = (hub ? view : local).snapshot(opts)
    const own = hub && snap.reading === undefined ? local.readingId?.() : undefined
    const base = typeof own === 'string' && own.startsWith(TIP_READING) ? { ...snap, reading: own } : snap
    if (!hub) return base
    // The AI-triage switch, the hourly report chip and the Find places surveys are this app's own (the hub view has none of them): only those fields come from the local service.
    const mine = local.snapshot({})
    return { ...base, ...(mine.triage ? { triage: mine.triage } : {}), ...(mine.aiReport ? { aiReport: mine.aiReport } : {}), ...(mine.tipSurvey ? { tipSurvey: hubIds(mine.tipSurvey) } : {}) }
  }
  /** This app's "<short>/" workspace prefix in hub mode (the first 4 characters of the instance id, as hub/instances.js short() lists them), else undefined. */
  const prefixOf = () => (typeof client.instanceId === 'string' && client.instanceId ? client.instanceId.slice(0, 4) + '/' : undefined)
  /** In hub mode the client's workspace list holds "<short>/<id>": survey records get that form (copies, never double-prefixed). */
  const hubIds = (records) => {
    const prefix = hubMode() ? prefixOf() : undefined
    if (!prefix || !Array.isArray(records)) return records
    return records.map((r) => (r && typeof r.workspaceId === 'string' && !r.workspaceId.startsWith(prefix) ? { ...r, workspaceId: prefix + r.workspaceId } : r))
  }

  return {
    snapshot,
    tip: () => local.tip?.(),
    readTip: (id) => local.readTip(id),
    nextTip: (opts) => local.nextTip(opts),
    currentTip: () => local.currentTip(),
    peekTip: () => local.peekTip(), // this app's own model and tip: never asked of the hub
    tipDeeper: (id) => local.tipDeeper(id), // this app's own model and tip: never asked of the hub
    // In hub mode the panel lists the hub's workspaces ("<app>/<id>", also those of other apps): the draft only needs the name, which comes from that list.
    tipTodo: (id, workspaceId) => {
      const listed = hubMode() && typeof workspaceId === 'string' ? client.mirror.workspaces()?.find((w) => w && w.id === workspaceId) : undefined
      return local.tipTodo(id, workspaceId, typeof listed?.title === 'string' ? { title: listed.title } : undefined)
    },
    // A survey needs a local path (git origin) and a session of this app: in hub mode this app's own "<short>/<id>" is stripped to the bare local id, a workspace of another app is refused (no title is passed on).
    tipSurvey: (id, workspaceId) => {
      if (hubMode() && typeof workspaceId === 'string' && workspaceId.includes('/')) {
        const prefix = prefixOf()
        if (!prefix || !workspaceId.startsWith(prefix)) return { ok: false, error: 'other-app' }
        return local.tipSurvey(id, workspaceId.slice(prefix.length))
      }
      return local.tipSurvey(id, workspaceId)
    },
    tipSurveyState: () => { const s = local.tipSurveyState(); return s && Array.isArray(s.surveys) ? { ...s, surveys: hubIds(s.surveys) } : s },
    stopTip: () => local.stopTip?.(),
    markArchivable: (open, ownerId) => local.markArchivable?.(open, ownerId) ?? open, // the running sessions and the PR guard are this app's own
    watchSessions: () => local.watchSessions?.(),
    todoStates: (opts) => todoStatesOf(active().snapshot(), opts), // the hub's mirror when connected (every app's cards), else the local store
    supports: { requireConfirm: true, offerArchive: true, dream: true }, // the hub honors requireConfirm on todo-link, and so does the local fallback; offerArchive and the dream card go to the local service
    archiveOfferEnabled: () => local.archiveOfferEnabled?.() ?? false, // this app's own setting: never asked of the hub
    count: () => active().count(),
    first: () => active().first(),
    openTarget: () => active().openTarget(),
    readPosition: (n) => active().readPosition(n),
    again: () => active().again(),
    next: () => active().next(),
    read: (id) => active().read(id),
    getFocus: () => active().getFocus(),
    setFocus: (id) => active().setFocus(id),
    workspaces: () => (hubMode() ? client.mirror.workspaces() : local.workspaces()),
    stop() { view.stop(); return local.stop() },
    onChange(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    onSessionsChange: (listener) => local.onSessionsChange?.(listener), // only for a poll that serves this app's own numbers (not the hub's sum)

    answer: (id, answers) => action('answer', { id, answers }, () => local.answer(id, answers)),
    lateAnswer: (id, answers) => action('late-answer', { id, answers }, () => local.lateAnswer(id, answers)),
    approve: (id, opts = {}) => action('approve', { id, ...only(opts.confirmed === true, { confirmed: true }), ...only(opts.held === true, { held: true }) }, () => local.approve(id, opts)),
    approveSimilar: (id, opts = {}) => action('approve-similar', { id, ...only(opts.confirmed === true, { confirmed: true }) }, () => local.approveSimilar(id, opts)),
    deny: (id) => action('deny', { id }, () => local.deny(id)),
    markReviewed: (id) => action('reviewed', { id }, () => local.markReviewed(id)),
    reopen: (id) => action('reopen', { id }, () => local.reopen(id)),
    reply: (id, text, opts = {}) => action('reply', { id, text, ...only(opts.images !== undefined && opts.images !== null, { images: opts.images }) }, () => local.reply(id, text, opts)),
    archive: (id) => action('archive', { id }, () => local.archive(id)),
    followHandoff: (id) => action('follow-handoff', { id }, () => local.followHandoff(id)),
    archiveSession: (id) => action('archive-session', { id }, () => local.archiveSession(id)),
    thread: (id, opts = {}) => action('thread', { id, ...only(opts.before !== undefined, { before: opts.before }), ...only(opts.limit !== undefined, { limit: opts.limit }), ...only(opts.after !== undefined, { after: opts.after }) }, () => local.thread(id, opts)),
    post: (id, text, opts = {}) => action('post', { id, text, ...only(opts.key !== undefined, { key: opts.key }) }, () => local.post(id, text, opts)),
    resumePaused: (id) => action('paused-resume', { id }, () => local.resumePaused(id)),
    dismissPaused: (id) => action('paused-dismiss', { id }, () => local.dismissPaused(id)),
    holdItem: (id, opts = {}) => action('hold', { id, ...only(opts.reason !== undefined, { reason: opts.reason }) }, () => local.holdItem(id, opts)),
    releaseHold: (id) => action('hold-release', { id }, () => local.releaseHold(id)),
    continueHold: (id) => action('hold-continue', { id }, () => local.continueHold(id)),
    addTodo: (text, opts = {}) => action(linkOf(opts) ? 'todo-link' : 'todo', { text, ...only(opts.workspaceId !== undefined, { workspaceId: opts.workspaceId }), ...only(opts.sparc === true, { sparc: true }), ...only(typeof opts.effort === 'string' && opts.effort !== '', { effort: opts.effort }), ...only(opts.followUp !== undefined && opts.followUp !== null, { followUp: opts.followUp }), ...only(opts.images !== undefined && opts.images !== null, { images: opts.images }), ...only(opts.mode === 'steer', { mode: 'steer' }), ...only(excludes(opts), { excludeSessionIds: opts.excludeSessionIds }), ...only(hasSource(opts), { source: opts.source }), ...only(opts.requireConfirm === true, { requireConfirm: true }) }, () => local.addTodo(text, opts)), // never opts.sessions: the hub asks the apps itself
    confirmTodo: (id, opts = {}) => action('todo-confirm', { id, ...only(opts.workspaceId !== undefined, { workspaceId: opts.workspaceId }), ...only(opts.sessionId !== undefined, { sessionId: opts.sessionId }) }, () => local.confirmTodo(id, opts)),
    cancelTodo: (id) => action('todo-cancel', { id }, () => local.cancelTodo(id)),

    notifyPrMerged: (info) => local.notifyPrMerged(info),
    offerArchive: (info) => local.offerArchive(info),
    offerDream: (info) => local.offerDream(info), // the dream card lives in this app: the plugin waits here for the decision
    dreamDecision: (id, opts) => local.dreamDecision(id, opts),
    // An older hub does not know dream-decide (unknown-action) and an unreachable one cannot be asked: a card of this app is then decided by the local service (a card that is not here is the hub's answer).
    decideDream(id, decision) {
      if (!hubMode()) return local.decideDream(id, decision)
      return through('dream-decide', { id, decision }).then((r) => {
        if (r?.error !== 'hub-unreachable' && r?.error !== 'unknown-action') return r
        const mine = local.decideDream(id, decision)
        return mine.ok || (mine.error !== 'not-open' && mine.error !== 'not-dream') ? mine : r
      })
    },
    todoIdle: () => local.todoIdle(),
    uiCommand: (cmd) => local.uiCommand(cmd),
    scanPaused: () => local.scanPaused(), // the session logs are on this PC: always this app that scans
    saveTodoImage: (bytes) => local.saveTodoImage(bytes), // the files are on this PC (a folder every app and the hub share): never asked of the hub
    tuneTodo: (text) => local.tuneTodo(text), // this app's own model: never asked of the hub
    dictationClean: (text, opts) => local.dictationClean(text, opts), // this app's own Haiku: answered here only in standalone or degraded mode (no hub); with a hub the phone's request goes to the hub (agent/proxy.js HUB_ACTIONS)
    modelEfforts: () => local.modelEfforts(), // this app's own default model: never asked of the hub
    // The session-limit sign-in and Resume all are desktop-only and this app's own (its paused scan owns the pinned card and its sessions): never asked of the hub.
    limitSignInStart: (input) => local.limitSignInStart(input),
    limitSignInCode: (input) => local.limitSignInCode(input),
    limitSignInCancel: () => local.limitSignInCancel(),
    limitResume: () => local.limitResume(),
    runningSessions: () => local.runningSessions(), // the sessions are this app's: never asked of the hub
    triageRules: () => local.triageRules(), // this app's own triage rules: never asked of the hub
    triageRuleMode: (ruleId, mode, opts) => local.triageRuleMode(ruleId, mode, opts), // this app's own triage rules: never asked of the hub
    triageEnabled: (value) => local.triageEnabled(value), // this app's own triage rules: never asked of the hub
    triageReview: (id, opts) => local.triageReview(id, opts), // this app's own triage rules: never asked of the hub
    triageForget: (lessonId) => local.triageForget(lessonId), // this app's own triage rules: never asked of the hub
    shown: (id) => local.shown(id), // the event log is this app's own; known limit (spec: slice 5): in hub mode an item held by the hub is not in the local store, so no event is written for it
    // The PR chase scan and actions use this app's own PAT and scripts: never asked of the hub. Present only when the local service has them (prChase: false leaves them out, so the router answers 'unavailable').
    ...(typeof local.prChaseScan === 'function' ? { prChaseScan: () => local.prChaseScan() } : {}),
    ...(typeof local.prChaseAct === 'function' ? { prChaseAct: (actions) => local.prChaseAct(actions) } : {}),
    ...(typeof local.prChaseStart === 'function' ? { prChaseStart: (actions) => local.prChaseStart(actions), prChaseProgress: () => local.prChaseProgress() } : {}),
    // PR Follow likewise: this app's own PAT and scripts, present only when the local service has them (prFollow: false leaves them out).
    ...(typeof local.prFollowScan === 'function' ? { prFollowScan: () => local.prFollowScan() } : {}),
    ...(typeof local.prFollowRereview === 'function' ? { prFollowRereview: (prId) => local.prFollowRereview(prId) } : {}),
    queueOrder: () => local.queueOrder(), // this app's own display-order switch: never asked of the hub
    setQueueOrder: (value) => local.setQueueOrder(value), // this app's own display-order switch: never asked of the hub
  }
}
