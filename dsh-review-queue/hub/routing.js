/**
 * Action routing of the hub (docs/hub.md 6.2): the same URL actions as server.js, but item actions are checked here (via comes
 * from the credential, never the body; the phone's confirm / hold; risky never as "similar") and then run by the owning app as a
 * command. reviewed and reopen are hub-local transitions and only tell the owner. Todos are routed by workspace owner.
 * Answers { ok, ... } with the error codes server.js outcome() maps (owner-offline, owner-away, owner-timeout, unknown-outcome).
 * An open item without an owner (the legacy import) whose session no app reports is tried by the coordinator: it is handed the item and
 * becomes its owner, or answers no-session, which the card gets as session-unavailable (the item stays ownerless). A post is only taken that
 * way for a done item (it resolves it); to any other ownerless open item it answers session-unavailable at once. open-session and thread
 * (a view and a read) are only sent to the coordinator: it is not handed the item and does not become its owner. thread and post of a todo are
 * refused here (no-session, not-a-session) before anything is sent: the coordinator, which does not hold the item, could not tell. The same two are refused to a
 * phone for a follow-up todo that was already sent (it has a session, but a phone gets no chat view of it); the desktop still reaches it.
 * A todo with body.followUp is a follow-up for an existing session of any app (hub/follow-up.js).
 * An item whose owner is GONE (the app was stopped or restarted, so its instance key changed) is handled like an ownerless one for what outlives its process:
 * paused-resume / paused-dismiss, hold-continue, and reply / archive / hold / follow-handoff / archive-session on a done, merged-PR or archive card: the coordinator
 * takes it and runs the action; on a refusal the item goes back to its previous owner. Release of a held card, Cancel of a todo and discard (Dismiss, desktop only)
 * are settled by the hub itself. Questions and permissions of a gone owner are not taken (their request died). An owner that is only away is not robbed
 * (owner-away), and with no app online it stays owner-offline.
 */
import { riskOf } from '../risk.js'
import { postKeyOf } from '../post-key.js'
import { createHubFollowUps } from './follow-up.js'
import { CONFIRMABLE_STATES, LANG_TAG, MAX_DICTATION, checkLinkOptions, isSentFollowUp, stripLinkOptions } from '../follow-up-shared.js'

const HUB_LOCAL = ['reviewed', 'reopen']
const PAUSED_ACTIONS = ['paused-resume', 'paused-dismiss']
/** Value: the item must still be open (an expired question can still be answered late, any session can be opened, the chat of a finished item can be read and continued). */
const OWNER_ACTIONS = { 'dream-decide': true, answer: true, approve: true, 'approve-similar': true, deny: true, reply: true, archive: true, 'paused-resume': true, 'paused-dismiss': true, hold: true, 'hold-release': true, 'hold-continue': true, 'todo-confirm': true, 'todo-cancel': true, 'late-answer': false, 'archive-session': false, 'follow-handoff': true, 'open-session': false, thread: false, post: false }
/** "Dismiss" of a card whose app is gone (desktop only): settled by the hub, so a stale card can always be cleared. */
export const ACTION_KINDS = [...HUB_LOCAL, 'discard', 'todo', 'todo-link', 'dictation-clean', ...Object.keys(OWNER_ACTIONS)]
/** Actions on a done / merged-PR / archive-offer card of a GONE app that any online app can run (it takes the card first, like a paused one): the work outlives its process. */
const TAKEOVER_KINDS = ['reply', 'archive', 'hold', 'follow-handoff', 'archive-session']
const TAKEOVER_TYPES = ['completed', 'pr-merged', 'archive']

const risksOf = (item) => (item.type === 'permission' ? riskOf({ toolName: item.payload?.toolName, detail: item.payload?.detail ?? item.payload?.summary, path: item.payload?.path, workspace: item.workspace }) : [])
const text = (v) => (v === undefined || v === null || v === '' ? undefined : String(v))

/** @param {{ store: any, queue: any, instances: any, commands: any, log?: (line: string) => void, now?: () => number, makeFollowUps?: typeof createHubFollowUps }} deps (makeFollowUps: a test seam) */
export function createRouting({ store, queue, instances, commands, log = () => {}, now = Date.now, makeFollowUps = createHubFollowUps }) {
  /** The owner as a send target: its state decides between a command and 409 owner-offline / owner-away. */
  function reachable(owner) {
    const inst = instances.get(owner)
    if (!inst || inst.state === 'gone') return { error: 'owner-offline' }
    if (inst.state === 'away') return { error: 'owner-away' }
    return { inst }
  }
  const send = (inst, command) => commands.enqueue(inst.id, command)
  const tell = (owner, change) => { if (instances.live(owner)) void commands.enqueue(owner, { kind: 'apply', args: { change }, wait: false }) }
  const followUps = makeFollowUps({ store, instances, reachable, send, tell, log, now }) // Follow-up todos: a message for an existing session of any app (hub/follow-up.js)

  function hubLocal(kind, id) {
    const result = kind === 'reviewed' ? queue.markReviewed(id) : queue.reopen(id)
    const item = store.get(id)
    if (result.ok && item?.owner) tell(item.owner, kind === 'reviewed' ? { op: 'resolve', id, resolution: item.resolution } : { op: 'reopen', id })
    return result
  }

  /** The phone's checks (D8). Returns an error result, or undefined to go on. */
  function guard(kind, item, body, via) {
    // A phone tap opens a new session and archives this one: it asks to confirm first, like approve (the desktop does not).
    if (kind === 'follow-handoff') return via === 'phone' && body.confirmed !== true ? { ok: false, error: 'needs-confirm' } : undefined
    if (kind !== 'approve' && kind !== 'approve-similar') return undefined
    const risky = risksOf(item).length > 0
    if (via === 'phone' && (kind === 'approve-similar' || item.type === 'permission') && body.confirmed !== true) return { ok: false, error: 'needs-confirm' }
    if (kind === 'approve-similar') return item.type === 'permission' && risky ? { ok: false, error: 'risky' } : undefined
    if (via === 'phone' && item.type === 'permission' && risky && body.held !== true) return { ok: false, error: 'needs-hold' }
    return undefined
  }
  const argsFor = (kind, body, via, item) => ({
    answer: { answers: body.answers }, 'late-answer': { answers: body.answers },
    approve: { via, confirmed: body.confirmed === true, held: body.held === true }, 'approve-similar': { via, confirmed: body.confirmed === true },
    // Pasted images are the desktop's (files on this PC): a phone's are dropped, as for a todo.
    'dream-decide': { decision: body.decision },
    reply: { text: body.text, ...(via !== 'phone' && body.images !== undefined && body.images !== null ? { images: body.images } : {}) }, hold: { reason: body.reason }, 'open-session': { sessionId: item.sessionId }, thread: { before: body.before, limit: body.limit, after: body.after, sessionId: item.sessionId }, post: { text: body.text, ...(postKeyOf(body.key) === undefined ? {} : { key: body.key }) },
  })[kind] ?? {}

  /**
   * A workspace id of the union ("<short>/<id>") to its instance, or undefined. The short part is the id of one start of an app, so a card that
   * waited over a restart carries one nobody has any more: then the workspace id alone finds the app, but only when exactly one app lists it.
   */
  function findWorkspace(wanted) {
    const slash = wanted.indexOf('/')
    if (slash < 0) return undefined
    const [prefix, local] = [wanted.slice(0, slash), wanted.slice(slash + 1)]
    const live = instances.list().filter((i) => i.registered && i.state !== 'gone')
    const listing = (i) => i.workspaces.some((x) => x.id === local)
    const named = live.filter((i) => instances.short(i.id) === prefix)
    const candidates = named.length ? named.filter(listing) : live.filter(listing)
    return candidates.length === 1 ? { inst: candidates[0], workspaceId: local } : undefined
  }

  /** True when the owner of the item is gone (or unknown, or there is none). */
  const ownerGone = (item) => (instances.get(item.owner)?.state ?? 'gone') === 'gone'
  /**
   * An action any online app can run on a card whose owner is gone, because the work outlives its process: resume / dismiss of a paused card, Continue of a held card
   * (Release is settled by the hub itself, releaseOrphanHold), and TAKEOVER_KINDS on a done / merged-PR / archive card. The coordinator is handed the item first (actOnOrphan).
   */
  const goneOwnedTakeover = (kind, item) => ownerGone(item) && ((item.type === 'paused' && PAUSED_ACTIONS.includes(kind)) || (item.type === 'onhold' && kind === 'hold-continue') || (TAKEOVER_KINDS.includes(kind) && TAKEOVER_TYPES.includes(item.type)))

  /** Dismiss: only a card whose app is gone (or that never had one); a card of a running app (online, or only away) is refused so its work is never thrown away. */
  function discard(id) {
    const item = store.get(id)
    if (!item) return { ok: false, error: 'not-found' }
    if (item.status !== 'open') return { ok: false, error: 'not-open' }
    if (!ownerGone(item)) return { ok: false, error: 'owner-running' }
    return store.resolve(id, { kind: 'dismissed', by: 'card' }) ? { ok: true } : { ok: false, error: 'not-open' }
  }

  /** Release of a held card whose app is gone: nothing to run there, so the hub takes the session off hold itself (resolved as released, shown under Resolved). */
  function releaseOrphanHold(item) {
    return store.resolve(item.id, { kind: 'released', by: 'card' }) ? { ok: true } : { ok: false, error: 'not-open' }
  }

  /** Cancel of a todo whose app is gone: nothing to run there (and a todo has no session another app could take), so the hub cancels it itself, as todos.cancel does (only a todo that waits for a confirm or failed). */
  function cancelOrphanTodo(item) {
    if (!CONFIRMABLE_STATES.includes(item.state)) return { ok: false, error: 'not-confirmable' }
    store.update(item.id, { state: 'cancelled', suggesting: false, imageIds: undefined, ...(item.kind === 'followup' ? { candidates: undefined } : {}) })
    return store.resolve(item.id, { kind: 'cancelled', by: 'card' }) ? { ok: true } : { ok: false, error: 'not-open' }
  }

  /** The coordinator takes an ownerless open item (it is handed a copy first, commands of one app run in order), runs the action and keeps it on success. */
  async function actOnOrphan(kind, item, body, via, caller) {
    // A post resolves only a done item (as replied), so only that one is worth taking: any other type would be adopted without anything to show for it.
    if (kind === 'post' && item.type !== 'completed') return { ok: false, error: 'session-unavailable' }
    const coordinator = instances.coordinator(caller)
    if (!coordinator) return { ok: false, error: 'owner-offline' }
    if (kind === 'open-session' || kind === 'thread') return send(coordinator, { kind, itemId: item.id, args: argsFor(kind, body, via, item) }) // a view or a read: the item is not adopted
    const previous = item.owner // undefined for an ownerless item, the gone app for a paused one
    store.setOwner(item.id, coordinator.id)
    void commands.enqueue(coordinator.id, { kind: 'apply', args: { change: { op: 'adopt', item: store.get(item.id) } }, wait: false })
    const result = await runOwned(kind, store.get(item.id), body, via)
    if (result.ok) return result
    store.setOwner(item.id, previous)
    return result.error === 'no-session' ? { ok: false, error: 'session-unavailable' } : result
  }

  async function runOwned(kind, item, body, via) {
    if (kind === 'todo-confirm') return confirmTodo(item, body)
    const to = reachable(item.owner)
    if (to.error) return { ok: false, error: to.error }
    return send(to.inst, { kind, itemId: item.id, args: argsFor(kind, body, via, item) })
  }

  /**
   * trusted (todo-link, no followUp): requireConfirm and source are read, and a workspace is not started but handed to the coordinator as the
   * waiting card's choice (its hub id, which is what the list given with it holds); the item is moved to that app by todo-confirm.
   */
  async function addTodo(body, caller, role, { trusted = false } = {}) {
    const wanted = text(body.workspaceId)
    // Pasted images are the desktop form's (files on this PC): a phone never sends any, and what it sends as images is dropped.
    const base = { text: body.text, sparc: body.sparc === true, ...(typeof body.effort !== 'string' || !body.effort ? {} : { effort: body.effort }), ...(role !== 'device' && body.images !== undefined && body.images !== null ? { images: body.images } : {}) }
    const link = checkLinkOptions(trusted ? { source: body.source, requireConfirm: body.requireConfirm } : {})
    if (!link.ok) return { ok: false, error: link.error }
    const linked = { ...(link.requireConfirm === true ? { requireConfirm: true } : {}), ...(link.source ? { source: link.source } : {}) }
    const waiting = link.requireConfirm === true
    // An app that predates requireConfirm (protocol 1) drops the flag and would start the session at once.
    const tooOld = (inst) => waiting && !(inst.protocol >= 2)
    if (wanted !== undefined) {
      const target = findWorkspace(wanted)
      if (!target) return { ok: false, error: instances.list().some((i) => i.state === 'online') ? 'unknown-workspace' : 'no-registry' }
      const to = reachable(target.inst.id)
      if (to.error) return { ok: false, error: to.error }
      if (!waiting) return send(to.inst, { kind: 'todo-start', args: { ...base, ...(link.source ? { source: link.source } : {}), workspaceId: target.workspaceId } })
      const coordinator = instances.coordinator(caller)
      if (!coordinator) return { ok: false, error: 'no-registry' }
      if (tooOld(coordinator)) return { ok: false, error: 'coordinator-too-old' }
      return send(coordinator, { kind: 'todo-suggest', args: { ...base, ...linked, workspaceId: instances.short(target.inst.id) + '/' + target.workspaceId, workspaces: instances.workspaces({ caller: coordinator.id, full: true }) } })
    }
    const coordinator = instances.coordinator(caller)
    if (!coordinator) return { ok: false, error: 'no-registry' }
    if (tooOld(coordinator)) return { ok: false, error: 'coordinator-too-old' }
    return send(coordinator, { kind: 'todo-suggest', args: { ...base, ...linked, workspaces: instances.workspaces({ caller: coordinator.id, full: true }) } })
  }

  /** Start (or retry) a todo: in a workspace of its own instance as a todo-start there, in another instance's by moving the item. */
  async function confirmTodo(item, body) {
    if (item.type !== 'todo') return { ok: false, error: reachable(item.owner).error ?? 'not-todo' } // an unreachable owner is told first, like every owner action
    if (item.kind === 'followup') return followUps.confirm(item, body)
    const wanted = text(body.workspaceId) ?? text(item.workspaceId) ?? text(item.suggested?.workspaceId)
    if (!wanted) return { ok: false, error: 'no-workspace' }
    const found = findWorkspace(wanted)
    const prefixed = /^[A-Za-z0-9]{4}\//.test(wanted) && instances.list().some((i) => instances.short(i.id) === wanted.slice(0, 4))
    if (!found && prefixed) return { ok: false, error: 'unknown-workspace' }
    const target = found ?? { inst: instances.get(item.owner), workspaceId: wanted }
    const to = reachable(target.inst?.id)
    if (to.error) return { ok: false, error: to.error }
    if (to.inst.id === item.owner) return send(to.inst, { kind: 'todo-start', itemId: item.id, args: { workspaceId: target.workspaceId } })
    // The new owner must be the owner before it reports what it does with the item.
    const previous = item.owner
    store.setOwner(item.id, to.inst.id)
    const result = await send(to.inst, { kind: 'todo-start', itemId: item.id, args: { workspaceId: target.workspaceId, item: store.get(item.id) } })
    if (!result.ok) { store.setOwner(item.id, previous); return result }
    tell(previous, { op: 'drop', id: item.id })
    return result
  }

  return {
    /** The efforts of the default model of the coordinator app for the New todo form (the phone has no app of its own): the app's answer, or an empty list when there is none or it fails. */
    async modelEfforts(caller) {
      const coordinator = instances.coordinator(caller)
      if (!coordinator) return { ok: true, efforts: [] }
      const result = await send(coordinator, { kind: 'model-efforts' })
      return result?.ok === true && Array.isArray(result.efforts) ? result : { ok: true, efforts: [] }
    },
    /** The sessions of every online app for the follow-up form's dropdown (no snippets): { sessions, skippedApps }. */
    followUpSessions: (caller) => followUps.sessionList(caller),
    /** @param {{ role?: string, caller?: string }} [ctx] role 'device' is the phone, any other credential the desktop (D8). */
    async act(kind, body, { role, caller } = {}) {
      // The three link options come only through todo-link (desktop role; the plugin's own queue): every 'todo' is stripped here, once, whatever route it came by.
      if (kind === 'todo') { const plain = stripLinkOptions(body); return plain.followUp !== undefined && plain.followUp !== null ? followUps.add(plain, caller, role) : addTodo(plain, caller, role) }
      if (kind === 'todo-link') return body.followUp !== undefined && body.followUp !== null ? followUps.add(body, caller, role, { trusted: true }) : addTodo(body, caller, role, { trusted: true })
      // The phone's dictation cleanup has no item: the coordinator app (it has a model; the phone has no app of its own) cleans the text.
      if (kind === 'dictation-clean') {
        const coordinator = instances.coordinator(caller)
        // hub.act is a shared entry: the same cap and language shape as hub/http.js are applied here, so no caller can send the app an oversized text or a free-form language.
        if (typeof body.text === 'string' && body.text.trim().length > MAX_DICTATION) return { ok: false, error: 'too-long' }
        if (!coordinator) return { ok: false, error: 'no-registry' }
        return send(coordinator, { kind: 'dictation-clean', args: { text: body.text, ...(typeof body.lang === 'string' && LANG_TAG.test(body.lang) ? { lang: body.lang } : {}) } })
      }
      const id = String(body.id)
      if (HUB_LOCAL.includes(kind)) return hubLocal(kind, id)
      if (kind === 'discard') return role === 'device' ? { ok: false, error: 'desktop-only' } : discard(id)
      const item = store.get(id)
      if (!item) return { ok: false, error: 'not-found' }
      // A todo has no session of its own yet, whatever its sessionId says. A follow-up that was SENT has (the session it went to), but only the desktop may read or post into it: a phone may ask for a message to any session of any app, and gets no window into it.
      if (item.type === 'todo' && (kind === 'thread' || kind === 'post') && (role === 'device' || !isSentFollowUp(item))) return { ok: false, error: kind === 'thread' ? 'no-session' : 'not-a-session' }
      if (OWNER_ACTIONS[kind] === true && item.status !== 'open') return { ok: false, error: 'not-open' }
      const via = role === 'device' ? 'phone' : 'desktop'
      const refused = guard(kind, item, body, via)
      if (refused) return refused
      if (kind === 'hold-release' && item.type === 'onhold' && ownerGone(item)) return releaseOrphanHold(item)
      if (kind === 'todo-cancel' && item.type === 'todo' && item.owner !== undefined && ownerGone(item)) return cancelOrphanTodo(item)
      if (item.status === 'open' && (item.owner === undefined || goneOwnedTakeover(kind, item))) return actOnOrphan(kind, item, body, via, caller)
      return runOwned(kind, item, body, via)
    },
  }
}
