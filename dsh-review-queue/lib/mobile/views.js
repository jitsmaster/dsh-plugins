/** Phone views (Preact + htm, no build step). Card logic comes from the shared core (api.js getCore()). */
import { Component, h, html, useState, useEffect, useLayoutEffect, useRef } from './vendor/preact-htm.js'
import { createBrowserReadAloud, readAloudVisible } from './read-aloud.js'
import { state, subscribe, set, clearFresh, act, getCore, fetchTtsChunk, loadWorkspaces, loadEfforts, loadFollowSessions, startTodo, NEW_TODO_ID, loadThread, loadEarlier, postFollowUp, startThreadPolling, stopThreadPolling, saveNow, rememberDetail, markAiSeen, swipeReview, undoSwipe, dismissUndo, subscribeUndo, cleanDictation } from './api.js'
import { isSwipeable, swipeCommitted, swipeIntent, swipeProgress, SWIPE_START_PX } from './swipe.js'
import { applyCleaned, cleanFailureNote, cleanWorthy, dictatedPart } from './punctuation.js'
import { detailOpen } from './toggles.js'
import { HOLD_MS, holdState } from './hold.js'
import { PairView } from './pairing.js'
import { SettingsView } from './settings.js'
import { backHref, cardError, groupedRows, heldView, listModel, markWrongView, navCounts, nextItemRoute, nextTabIndex, pausedNote, pausedView, resolvedNavLabel, rowBadges, screenFor, todoCancelBody, todoCardModel, todoConfirmBody } from './model.js'
import { viewIssue } from './view-guard.js'
import { platformInfo, installHint, isStandalone } from './platform.js'
import { createDictation } from './dictation.js'
import { bubbleChanged, canPost, createDraftBuffer, hasThread, isNearBottom, scrollPlan } from './thread.js'
import { FOLLOWUP_HINT, FOLLOWUP_MAX, FOLLOWUP_QUERY_PLACEHOLDER, FOLLOWUP_TEXT_PLACEHOLDER, TODO_MAX, effortChoices, effortName, isFollowUpDraft, newTodoPayload, todoErrorText, withTodoMode, workspaceChoices, workspacesNote } from './todo-form.js'

export function useStore() {
  const [, tick] = useState(0)
  const seen = useRef(state.version)
  seen.current = state.version
  useEffect(() => {
    // The effect runs after the first paint: an update that landed in between (a fast local snapshot) would be missed for good,
    // so catch up once when the version moved on since this render.
    if (state.version !== seen.current) tick((n) => n + 1)
    return subscribe(() => tick((n) => n + 1))
  }, [])
  return state
}
/** The Undo toast of the last swipe review, on its own channel (api.js subscribeUndo) so a toast change re-renders only the toast. */
export function useUndo() {
  const [u, setU] = useState(state.undo)
  useEffect(() => { setU(state.undo); return subscribeUndo(setU) }, [])
  return u
}
export function useRoute() {
  const read = () => location.hash.replace(/^#/, '') || '/'
  const [route, setRoute] = useState(read())
  // A sheet belongs to the screen it was opened on: moving to another screen closes it.
  useEffect(() => { const f = () => { if (state.sheet) set({ sheet: null }); setRoute(read()) }; window.addEventListener('hashchange', f); return () => window.removeEventListener('hashchange', f) }, [])
  return route
}
const go = (path) => { location.hash = path }
/** Opens the highest-priority open card other than `id` (and the `exclude` ids the same action resolved), else the list. */
const goNext = (id, exclude) => go(nextItemRoute(getCore(), state.snap, state.filter, id, state.groupsUi, exclude))
/** Posts an action and, when it worked, opens the highest-priority remaining card (else the list). True on success, like act. */
async function actGo(path, body, id, exclude) {
  if (!(await act(path, body, id))) return false
  goNext(id, exclude)
  return true
}

const now = () => Date.now() + state.skew
const ageOf = (item, key = 'createdAt') => getCore().fmtAge(now() - (item[key] || 0))

// ---- small pieces -------------------------------------------------------------------------------------------------

function Chip({ type, item }) { return html`<span class=${'chip ' + type}>${item ? getCore().itemTypeLabel(item) : getCore().typeLabel(type)}</span>` }

export function inlineNodes(s) {
  return getCore().mdInline(s).map((tok) => {
    if (tok.t === 'b') return html`<strong>${tok.text}</strong>`
    if (tok.t === 'bu') return html`<strong class="action">${tok.text}</strong>`
    if (tok.t === 'i') return html`<em>${tok.text}</em>`
    if (tok.t === 'code') return html`<code>${tok.text}</code>`
    if (tok.t === 'a') return html`<a href=${tok.href} target="_blank" rel="noopener noreferrer">${tok.text}</a>`
    return tok.text
  })
}

/** A plain text with its action items (<u>**...**</u>) as emphasis; nothing else in it is read as markdown (question, option, reason and message text). */
export function ActionText({ text }) {
  return getCore().actionTokens(text).map((tok) => (tok.t === 'bu' ? html`<strong class="action">${tok.text}</strong>` : tok.text))
}

export function Md({ text }) {
  const c = getCore()
  const inline = inlineNodes
  return html`<div class="md">${c.mdBlocks(text).map((b) => {
    if (b.t === 'h') return html`<div class=${'h h' + Math.min(b.level, 3)}>${inline(b.text)}</div>`
    if (b.t === 'ul') return html`<ul>${b.items.map((i) => html`<li>${inline(i)}</li>`)}</ul>`
    if (b.t === 'ol') return html`<ol>${b.items.map((i) => html`<li>${inline(i)}</li>`)}</ol>`
    if (b.t === 'q') return html`<blockquote>${inline(b.text)}</blockquote>`
    if (b.t === 'code') return html`<pre><code>${b.text}</code></pre>`
    return html`<p>${inline(b.text)}</p>`
  })}</div>`
}

/** Press and hold for `HOLD_MS` to confirm; letting go early cancels. Pointer or keyboard (Space / Enter). */
export function HoldButton({ label, onDone, disabled }) {
  const [progress, setProgress] = useState(0)
  const start = useRef(0)
  const raf = useRef(0)
  const stop = () => { cancelAnimationFrame(raf.current); start.current = 0; setProgress(0) }
  const tick = () => {
    if (!start.current) return
    const s = holdState(start.current, performance.now(), HOLD_MS)
    setProgress(s.progress)
    if (s.done) { start.current = 0; setProgress(0); onDone(); return }
    raf.current = requestAnimationFrame(tick)
  }
  const down = () => { if (disabled || start.current) return; start.current = performance.now(); raf.current = requestAnimationFrame(tick) }
  useEffect(() => stop, [])
  return html`<button class="btn bad hold" disabled=${disabled} style=${{ '--p': progress }}
    onPointerDown=${down} onPointerUp=${stop} onPointerLeave=${stop} onPointerCancel=${stop} onContextMenu=${(e) => e.preventDefault()}
    onKeyDown=${(e) => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) { e.preventDefault(); down() } }} onKeyUp=${stop}>
    <span class="fill"></span><span class="lbl">${progress > 0 ? 'Keep holding…' : label}</span></button>`
}

/** Bottom sheet: what is about to happen, in full, and a confirm button (a risky action asks for a hold instead of a tap). */
const FOCUSABLE = 'button:not([disabled]),input:not([disabled]),textarea:not([disabled]),select:not([disabled]),[href],[tabindex]:not([tabindex="-1"])'
let sheetOpener = null
/** The ref of every sheet (one stable function, so it runs only when a sheet appears or goes): the focus moves to its first control, and back to what had it when the sheet closes. */
function sheetRef(node) {
  if (node) {
    sheetOpener = document.activeElement
    const first = node.querySelectorAll(FOCUSABLE)[0]
    if (first && first.focus) first.focus()
  } else {
    const back = sheetOpener
    sheetOpener = null
    if (back && back.focus) back.focus()
  }
}
/** Keeps Tab inside the sheet (it is modal); Esc cancels it. */
function sheetKey(e, onCancel) {
  if (e.key === 'Escape') { e.preventDefault(); onCancel(); return }
  if (e.key !== 'Tab' || !e.currentTarget || !e.currentTarget.querySelectorAll) return
  const root = e.currentTarget
  const list = Array.from(root.querySelectorAll(FOCUSABLE))
  if (!list.length) { e.preventDefault(); return }
  const a = document.activeElement
  const outside = !a || !root.contains(a)
  if (e.shiftKey ? (outside || a === list[0]) : (outside || a === list[list.length - 1])) { e.preventDefault(); list[e.shiftKey ? list.length - 1 : 0].focus() }
}
export function Sheet({ title, lines = [], mono, risks = [], confirmLabel, hold, onConfirm, onCancel, children, confirmDisabled, choices, error }) {
  return html`<div class="scrim" onClick=${(e) => { if (e.target === e.currentTarget) onCancel() }}>
    <div class="sheet" role="dialog" aria-modal="true" aria-label=${title} ref=${sheetRef} onKeyDown=${(e) => sheetKey(e, onCancel)}>
      <h3>${title}</h3>
      ${risks.length ? html`<div class="risks">${risks.map((r) => html`<span class="risk">⚠ ${r.label}</span>`)}</div>` : null}
      ${lines.map((l) => html`<div class="sub">${l}</div>`)}
      ${mono ? html`<pre class="mono">${mono}</pre>` : null}
      ${children || null}
      ${error ? html`<div class="err" role="alert">${error}</div>` : null}
      <div class="row">
        ${choices ? choices.map((c, i) => html`<button key=${c.label} class=${'btn' + (i === 0 ? ' pri' : '')} disabled=${c.disabled} onClick=${c.onClick}>${c.label}</button>`)
          : hold ? html`<${HoldButton} label=${'Hold to ' + confirmLabel.toLowerCase()} onDone=${onConfirm} />` : html`<button class="btn pri" disabled=${confirmDisabled} onClick=${onConfirm}>${confirmLabel}</button>`}
        <button class="btn" onClick=${onCancel}>Cancel</button>
      </div>
    </div></div>`
}

function ReadAloud({ item }) {
  // The PC's local TTS first (WAV chunks from the hub), the phone's own engine (Chrome's speechSynthesis = the device's TextToSpeech) when the PC cannot be reached.
  // iPhone / iPad: no Read aloud button at all. The hooks run first so their order never depends on the item.
  const ios = platformInfo({ userAgent: navigator.userAgent, maxTouchPoints: navigator.maxTouchPoints }).ios
  const [mode, setMode] = useState('idle')
  const player = useRef(null)
  if (!player.current) player.current = createBrowserReadAloud({ fetchChunk: fetchTtsChunk, onChange: setMode })
  useEffect(() => () => player.current.stop(), [item.id]) // leaving the screen or showing another card stops the read
  if (!readAloudVisible({ ios, hasLocalEngine: typeof speechSynthesis !== 'undefined', hasAudio: typeof Audio !== 'undefined', hasText: !!item.spoken })) return null
  const on = mode !== 'idle'
  const toggle = () => { if (on) player.current.stop(); else player.current.start(item) }
  return html`<button class="btn" aria-pressed=${on} onClick=${toggle}>${mode === 'loading' ? '… Loading' : on ? '■ Stop' : '▶ Read aloud'}</button>`
}

/**
 * Dictation button next to a free-text box: tap to listen, tap again to stop. The recognised text goes to onText (the box's draft setter),
 * after the text already in the box; the user reviews it and presses the normal Send button. Hidden when the browser cannot do speech to text.
 * The owner can halt the dictation (the ref `halt` is filled with a function): the composer does before it posts. It also halts by itself when the
 * button gets disabled (a post or an answer is running) and when it is removed: a result that lands after that must not reach the box.
 */
function Mic({ text, onText, disabled, halt }) {
  const [on, setOn] = useState(false)
  const [problem, setProblem] = useState(null)
  const [cleaning, setCleaning] = useState(false)
  const [undo, setUndo] = useState(null) // { after, before }: the text after the model cleanup and the text it replaced
  const latest = useRef(onText)
  latest.current = onText
  const live = useRef(text) // the box text as of the last render: a cleaned answer is applied only when the box is still what was sent
  live.current = text
  const seq = useRef(0) // bumped by every new dictation, halt and unmount: an answer of an older run is dropped
  const mounted = useRef(true)
  const dictation = useRef(undefined)
  const ending = useRef(null)
  const abortRef = useRef(null) // aborts the cleanup request in flight (its answer would be dropped anyway). That only closes this phone's fetch: with a hub the paid model call runs on until it ends (the app's command lane then runs a newer cleanup after it)
  // After a dictation ends (stop pressed or silence), a dictated part of 3+ words is tidied by the PC's Haiku (POST via api.cleanDictation).
  // The local punctuation text stays in the box meanwhile; on failure or a changed box it simply stays.
  ending.current = ({ base, text: sent, lang }) => {
    const part = dictatedPart(base, sent)
    if (!cleanWorthy(part)) return
    const mine = ++seq.current
    abortRef.current?.abort() // a request of an older run is cancelled; this one gets a fresh controller
    const ac = (abortRef.current = new AbortController())
    setUndo(null)
    setCleaning(true)
    cleanDictation(part, lang, ac.signal).then((res) => {
      if (!mounted.current || mine !== seq.current) return
      setCleaning(false)
      if (!res.ok) { const note = cleanFailureNote(res.error); if (note) setProblem(note); return }
      const next = applyCleaned({ base, sent, current: live.current, cleaned: res.text })
      if (next === null) return
      setUndo({ after: next, before: sent })
      latest.current(next)
    })
  }
  // iOS words the permission errors differently (Settings > Safari, Siri & Dictation).
  const ios = platformInfo({ userAgent: navigator.userAgent, maxTouchPoints: navigator.maxTouchPoints }).ios
  if (dictation.current === undefined) dictation.current = createDictation({ win: window, ios, onText: (t) => latest.current(t), onState: setOn, onError: setProblem, onEnd: (info) => ending.current(info) })
  const d = dictation.current
  const drop = () => { seq.current++; abortRef.current?.abort(); setCleaning(false) } // forget a cleanup in flight and cancel its request (seq changed, so an aborted result is discarded, no failure note)
  if (halt) halt.current = () => { if (d) { drop(); d.halt() } }
  useEffect(() => { if (disabled && d) drop(), d.halt() }, [disabled]) // a post or an answer is running: nothing more may reach the box
  useEffect(() => () => { mounted.current = false; drop(); if (d) d.halt() }, []) // leaving the screen releases the microphone, and a late result lands nowhere (mounted starts true)
  if (!d) return null
  const start = () => { drop(); setUndo(null); d.start(text) }
  const undoClean = () => { if (undo && live.current === undo.after) latest.current(undo.before); setUndo(null) }
  return html`<div class="micwrap">
    <button class=${'btn mic' + (on ? ' on' : '')} type="button" aria-pressed=${on} aria-label=${on ? 'Stop dictation' : 'Dictate'} disabled=${disabled}
      onClick=${() => (on ? d.stop() : start())}>${on ? '■' : '🎤'}</button>
    <div class=${cleaning ? 'sub' : ''} role="status">${cleaning ? 'Cleaning…' : ''}</div>
    ${undo && text === undo.after && !cleaning ? html`<button class="btn sub undo" type="button" onClick=${undoClean}>Undo</button>` : null}
    ${problem ? html`<div class="sub" role="status">${problem}</div>` : null}
  </div>`
}

// ---- item bodies ------------------------------------------------------------------------------------------------

function QuestionBody({ item, path = '/v1/answer', sendLabel = 'Send answer' }) {
  const c = getCore()
  const st = useStore()
  const questions = item.payload.questions || []
  const drafts = st.drafts[item.id] || {}
  const busy = st.busy[item.id]
  // Read the live drafts: dictation updates a box many times a second, between two renders.
  const setDraft = (qid, next) => set({ drafts: { ...state.drafts, [item.id]: { ...(state.drafts[item.id] || {}), [qid]: next } } })
  const answers = c.buildAnswers(questions, drafts)
  const note = path === '/v1/answer' ? c.detachedNote(item) : undefined
  const send = async () => { if (await act(path, { id: item.id, answers }, item.id)) { set({ drafts: { ...state.drafts, [item.id]: undefined } }); if (path === '/v1/answer') goNext(item.id) } }
  return html`<div>
    ${note ? html`<div class="sub">${note}</div>` : null}
    ${questions.map((q) => {
      const d = drafts[q.id] || { selected: [], custom: '' }
      return html`<div class="q" key=${q.id}>
        ${q.header ? html`<div class="sub"><${ActionText} text=${q.header} /></div>` : null}
        <div class="qtext"><${ActionText} text=${q.question} /></div>
        ${(q.options || []).map((o) => html`<button class=${'opt' + (d.selected.includes(o.label) ? ' on' : '')} disabled=${busy} aria-pressed=${d.selected.includes(o.label)}
          onClick=${() => setDraft(q.id, c.toggleChoice(d, o.label, !!q.multiSelect))}>
          <span class="mark">${d.selected.includes(o.label) ? (q.multiSelect ? '☑' : '◉') : (q.multiSelect ? '☐' : '○')}</span>
          <span><span>${c.recommended(q, o.label) ? '★ ' : ''}${o.label}</span>${o.description ? html`<div class="d"><${ActionText} text=${o.description} /></div>` : null}</span></button>`)}
        <div class="inwrap">
          <textarea class="input" rows="2" placeholder="Other answer…" aria-label="Other answer" value=${d.custom || ''} disabled=${busy} onInput=${(e) => setDraft(q.id, { selected: q.multiSelect ? d.selected : [], custom: e.target.value })}></textarea>
          <${Mic} text=${d.custom || ''} disabled=${busy} onText=${(t) => setDraft(q.id, { selected: q.multiSelect ? d.selected : [], custom: t })} />
        </div>
      </div>`
    })}
    <div class="row"><button class="btn pri" disabled=${!answers || busy} onClick=${send}>${busy ? 'Sending…' : sendLabel}</button></div>
    ${!answers ? html`<div class="sub">Pick an option or type an answer for every question.</div>` : null}
  </div>`
}

function PermissionBody({ item }) {
  const c = getCore()
  const st = useStore()
  const [ask, setAsk] = useState(null) // 'approve' | 'similar'
  const busy = st.busy[item.id]
  const p = item.payload || {}
  const risks = item.risks || []
  const same = c.similarCount(st.snap ? st.snap.open : [], item)
  const command = p.detail && p.detail !== p.summary ? p.detail : p.summary || p.toolName
  const approve = async (extra) => { setAsk(null); await actGo('/v1/approve', { id: item.id, via: 'phone', confirmed: true, ...extra }, item.id) }
  const approveAll = async () => { setAsk(null); await actGo('/v1/approve-similar', { id: item.id, via: 'phone', confirmed: true }, item.id, c.similarIds(st.snap ? st.snap.open : [], item)) }
  return html`<div>
    ${risks.length ? html`<div class="risks">${risks.map((r) => html`<span class="risk">⚠ ${r.label}</span>`)}</div>` : null}
    <pre class="mono">${command}</pre>
    ${p.reason ? html`<div class="sub"><${ActionText} text=${p.reason} /></div>` : null}
    <div class="row">
      <button class="btn pri" disabled=${busy} onClick=${() => setAsk('approve')}>Approve…</button>
      <button class="btn bad" disabled=${busy} onClick=${() => actGo('/v1/deny', { id: item.id }, item.id)}>Deny</button>
    </div>
    ${same > 1 ? html`<div class="row"><button class="btn" disabled=${busy} onClick=${() => setAsk('similar')}>Approve all ${same} identical…</button></div>` : null}
    ${ask === 'approve' ? html`<${Sheet} title="Approve this request?" lines=${[(item.sessionTitle || 'A session') + ' wants to run:']} mono=${command} risks=${risks}
      confirmLabel="Approve" hold=${risks.length > 0} onConfirm=${() => approve(risks.length ? { held: true } : {})} onCancel=${() => setAsk(null)} />` : null}
    ${ask === 'similar' ? html`<${Sheet} title=${'Approve all ' + same + ' identical?'} lines=${['Same session, tool and command:']} mono=${command} confirmLabel="Approve all" onConfirm=${approveAll} onCancel=${() => setAsk(null)} />` : null}
  </div>`
}

/** The AI's suggested decision of a done card: its text and one option button each; tapping an option fills the reply draft (the composer sends it). Hook-free. */
export function DecisionOptions({ item, st }) {
  const d = item && item.decision
  if (!d || !d.text) return null
  const reply = (st.replies && st.replies[item.id]) || ''
  const busy = !!(st.busy && st.busy[item.id])
  const options = Array.isArray(d.options) ? d.options.filter((o) => typeof o === 'string') : []
  return html`<div class="decision" data-decision=${item.id}>
    <div class="text" style="font-weight:600">${String(d.text)}</div>
    <div class="sub">AI-suggested</div>
    ${options.map((o) => html`<button key=${o} type="button" class=${'opt' + (reply === o ? ' on' : '')} data-decision-opt=${o} disabled=${busy} aria-pressed=${reply === o}
      onClick=${() => set({ replies: { ...state.replies, [item.id]: o } })}><span class="mark">${reply === o ? '◉' : '○'}</span><span>${o}</span></button>`)}
  </div>`
}

function CompletedBody({ item }) {
  const st = useStore()
  const busy = st.busy[item.id]
  const [askFollow, setAskFollow] = useState(false) // the Follow handoff confirm sheet
  const replyDefault = ((item.payload && item.payload.reply) || '').length < 1500 // a short reply starts open, a long one closed, until the user chooses
  // Writing back to the session is the composer under the card (ItemView): this body keeps the summary, the full reply and Reviewed.
  return html`<div>
    <div class="text" style="white-space:pre-line">${item.summary ? inlineNodes(item.summary) : 'Finished.'}</div>
    <${DecisionOptions} item=${item} st=${st} />
    ${item.payload && item.payload.reply ? html`<details open=${detailOpen(st.toggles, item.id, 'reply', replyDefault)} onToggle=${(e) => rememberDetail(item.id, 'reply', e.currentTarget.open, replyDefault)}><summary class="sub">Full reply</summary><${Md} text=${item.payload.reply} /></details>` : null}
    <div class="row">
      <button class="btn" disabled=${busy} onClick=${() => actGo('/v1/reviewed', { id: item.id }, item.id)}>Reviewed</button>
      ${getCore().handoffFollowable(item) ? html`<button class="btn" disabled=${busy} title="Open a new session that resumes this handoff (SPARC)" onClick=${() => setAskFollow(true)}>Follow handoff</button>` : null}
      <${ArchiveSessionButton} item=${item} inline onDone=${(same) => goNext(item.id, same)} />
      <${OnHoldButton} item=${item} />
    </div>
    <${OnHoldForm} item=${item} />
    ${askFollow ? html`<${Sheet} title="Follow this handoff?" lines=${['Open a new session that resumes this handoff and archive this one?']} confirmLabel="Follow handoff"
    onConfirm=${async () => { setAskFollow(false); await actGo('/v1/follow-handoff', { id: item.id, confirmed: true }, item.id, getCore().sessionIds(st.snap ? st.snap.open : [], item)) }} onCancel=${() => setAskFollow(false)} />` : null}
  </div>`
}

function ArchiveBody({ item }) {
  const st = useStore()
  const [ask, setAsk] = useState(false)
  const busy = st.busy[item.id]
  const reason = (item.payload && item.payload.reason) || ''
  return html`<div>
    <div class="text">This session asks to be archived.</div>
    ${reason ? html`<div class="sub">Reason: ${reason}</div>` : null}
    <div class="row">
      <button class="btn pri" disabled=${busy} onClick=${() => setAsk(true)}>${busy ? 'Archiving…' : 'Archive session…'}</button>
      <button class="btn" disabled=${busy} onClick=${() => actGo('/v1/reviewed', { id: item.id }, item.id)}>Keep session</button>
    </div>
    ${ask ? html`<${Sheet} title="Archive this session?" lines=${[item.sessionTitle || 'This session', 'Anything it is still running is stopped.']} confirmLabel="Archive"
      onConfirm=${async () => { setAsk(false); await actGo('/v1/archive', { id: item.id }, item.id, getCore().sessionIds(state.snap ? state.snap.open : [], item)) }} onCancel=${() => setAsk(false)} />` : null}
  </div>`
}

/** A /dream proposal: summary, change list, report path; Apply (after a confirm sheet, it writes memory files) or Reject (nothing is written before Apply). */
function DreamBody({ item }) {
  const st = useStore()
  const [ask, setAsk] = useState(false)
  const busy = st.busy[item.id]
  const p = item.payload || {}
  const changes = Array.isArray(p.changes) ? p.changes : []
  return html`<div>
    <div class="text">${p.summary || 'Memory changes proposed.'}</div>
    ${changes.length ? html`<ul class="sub">${changes.map((c, i) => html`<li key=${i}>${String(c.op || '').toUpperCase() + ' ' + c.file + ': ' + c.title}</li>`)}</ul>` : null}
    ${p.reportPath ? html`<div class="sub">Full diff and quoted evidence: ${p.reportPath}</div>` : null}
    <div class="row">
      <button class="btn pri" disabled=${busy} onClick=${() => setAsk(true)}>${busy ? 'Applying…' : 'Apply…'}</button>
      <button class="btn" disabled=${busy} onClick=${() => actGo('/v1/dream-decide', { id: item.id, decision: 'reject' }, item.id)}>Reject</button>
    </div>
    ${ask ? html`<${Sheet} title="Apply these memory changes?" lines=${[changes.length + ' change' + (changes.length === 1 ? '' : 's') + ' will be written.', 'The full diff is in the report on the computer; replaced files are backed up first.']} confirmLabel="Apply"
      onConfirm=${async () => { setAsk(false); await actGo('/v1/dream-decide', { id: item.id, decision: 'apply' }, item.id) }} onCancel=${() => setAsk(false)} />` : null}
  </div>`
}

/** The PR status digest: one line per polling session and a Reviewed button only (same lines as the desktop card, from the shared core). */
function PrStatusBody({ item }) {
  const st = useStore()
  const busy = st.busy[item.id]
  const lines = getCore().prStatusLines(item.payload, Date.now())
  return html`<div>
    <div class="text">${lines[0]}</div>
    ${lines.slice(1).map((line, n) => html`<div class="sub" key=${n}>${line}</div>`)}
    <div class="row">
      <button class="btn pri" disabled=${busy} onClick=${() => actGo('/v1/reviewed', { id: item.id }, item.id)}>Reviewed</button>
    </div>
  </div>`
}

function PrMergedBody({ item }) {
  const st = useStore()
  const [ask, setAsk] = useState(false)
  const busy = st.busy[item.id]
  const p = item.payload || {}
  const followUps = p.followUps || []
  return html`<div>
    <div class="text">Pull request ${p.prId} is merged.</div>
    <div class="sub">${followUps.length ? (followUps.length === 1 ? 'Follow-up session told to start: ' : 'Follow-up sessions told to start: ') + followUps.map((f) => f.title || f.id).join(', ') : 'No follow-up session was waiting for this PR.'}</div>
    <div class="row">
      <button class="btn pri" disabled=${busy} onClick=${() => setAsk(true)}>${busy ? 'Archiving…' : 'Archive session…'}</button>
      <button class="btn" disabled=${busy} onClick=${() => actGo('/v1/reviewed', { id: item.id }, item.id)}>Keep session</button>
    </div>
    ${ask ? html`<${Sheet} title="Archive this session?" lines=${[item.sessionTitle || 'The PR session', 'Anything it is still running is stopped.']} confirmLabel="Archive"
      onConfirm=${async () => { setAsk(false); await actGo('/v1/archive', { id: item.id }, item.id, getCore().sessionIds(state.snap ? state.snap.open : [], item)) }} onCancel=${() => setAsk(false)} />` : null}
  </div>`
}

/**
 * A todo waiting for the user (awaiting confirmation, or failed): the suggested workspace (a follow-up: the suggested session), a dropdown
 * preselected like the desktop, Start (a follow-up: Send; Retry when failed) and Cancel. Starting ("Sending…" for a follow-up), started and
 * cancelled are read-only text.
 */
function TodoBody({ item }) {
  const st = useStore()
  const [pick, setPick] = useState('')
  const busy = st.busy[item.id]
  const m = todoCardModel(getCore(), item, st.workspaces, pick || undefined)
  useEffect(() => { if (m.needsWorkspaces && !state.workspaces) loadWorkspaces() }, [m.needsWorkspaces])
  const start = async () => { await actGo('/v1/todo-confirm', todoConfirmBody(item, m.selected), item.id) }
  const cancel = async () => { await actGo('/v1/todo-cancel', todoCancelBody(item), item.id) }
  return html`<div>
    <div class="text">${m.text}</div>
    ${m.sparc ? html`<div class="sub">Use SPARC</div>` : null}
    ${m.effort ? html`<div class="sub">Effort: ${effortName(st.efforts, m.effort)}</div>` : null}
    ${m.line ? html`<div class=${m.failed ? 'err' : 'sub'}>${m.line}</div>` : null}
    ${m.sourceLine ? html`<div class="sub">${m.sourceLine}</div>` : null}
    ${m.modeLine ? html`<div class="sub">${m.modeLine}</div>` : null}
    ${m.canAct ? html`<select class="input" aria-label=${m.selectLabel} value=${m.selected} disabled=${busy} onChange=${(e) => setPick(e.target.value)}>
        ${m.placeholder ? html`<option value="" disabled selected=${!m.selected}>${m.placeholder}</option>` : null}
        ${m.options.map((o) => html`<option key=${o.id} value=${o.id} selected=${o.id === m.selected}>${o.title}</option>`)}
      </select>
      <div class="row">
        <button class="btn pri" disabled=${busy || !m.canStart} onClick=${start}>${busy ? 'Working…' : m.startLabel}</button>
        <button class="btn" disabled=${busy} onClick=${cancel}>Cancel</button>
      </div>` : null}
  </div>`
}

/** A session a restart cut off: the phone shows why it is listed and can Dismiss it (it needs no action); resuming it is done at the PC. */
function PausedBody({ item }) {
  const st = useStore()
  const busy = st.busy[item.id]
  const v = pausedView(getCore(), item, now())
  return html`<div>
    ${v.facts.map((f, i) => html`<div class=${i === 0 ? 'text' : 'sub'} key=${i}>${f}</div>`)}
    ${v.note ? html`<div class="sub">${v.note}</div>` : null}
    <div class="row">
      <button class="btn" disabled=${busy} onClick=${() => actGo('/v1/paused-dismiss', { id: item.id }, item.id)}>Dismiss</button>
      <${OnHoldButton} item=${item} />
    </div>
    <${OnHoldForm} item=${item} />
  </div>`
}

/**
 * Hold (Done and Paused cards): park the session in the On hold tab. The reason is optional. OnHoldButton (Hold…) sits in the row and opens the Hold sheet
 * (state.sheet = { kind: 'hold', id, text: '' }; the reason itself is local to HoldSheet); OnHoldForm, under the row, draws that sheet. Hook-free: the card re-renders on every store change.
 */
/** Opens a bottom sheet for an item (state.sheet = { kind, id, text: '' }; typed text stays in the sheet's own component). An old error of the item is dropped: the sheet shows only what its own action says. */
function openSheet(kind, id) {
  set({ sheet: { kind, id, text: '' }, errors: { ...state.errors, [id]: undefined } })
}
export function OnHoldButton({ item }) {
  return html`<button class="btn" disabled=${!!state.busy[item.id]} onClick=${() => openSheet('hold', item.id)}>Hold…</button>`
}
export function OnHoldForm({ item }) {
  const sh = state.sheet
  if (!sh || sh.kind !== 'hold' || sh.id !== item.id) return null
  return html`<${HoldSheet} item=${item} />`
}
/** Hold… confirmed: posts the hold with the reason, closes the sheet and goes to the list. False (the sheet stays) when it failed. */
export async function confirmHold(item, reason) {
  if (!(await act('/v1/hold', { id: item.id, reason }, item.id))) return false
  set({ sheet: null })
  go('/')
  return true
}
/** The Hold sheet. The reason is typed into this component's own state: a keystroke must not re-render every screen through the store. */
export function HoldSheet({ item }) {
  const [reason, setReason] = useState('')
  const busy = !!state.busy[item.id]
  return html`<${Sheet} title="Put this session on hold?" lines=${['It moves to the On hold tab until it can continue.']} confirmLabel=${busy ? 'Holding…' : 'Put on hold'} confirmDisabled=${busy}
    error=${state.errors[item.id]} onConfirm=${() => confirmHold(item, reason)} onCancel=${() => set({ sheet: null })}>
    <textarea class="input" rows="2" placeholder="Why? (optional, e.g. waiting for the customer)" maxlength="300" aria-label="Reason (optional)" value=${reason} disabled=${busy}
      onInput=${(e) => setReason(e.target.value)}></textarea>
  <//>`
}
/** A session on hold: why, the ticket being watched and when it was last checked; Continue prompts the session now, Release takes it off hold. */
function HeldBody({ item }) {
  const st = useStore()
  const busy = st.busy[item.id]
  const v = heldView(getCore(), item, now())
  return html`<div>
    ${v.facts.map((f, i) => html`<div class=${i === 0 ? 'text' : 'sub'} key=${i}>${f}</div>`)}
    <div class="row">
      <button class="btn pri" disabled=${busy} onClick=${async () => { if (await act('/v1/hold-continue', { id: item.id }, item.id)) go('/onhold') }}>${busy ? 'Working…' : 'Continue'}</button>
      <button class="btn" disabled=${busy} onClick=${async () => { if (await act('/v1/hold-release', { id: item.id }, item.id)) go('/onhold') }}>Release</button>
    </div>
  </div>`
}

// ---- chat thread (docs/mobile.md "Chat thread") ----------------------------------------------------------------------------------

/** One message: the user's text as plain pre-wrapped text on the right, the assistant's rendered as markdown on the left. */
export function Bubble({ m }) {
  const user = m.role === 'user'
  const when = m.pending ? (m.sent ? 'Sent' : 'Sending…') : m.time > 1e12 ? getCore().fmtAge(now() - m.time) : ''
  return html`<div class=${'bubble ' + (user ? 'user' : 'assistant') + (m.pending ? ' pending' : '')}>
    ${user ? html`<div class="utext">${m.text}</div>` : html`<${Md} text=${m.text} />`}
    ${m.truncated ? html`<div class="sub trunc">… the rest of this message is not shown.</div>` : null}
    ${when ? html`<div class="meta">${when}</div>` : null}
  </div>`
}

/** A component that is drawn again only when `changed(oldProps, newProps)` says so (the vendored preact has no memo): a poll that brings nothing new re-renders no bubble. */
function onlyWhen(changed, Inner) {
  return class extends Component {
    shouldComponentUpdate(next) { return changed(this.props, next) }
    render(props) { return h(Inner, props) }
  }
}
const MemoBubble = onlyWhen(bubbleChanged, Bubble)

/**
 * The past conversation of the item's session: newest 40 messages, Load earlier, the 5 s refresh. Conversation mounts it only while its section is
 * open, so the first load and the polling start when the section opens and stop when it closes (or the screen is left).
 */
function ThreadView({ item }) {
  const st = useStore()
  const id = item.id
  const t = st.threads[id]
  const messages = t ? t.messages : []
  const box = useRef(null)
  const near = useRef(true) // was the reader at the bottom before the last change?
  const seen = useRef({ count: 0, lastId: undefined })
  const anchor = useRef(null) // distance from the bottom while an earlier page is loading: the reader keeps their place
  const [pill, setPill] = useState(0)
  const minute = Math.floor(now() / 60000) // the age under a bubble moves on once a minute
  useEffect(() => { loadThread(id); startThreadPolling(id); return () => stopThreadPolling() }, [id])
  const toBottom = () => { const el = box.current; if (el) el.scrollTop = el.scrollHeight }
  useLayoutEffect(() => {
    const el = box.current
    const prev = seen.current
    const last = messages.length ? messages[messages.length - 1] : undefined
    seen.current = { count: messages.length, lastId: last && last.id }
    if (!el || !messages.length) return
    if (anchor.current !== null) { el.scrollTop = el.scrollHeight - anchor.current; if (messages.length > prev.count) anchor.current = null; return }
    if (!prev.count) { toBottom(); near.current = true; return }
    const plan = scrollPlan({ wasNearBottom: near.current, added: messages.length - prev.count, posted: !!last && last.pending === true && last.id !== prev.lastId })
    if (plan.stick) toBottom()
    else if (plan.pill) setPill((n) => n + plan.pill)
  }, [messages])
  // The box can change size without a new message (the card above it shrinks, the keyboard opens): a reader who was at the bottom stays there.
  const shown = messages.length > 0
  useEffect(() => {
    const el = box.current
    if (!el || typeof ResizeObserver === 'undefined') return undefined
    const watcher = new ResizeObserver(() => { if (near.current) toBottom() })
    watcher.observe(el)
    return () => watcher.disconnect()
  }, [shown])
  const earlier = async () => { const el = box.current; if (el) anchor.current = el.scrollHeight - el.scrollTop; await loadEarlier(id); anchor.current = null }
  const onScroll = () => { const el = box.current; if (!el) return; near.current = isNearBottom(el); if (near.current) setPill(0) }
  if (!t || (t.loading && !messages.length)) return html`<div class="thread"><div class="empty" role="status">Loading the conversation…</div></div>`
  if (t.error && !messages.length) return html`<div class="thread"><div class="empty"><div class="err" role="alert">${t.error}</div><div class="row"><button class="btn" onClick=${() => loadThread(id)}>Retry</button></div></div></div>`
  if (!messages.length) return html`<div class="thread"><div class="empty">No messages yet.</div></div>`
  return html`<div class="thread">
    <div class="thread-scroll" ref=${box} onScroll=${onScroll}>
      ${t.hasMore ? html`<button class="btn thread-more" disabled=${t.loadingEarlier} onClick=${earlier}>${t.loadingEarlier ? 'Loading…' : 'Load earlier'}</button>` : null}
      ${messages.map((m) => html`<${MemoBubble} key=${m.id} m=${m} minute=${minute} />`)}
    </div>
    ${pill ? html`<button class="pill" onClick=${() => { toBottom(); near.current = true; setPill(0) }}>↓ ${pill} new message${pill === 1 ? '' : 's'}</button>` : null}
    ${t.error ? html`<div class="thread-note sub" role="status">${t.error}</div>` : null}
  </div>`
}

/** The conversation as a collapsible section below the card's actions: open for done and resolved items, closed where the buttons matter. */
function Conversation({ item, defaultOpen }) {
  const st = useStore()
  const [firstDefault] = useState(defaultOpen) // frozen at the first mount: an item that turns resolved (or reopens) must not open or close the section by itself
  const open = detailOpen(st.toggles, item.id, 'conversation', firstDefault)
  const t = st.threads[item.id]
  const n = t ? t.messages.filter((m) => !m.pending).length : 0
  return html`<details class="conversation" open=${open} onToggle=${(e) => rememberDetail(item.id, 'conversation', e.currentTarget.open, firstDefault)}>
    <summary>Conversation${n ? ' (' + n + (t.hasMore ? '+' : '') + ')' : ''}</summary>
    ${open ? html`<${ThreadView} item=${item} />` : null}
    ${item.status === 'open' && item.type === 'completed' ? null : html`<${ArchiveSessionButton} item=${item} onDone=${(same) => item.status === 'open' ? goNext(item.id, same) : go(backHref())} />`}
  </details>`
}

/**
 * The Archive button of the session history (under the conversation): archives the item's session (POST /v1/archive-session; running work is stopped), after a confirm sheet.
 * Not on the archive-offer and merged-PR cards while they are open (those have their own Archive session button), and on an open item only while the server flags it archivable (no turn running, no open PR).
 */
function ArchiveSessionButton({ item, onDone, inline }) {
  const st = useStore()
  const [ask, setAsk] = useState(false)
  const busy = st.busy[item.id]
  const open = item.status === 'open'
  if (open && (item.type === 'archive' || item.type === 'pr-merged' || item.archivable !== true)) return null // an open item's session is archivable only when the server says so: nothing running, no open PR
  if (!hasThread(item) || (item.resolution && (item.resolution.kind === 'archived' || item.resolution.kind === 'session-ended'))) return null // no session, or already archived
  const parts = html`<button class="btn" disabled=${busy} onClick=${() => setAsk(true)}>${busy ? 'Archiving…' : 'Archive session…'}</button>
    ${ask ? html`<${Sheet} title="Archive this session?" lines=${[item.sessionTitle || 'This session', 'Anything it is still running is stopped.']} confirmLabel="Archive"
      onConfirm=${async () => { setAsk(false); const same = getCore().sessionIds(st.snap ? st.snap.open : [], item); if (await act('/v1/archive-session', { id: item.id }, item.id) && onDone) onDone(same) }} onCancel=${() => setAsk(false)} />` : null}
    ${cardError(st.sheet, item.id, st.errors[item.id]) && !open ? html`<div class="err">${st.errors[item.id]}</div>` : null}`
  // inline: the buttons go straight into the caller's action row (an open Done card); otherwise they get a row of their own.
  return inline ? parts : html`<div class="row">${parts}</div>`
}

/** Grows the box with its text; the style caps it at about five lines (then it scrolls). */
function autoGrow(el) {
  if (!el) return
  el.style.height = 'auto'
  el.style.height = el.scrollHeight + 'px'
}

/**
 * The box under the card: write a follow-up to the session. Enter is a newline; Send posts; the mic only fills the box. While a post runs the
 * box is read-only, not disabled: a disabled box loses the focus and the phone's keyboard closes.
 */
function Composer({ item }) {
  const st = useStore()
  const id = item.id
  const busy = !!st.busy[id]
  const stored = st.replies[id] || ''
  const box = useRef(null)
  const buffer = useRef(null)
  const micHalt = useRef(null) // the Mic fills it: Send halts a running dictation before it posts
  if (buffer.current === null) buffer.current = createDraftBuffer({ read: () => state.replies[id] || '', write: (text) => set({ replies: { ...state.replies, [id]: text } }) })
  const [draft, setShown] = useState(() => buffer.current.value())
  // Typing (and the dictation, which writes many times a second) stays in this component: the store, and so every view, hears of the draft 250 ms after the last change.
  // Dictated text is ignored while a post of this item runs (read live: the recognition calls back between renders): a late result must not come back as a draft.
  const setDraft = (text) => { if (state.busy[id]) return; buffer.current.set(text); setShown(text) }
  const flush = () => buffer.current.flush()
  // A change from outside (an accepted post cleared the draft) is taken over, unless a write of the typed text is waiting.
  useEffect(() => { const next = buffer.current.adopt(stored); if (next !== undefined) setShown(next) }, [stored])
  useEffect(() => {
    const b = buffer.current
    const leave = () => { b.flush(); saveNow() }
    const hidden = () => { if (document.hidden) leave() }
    window.addEventListener('pagehide', leave)
    document.addEventListener('visibilitychange', hidden)
    return () => { window.removeEventListener('pagehide', leave); document.removeEventListener('visibilitychange', hidden); b.dispose() }
  }, [])
  useLayoutEffect(() => autoGrow(box.current), [draft])
  const send = async () => { if (micHalt.current) micHalt.current(); buffer.current.flush(); await postFollowUp(id, state.replies[id] || '') }
  return html`<div class="composer">
    ${cardError(st.sheet, id, st.errors[id]) ? html`<div class="err" role="alert">${st.errors[id]}</div>` : null}
    <div class="composer-row">
      <textarea class="input composer-input" ref=${box} rows="1" placeholder="Message this session…" aria-label="Message to this session" value=${draft} readOnly=${busy}
        onInput=${(e) => setDraft(e.target.value)} onBlur=${flush}></textarea>
      <${Mic} text=${draft} disabled=${busy} onText=${setDraft} halt=${micHalt} />
      <button class="btn pri send" type="button" disabled=${busy || !draft.trim()} onClick=${send}>${busy ? 'Sending…' : 'Send'}</button>
    </div>
  </div>`
}

// ---- AI-resolved items (hook-free: the screens that hold them re-render on every store change) -------------------------

/** The small "AI" badge of a row the AI resolved; an auto-cleared row gets it too, marked and titled so it reads apart from a decision. */
export function AiBadge({ item }) {
  const core = getCore()
  if (core.aiDetail(item)) return html`<span class="chip ai-badge" data-ai-badge=${item.id}>AI</span>`
  return core.isAutoCleared(item) ? html`<span class="chip ai-badge" data-ai-badge=${item.id} data-ai-auto=${item.id} title="Cleared automatically">AI</span>` : null
}

/** What the AI relied on: the quote, the rule and the attention score. */
export function AiDetail({ item }) {
  const d = getCore().aiDetail(item)
  if (!d) return null
  return html`<div class="ai-detail" data-ai-detail=${item.id}>
    ${d.quote ? html`<div class="ai-note">“${d.quote}”</div>` : null}
    <div class="sub">${'Rule: ' + d.ruleName + (d.score !== undefined ? ' · attention ' + d.score : '')}</div>
  </div>`
}

/** Posts a review of an AI decision and, when it went through, closes this item's sheet. False (the sheet stays) when it failed. */
async function postReview(id, body) {
  const ok = await act('/v1/triage-review', { id, ...body }, id)
  if (ok && state.sheet && state.sheet.id === id) set({ sheet: null })
  return ok
}
/** Mark wrong confirmed: sends the correction without surrounding whitespace (never a blank one) and closes the sheet. False when nothing was sent or it failed. */
export function confirmMarkWrong(item, text) {
  const { correction } = markWrongView(item, text, false)
  return correction ? postReview(item.id, { review: 'mark-wrong', text: correction }) : Promise.resolve(false)
}
/** The Mark wrong sheet. The correction is typed into this component's own state (like the Hold reason): a keystroke must not re-render every screen through the store. */
export function MarkWrongSheet({ item }) {
  const [text, setText] = useState('')
  const view = markWrongView(item, text, !!state.busy[item.id])
  return html`<${Sheet} title="Mark this decision wrong" lines=${['What should it have done? Your note is recorded for the rule.']} confirmLabel="Send correction"
    confirmDisabled=${view.confirmDisabled} error=${state.errors[item.id]} onConfirm=${() => confirmMarkWrong(item, text)} onCancel=${() => set({ sheet: null })}>
    <textarea class="input ta" data-ai-correction=${item.id} rows="3" placeholder="What should it have done?" value=${text} onInput=${(e) => setText(e.target.value)}></textarea>
    ${view.unsent ? html`<div class="sub">The answer already went to the session and cannot be unsent; your correction is recorded for the rule.</div>` : null}
  <//>`
}

/**
 * Review of an AI decision: agree, mark it wrong with a correction, or overrule the rule. Mark wrong… and Overrule rule… open the bottom confirm sheet
 * (state.sheet = { kind: 'mark-wrong' | 'overrule', id, text: '' }; the correction is local to MarkWrongSheet); the sheet's button is what posts. Reopen is left to the item view.
 */
export function AiReview({ item }) {
  const r = getCore().aiDetail(item) && item.resolution
  if (!r) return null
  const id = item.id
  const busy = !!state.busy[id]
  const sh = state.sheet && state.sheet.id === id ? state.sheet : null
  const open = (kind) => openSheet(kind, id)
  const close = () => set({ sheet: null })
  const review = (body) => postReview(id, body)
  const canMarkWrong = item.type !== 'paused' && typeof item.sessionId === 'string' && item.sessionId !== '' && !(item.sessionGone === true && item.status !== 'open') // the reply path refuses the others too
  return html`<div class="ai-review">
    <div class="row">
      ${!r.review ? html`<button class="btn" type="button" disabled=${busy} onClick=${() => review({ review: 'agreed' })}>Looks right</button>` : null}
      ${!r.review && canMarkWrong ? html`<button class="btn" type="button" disabled=${busy} onClick=${() => open('mark-wrong')}>Mark wrong…</button>` : null}
      ${r.review !== 'overruled' ? html`<button class="btn" type="button" disabled=${busy} onClick=${() => open('overrule')}>Overrule rule…</button>` : null}
    </div>
    ${sh && sh.kind === 'mark-wrong' ? html`<${MarkWrongSheet} item=${item} />` : null}
    ${sh && sh.kind === 'overrule' ? html`<${Sheet} title="Overrule this rule?" lines=${['What should the rule do from now on?']} error=${state.errors[id]} onCancel=${close}
      choices=${[{ label: 'Set rule to observe', disabled: busy, onClick: () => review({ review: 'overrule-rule', mode: 'observe' }) }, { label: 'Set rule to off', disabled: busy, onClick: () => review({ review: 'overrule-rule', mode: 'off' }) }]} />` : null}
  </div>`
}
// ---- screens ----------------------------------------------------------------------------------------------------

let swipeTouch = null // the touch in progress on a swipeable row: { id, x, y, intent, dx, dy }
let swipedId = null // the row a swipe just moved: the click that follows the lift is swallowed (cleared right after the lift)
let swipeClearTimer // the one timer that clears swipedId after a lift (a newer lift replaces it, so an old timer cannot clear a newer swipe's flag)
let committedRow = null // the last row a committed swipe left displaced ({ id, row }): Undo puts it back to rest if the snapshot has not removed it yet
/** Puts a swipe row back to rest (no drag offset, hint hidden). */
function resetSwipeRow(row) {
  const link = row && row.querySelector && row.querySelector('.rowitem')
  const hint = row && row.querySelector && row.querySelector('.swipe-hint')
  if (link) { link.style.transition = ''; link.style.transform = '' }
  if (hint) { hint.style.opacity = ''; hint.classList.remove('ready') }
}

export function ItemRow({ item }) {
  const c = getCore()
  const risky = item.type === 'permission' && item.risks && item.risks.length
  const badges = rowBadges(c, item)
  const isNew = !!state.fresh[item.id]
  // Swipe right = open the item and press Reviewed (swipe.js). Hook-free: the touch in progress is module state (one finger at a time) and the row
  // follows it by direct style changes, so a drag re-renders nothing and the list tests can still call this function directly.
  const swipe = isSwipeable(item)
  const onTouchStart = (e) => {
    const t = e.touches && e.touches[0]
    swipeTouch = t && e.touches.length === 1 ? { id: item.id, x: t.clientX, y: t.clientY, intent: 'pending', dx: 0, dy: 0 } : null
    swipedId = null
    clearTimeout(swipeClearTimer)
  }
  const onTouchMove = (e) => {
    const tr = swipeTouch
    const t = e.touches && e.touches[0]
    if (!tr || tr.id !== item.id || !t || tr.intent === 'scroll') return
    tr.dx = t.clientX - tr.x
    tr.dy = t.clientY - tr.y
    if (tr.intent === 'pending') tr.intent = swipeIntent(tr.dx, tr.dy)
    if (tr.intent !== 'swipe') return
    swipedId = item.id
    if (!tr.link) { // looked up once per drag, and the transition is switched off once
      tr.link = e.currentTarget.querySelector('.rowitem')
      tr.hint = e.currentTarget.querySelector('.swipe-hint')
      if (tr.link) tr.link.style.transition = 'none'
    }
    const { link, hint } = tr
    const progress = swipeProgress(tr.dx)
    if (link) link.style.transform = 'translateX(' + Math.round(Math.max(0, tr.dx)) + 'px)'
    if (hint) {
      hint.style.opacity = String(tr.dx > SWIPE_START_PX ? progress : 0)
      const ready = progress >= 1
      if (ready !== !!tr.ready) { tr.ready = ready; hint.classList.toggle('ready', ready) }
    }
  }
  const onTouchEnd = (e) => {
    const tr = swipeTouch
    const row = e.currentTarget
    swipeTouch = null
    clearTimeout(swipeClearTimer)
    swipeClearTimer = setTimeout(() => { swipedId = null }, 350) // the click of this lift comes right after touchend (a slow browser may be late); a later keyboard or mouse click is not swallowed
    if (tr && tr.id === item.id && tr.intent === 'swipe' && swipeCommitted(tr.dx, tr.dy)) {
      // Committed: the row stays where it is on success (the next snapshot removes it) and springs back only when the review failed.
      committedRow = { id: item.id, row }
      Promise.resolve(swipeReview(item)).then((ok) => { if (!ok) { committedRow = null; resetSwipeRow(row) } })
      return
    }
    resetSwipeRow(row)
  }
  const onTouchCancel = (e) => { swipeTouch = null; swipedId = null; resetSwipeRow(e.currentTarget) }
  const onClick = (e) => {
    if (swipedId === item.id) { e.preventDefault(); swipedId = null; return } // the finger lifted after a swipe: not a tap
    clearFresh(item.id)
  }
  const link = html`<a class=${'rowitem' + (isNew ? ' new' : '')} href=${'#/item/' + item.id} onClick=${onClick}>
    <div class="top"><${Chip} type=${item.type} item=${item} />${badges.tier ? html`<span class=${'chip tier tier' + badges.tier.level} title=${badges.tier.title}>${badges.tier.text}</span>` : null}${risky ? html`<span class="risk small">⚠ risky</span>` : null}<span class="age">${ageOf(item)}</span></div>
    <div class="title">${c.cardTitle(item)}</div>
    ${item.sessionTitle ? html`<div class="sub">${item.sessionTitle}</div>` : null}
    ${badges.merged ? html`<div class="sub merged-note">${badges.merged}</div>` : null}
  </a>`
  if (!swipe) return link
  return html`<div class="swipe-row" onTouchStart=${onTouchStart} onTouchMove=${onTouchMove} onTouchEnd=${onTouchEnd} onTouchCancel=${onTouchCancel}>
    <div class="swipe-hint" aria-hidden="true">✓ Reviewed</div>
    ${link}
  </div>`
}

/** The Undo toast after a swipe-right review (state.undo, cleared by its own timer in api.js): Undo reopens the item, × dismisses. A failed swipe or a failed Undo shows its error instead. */
export function UndoToast() {
  const u = useUndo()
  const last = useRef(null) // id of the toast shown last
  if (u) last.current = u.id
  // The toast is gone: release the row element kept for Undo, but only the row of that toast (a newer swipe's row may still be in flight).
  useEffect(() => { if (!u && committedRow && committedRow.id === last.current) committedRow = null }, [u])
  if (!u) return null
  return html`<div class="undo-toast" role="status">
    <span class="msg">${u.error ? u.error : 'Reviewed: ' + u.title}</span>
    ${u.error ? null : html`<button class="btn" type="button" onClick=${() => { if (committedRow && committedRow.id === u.id) resetSwipeRow(committedRow.row); committedRow = null; undoSwipe() }}>Undo</button>`}
    <button class="btn" type="button" aria-label="Dismiss" onClick=${() => dismissUndo()}>×</button>
  </div>`
}

/**
 * A row of tabs (role=tablist) for what is shown: the selected tab has aria-selected and is the only tab stop (roving tabindex); Left / Right / Home / End
 * select and focus the neighbour. tabs: [{ key, label, count?, countText?, hot?, on }]. Hook-free.
 */
export function Tabs({ label, tabs, onSelect, disabled, idPrefix, panelId }) {
  const keyDown = (i) => (e) => {
    const next = nextTabIndex(i, tabs.length, e.key)
    if (next < 0) return
    e.preventDefault()
    onSelect(tabs[next].key)
    const row = e.currentTarget && e.currentTarget.parentElement
    const nodes = row && row.querySelectorAll ? row.querySelectorAll('[role="tab"]') : []
    const el = nodes[next]
    if (el && el.focus) el.focus()
  }
  return html`<div class="tabs" role="tablist" aria-label=${label}>
    ${tabs.map((t, i) => html`<button key=${t.key} type="button" role="tab" class="tab" id=${idPrefix ? idPrefix + '-' + t.key : undefined} aria-selected=${!!t.on} aria-controls=${panelId} tabIndex=${t.on ? 0 : -1}
      disabled=${disabled} onClick=${() => onSelect(t.key)} onKeyDown=${keyDown(i)}>${t.label}${t.count !== undefined ? html` <span class="n">${t.count}</span>` : null}${t.countText ? html` <span class="n hot">${t.countText}</span>` : null}</button>`)}
  </div>`
}

/** The type tabs of the Waiting list (All, Permission, …) with counts; they set filter.type. */
export function WaitingTabs({ model }) {
  return html`<${Tabs} label="Type" idPrefix="wtab" panelId="wpanel" tabs=${model.tabs.map((t) => ({ key: t.type, label: t.label, count: t.count, on: t.on }))}
    onSelect=${(type) => set({ filter: { ...state.filter, type } })} />`
}

/** "+ New todo": a floating action link above the bottom nav (a link: it moves to the new-todo screen). */
export function NewTodoFab() {
  return html`<a class="fab" href="#/new">+ New todo</a>`
}

/** The header above the rows of one session group (model from groupedRows): title, workspace, best tier, item count (no AI count line on the phone: that banner was removed on purpose). Display only. */
export function GroupHead({ head }) {
  const tier = Number.isInteger(head.topTier) && head.topTier >= 0 && head.topTier <= 4 ? 'P' + head.topTier : ''
  return html`<div class="group-head" data-group=${head.id}>
    <span class="title">${head.title}</span>
    ${head.workspace ? html`<span class="sub">${head.workspace}</span>` : null}
    ${tier ? html`<span class=${'chip tier tier' + head.topTier} title="Highest priority in this session">${tier}</span>` : null}
    <span class="sub">${head.count} items</span>
  </div>`
}

/** The Waiting list: type tabs, search, the rows, and the floating "+ New todo" link. Takes the store (the wrapper below holds the hook). */
export function WaitingBody({ st }) {
  const c = getCore()
  const all = st.snap ? st.snap.open : []
  const f = st.filter
  const model = listModel(c, st.snap, f)
  const shown = model.open
  const note = f.type === 'paused' ? pausedNote(model.paused) : undefined // Paused is a tab now: the note is plain status text
  return html`<div class="waiting">
    <${WaitingTabs} model=${model} />
    <input class="input" type="search" placeholder="Search…" value=${f.query} onInput=${(e) => set({ filter: { ...state.filter, query: e.target.value } })} />
    <div id="wpanel" role="tabpanel" aria-labelledby=${'wtab-' + (f.type || 'all')}>
      ${note ? html`<div class="sub paused-note" role="status">⏸ ${note}</div>` : null}
      ${shown.length ? groupedRows(st.groupsUi, shown, st.snap ? st.snap.resolved : [], st.snap ? st.snap.queueOrder : undefined).map((r) => (r.head ? html`<${GroupHead} key=${'gh:' + r.head.id} head=${r.head} />` : html`<${ItemRow} key=${r.item.id} item=${r.item} />`)) : html`<div class="empty">${all.some((i) => c.isWaitingListItem(i)) ? 'Nothing matches this filter.' : 'Nothing is waiting for you.'}</div>`}
    </div>
    <${NewTodoFab} />
  </div>`
}
function WaitingList() {
  return html`<${WaitingBody} st=${useStore()} />`
}

/** The On hold tab (#/onhold): sessions parked until they can continue, with the search box of the other lists. */
function HeldList() {
  const st = useStore()
  const model = listModel(getCore(), st.snap, st.filter)
  const f = st.filter
  return html`<div>
    <input class="input" type="search" placeholder="Search…" value=${f.query} onInput=${(e) => set({ filter: { ...f, query: e.target.value } })} />
    ${model.heldOpen.length ? model.heldOpen.map((i) => html`<${ItemRow} key=${i.id} item=${i} />`) : html`<div class="empty">${model.held ? 'Nothing matches this search.' : 'No session is on hold.'}</div>`}
  </div>`
}

/** The "session · workspace" line under a row's or an item's title, computed once; nothing when the item has neither. */
function sessionLine(c, item) {
  const line = c.resolvedSessionLine(item)
  return line ? html`<div class="sub">${line}</div>` : null
}

/** The Resolved list: All / By me / By AI tabs (the AI tab shows the unseen count), search with a native type select beside it, and the rows. */
export function ResolvedBody({ st }) {
  const c = getCore()
  const all = st.snap ? st.snap.resolved : []
  const f = st.filter
  const model = listModel(c, st.snap, f)
  const shown = model.resolved
  return html`<div>
    <${Tabs} label="Resolved by" idPrefix="rtab" panelId="rpanel" tabs=${model.resolvedTabs.map((t) => ({ key: t.value, label: t.label, count: t.count, countText: t.countText, hot: t.hot, on: t.on }))}
      onSelect=${(resolvedBy) => set({ filter: { ...state.filter, resolvedBy } })} />
    <div class="fl">
      <input class="input" type="search" placeholder="Search…" value=${f.query} onInput=${(e) => set({ filter: { ...state.filter, query: e.target.value } })} />
      <select class="input sel" aria-label="Type" value=${f.resolvedType || 'all'} onChange=${(e) => set({ filter: { ...state.filter, resolvedType: e.target.value } })}>
        ${model.chips.map((o) => html`<option key=${o.type} value=${o.type}>${o.type === 'all' ? 'All types' : o.label}</option>`)}
      </select>
    </div>
    <div id="rpanel" role="tabpanel" aria-labelledby=${'rtab-' + (f.resolvedBy || 'all')}>
      ${shown.length ? shown.map((i) => html`<div class="resolved-row" key=${i.id}>
        <a class="rowitem" href=${'#/item/' + i.id}>
          <div class="top"><${Chip} type=${i.type} item=${i} /><${AiBadge} item=${i} /><span class="age">${ageOf(i, 'resolvedAt')}</span></div>
          <div class="title">${c.cardTitle(i)}</div>${sessionLine(c, i)}<div class="sub">${c.resolutionText(i)}</div></a>
        <${ArchiveSessionButton} item=${i} />
      </div>`) : html`<div class="empty">${all.length ? 'Nothing matches this filter.' : 'Nothing resolved recently.'}</div>`}
    </div>
  </div>`
}
function ResolvedList() {
  return html`<${ResolvedBody} st=${useStore()} />`
}

/** The New session | Follow up tabs at the top of the new-todo form. */
export function TodoKindTabs({ follow, disabled, onSelect }) {
  return html`<${Tabs} label="Kind of todo" disabled=${disabled} onSelect=${onSelect} tabs=${[{ key: 'new', label: 'New session', on: !follow }, { key: 'followup', label: 'Follow up', on: !!follow }]} />`
}

/** The app-bar back arrow (a link: it moves back to the list). */
export function BackLink({ href }) {
  return html`<a class="back" href=${href} aria-label="Back">←</a>`
}

/** The bottom nav: the four primary views, always; count badges, the Resolved one in the accent colour with the number of AI-resolved items nobody has looked at, else dim with the total. */
export function BottomNav({ tab, inItem, model }) {
  const on = (name) => (tab === name && !inItem ? 'on' : '')
  return html`<nav>
    <a class=${on('waiting')} href="#/">Waiting${model.waiting ? html`<span class="badge">${model.waiting}</span>` : null}</a>
    <a class=${on('onhold')} href="#/onhold">On hold${model.held ? html`<span class="badge dim">${model.held}</span>` : null}</a>
    <a class=${on('resolved')} href="#/resolved" aria-label=${resolvedNavLabel(model)} title=${resolvedNavLabel(model)}>Resolved${model.aiUnseen > 0 ? html`<span class="badge">${model.aiUnseen}</span>` : model.resolvedCount ? html`<span class="badge dim">${model.resolvedCount}</span>` : null}</a>
    <a class=${on('settings')} href="#/settings">Settings</a>
  </nav>`
}

/** The "+ New todo" screen (#/new): same flow as the desktop form. The draft lives in state, so it survives a trip to another screen. */
function NewTodoView() {
  const c = getCore()
  const st = useStore()
  const draft = st.todoDraft
  const busy = st.busy[NEW_TODO_ID]
  const follow = isFollowUpDraft(draft) // Follow up: the text goes to an existing session described in words (no workspace, no SPARC)
  const [message, setMessage] = useState(null)
  useEffect(() => { if (!follow && !state.workspaces) loadWorkspaces() }, [follow]) // a follow-up never needs the workspaces
  useEffect(() => { if (follow) loadFollowSessions() }, [follow]) // the dropdown of sessions
  useEffect(() => { if (!follow) loadEfforts() }, [follow]) // nor the efforts; asked again each time the form is shown (the default model may have changed)
  const edit = (patch) => set({ todoDraft: typeof patch === 'function' ? patch(state.todoDraft) : { ...state.todoDraft, ...patch } })
  const note = follow ? null : workspacesNote(st.workspaces, st.workspacesError)
  const start = async () => {
    const payload = newTodoPayload(draft)
    if (!payload.ok) { setMessage(payload.message); return }
    setMessage(null)
    const result = await startTodo(payload.body)
    if (result.ok) go('/')
    else setMessage(result.text || todoErrorText(c, result.status, result.body))
  }
  return html`<form class="card newtodo" onSubmit=${(e) => e.preventDefault()}>
    <h2>New todo</h2>
    <${TodoKindTabs} follow=${follow} disabled=${busy} onSelect=${(mode) => { setMessage(null); edit((d) => withTodoMode(d, mode)) }} />
    <textarea class="input ta" placeholder=${follow ? FOLLOWUP_TEXT_PLACEHOLDER : 'What should the new session do?'} maxlength=${TODO_MAX} value=${draft.text} disabled=${busy}
      onInput=${(e) => edit({ text: e.target.value })}></textarea>
    <div class="row"><${Mic} text=${draft.text} disabled=${busy} onText=${(t) => edit({ text: t })} /></div>
    ${follow ? html`<label class="field followup-query">Session
      <select class="input" required aria-label="Which session" value=${draft.followUp || ''} disabled=${busy} onChange=${(e) => edit({ followUp: e.target.value })}>
        <option value="">${st.followSessionsError || (st.followSessions === null ? 'Loading sessions…' : st.followSessions.length ? 'Pick the session…' : 'No sessions found')}</option>
        ${(st.followSessions || []).map((x) => html`<option key=${x.sessionId} value=${x.sessionId} selected=${x.sessionId === draft.followUp}>${(x.title || x.sessionId) + (x.workspaceTitle ? ' · ' + x.workspaceTitle : '') + (x.running ? ' (running)' : '')}</option>`)}
      </select>
    </label>` : null}
    ${follow ? null : html`<label class="field">Workspace
      <select class="input" value=${draft.workspaceId} disabled=${busy} onChange=${(e) => edit({ workspaceId: e.target.value })}>
        ${workspaceChoices(st.workspaces).map((o) => html`<option key=${o.value} value=${o.value} selected=${o.value === draft.workspaceId}>${o.label}</option>`)}
      </select>
    </label>`}
    ${note ? html`<div class="sub">${note}</div>` : null}
    ${!follow && (st.workspacesError || (st.workspaces && !st.workspaces.length)) ? html`<div class="row"><button class="btn" type="button" onClick=${() => loadWorkspaces()}>Reload workspaces</button></div>` : null}
    ${follow ? null : html`<label class="switch"><input type="checkbox" checked=${draft.sparc} disabled=${busy} onChange=${(e) => edit({ sparc: e.target.checked })} /> Use SPARC</label>`}
    ${!follow && effortChoices(st.efforts).length ? html`<label class="field">Effort
      <select class="input" aria-label="Effort" title="Only this session uses it; the default effort stays as it is" value=${draft.effort || ''} disabled=${busy} onChange=${(e) => edit({ effort: e.target.value })}>
        ${effortChoices(st.efforts).map((o) => html`<option key=${o.value} value=${o.value} selected=${o.value === (draft.effort || '')}>${o.label}</option>`)}
      </select>
    </label>` : null}
    ${follow ? html`<div class="sub">${FOLLOWUP_HINT}</div>` : null}
    ${message ? html`<div class="err">${message}</div>` : null}
    <div class="row">
      <button class="btn pri" type="button" disabled=${busy || !draft.text.trim() || (follow && !draft.followUp)} onClick=${start}>${busy ? 'Starting…' : follow ? 'Add follow-up' : 'Start todo'}</button>
    </div>
  </form>`
}

/** The original message of a resolved item, read only (same facts as the waiting card, the chosen option marked, no control). Hook-free; assistant text is only ever a text node. */
export function ResolvedItemBody({ item }) {
  const b = getCore().resolvedBody(item, now())
  if (!b) return null
  let inner
  if (b.kind === 'question') {
    inner = b.questions.map((q, qi) => html`<div class="q" key=${qi}>
      ${q.header ? html`<div class="sub"><${ActionText} text=${q.header} /></div>` : null}
      <div class="qtext"><${ActionText} text=${q.question} /></div>
      ${q.options.map((o) => html`<div class=${'opt ro' + (o.chosen ? ' on' : '')} data-chosen=${o.chosen ? 'true' : undefined}>
        <span class="mark">${o.chosen ? '◉' : '○'}</span>
        <span><span>${o.recommended ? '★ ' : ''}${o.label}</span>${o.description ? html`<div class="d"><${ActionText} text=${o.description} /></div>` : null}</span></div>`)}
      ${q.custom ? html`<div class="opt ro on" data-chosen="true"><span class="mark">◉</span><span>${'Other answer: “' + q.custom + '”'}</span></div>` : null}
    </div>`)
  } else if (b.kind === 'permission') {
    inner = html`<div>
      ${b.risks.length ? html`<div class="risks">${b.risks.map((r) => html`<span class="risk">⚠ ${r.label}</span>`)}</div>` : null}
      <pre class="mono">${b.detail || b.summary}</pre>
      ${b.reason ? html`<div class="sub"><${ActionText} text=${b.reason} /></div>` : null}
    </div>`
  } else if (b.kind === 'completed') {
    inner = html`<div>
      <div class="text" style="white-space:pre-line">${inlineNodes(b.summary)}</div>
      ${b.reply ? html`<details><summary class="sub">Full reply</summary><${Md} text=${b.reply} /></details>` : null}
    </div>`
  } else if (b.kind === 'facts') {
    inner = html`<div><div class="text">${b.facts[0]}</div>${b.facts.slice(1).map((f) => html`<div class="sub">${f}</div>`)}</div>`
  } else {
    inner = html`<div class="text">${b.text}</div>`
  }
  return html`<div class="resbody" data-res-body=${item.id}>${inner}</div>`
}

/** The lines under an item's title: "session · workspace" (also without a session title) and, for a resolved item, when it was raised. Hook-free. */
export function ItemInfo({ item, resolved }) {
  const c = getCore()
  const raised = resolved ? c.raisedText(item, now()) : ''
  return html`<div>${sessionLine(c, item)}${raised ? html`<div class="sub">${raised}</div>` : null}</div>`
}

/** The page itself scrolls on the phone, so a card opened from a scrolled list would start mid-page: show it from the top. Never throws. */
function resetScroll() {
  try { window.scrollTo(0, 0) } catch { /* a page that cannot scroll has nothing to reset */ }
}

function ItemView({ id }) {
  const c = getCore()
  const st = useStore()
  useLayoutEffect(() => { resetScroll() }, [id]) // before paint, whenever another card is opened (declared before the early return below)
  const open = st.snap && st.snap.open.find((i) => i.id === id)
  const resolved = !open && st.snap && st.snap.resolved.find((i) => i.id === id)
  const item = open || resolved
  useEffect(() => { if (resolved) markAiSeen(resolved) }, [id, !!resolved]) // viewing an unseen AI-resolved item tells the server once (markAiSeen skips the rest)
  if (!item) return html`<div class="empty">${st.snap ? 'That item is no longer here.' : 'Loading…'}</div>`
  const late = resolved && item.type === 'question' && item.resolution && item.resolution.kind === 'expired'
  const lateDefault = false // the late answer starts closed until the user chooses
  const Body = item.type === 'question' ? QuestionBody : item.type === 'permission' ? PermissionBody : item.type === 'pr-merged' ? PrMergedBody : item.type === 'pr-status' ? PrStatusBody : item.type === 'archive' ? ArchiveBody : item.type === 'dream' ? DreamBody : item.type === 'todo' ? TodoBody : item.type === 'paused' ? PausedBody : item.type === 'onhold' ? HeldBody : CompletedBody
  const chat = hasThread(item) // every item with a session (not a todo): its conversation below the actions
  const writable = canPost(item) // and a composer at the bottom, except for a paused one (it is resumed at the PC)
  return html`<article class="card">
    <div class="top"><${Chip} type=${item.type} item=${item} /><span class="age">${resolved ? ageOf(item, 'resolvedAt') : ageOf(item)}</span></div>
    <h2>${c.cardTitle(item)}</h2>
    <${ItemInfo} item=${item} resolved=${!!resolved} />
    ${c.triageNote(item) ? html`<div class="sub ai-note">${c.triageNote(item)}</div>` : null}
    ${open ? html`<${Body} key=${item.id} item=${item} />` : html`<div>
      <div class="resolution">${c.resolutionText(item)}</div>
      <${ResolvedItemBody} item=${item} />
      <${AiDetail} item=${item} />
      <${AiReview} item=${item} />
      ${late ? html`<details open=${detailOpen(st.toggles, item.id, 'late', lateDefault)} onToggle=${(e) => rememberDetail(item.id, 'late', e.currentTarget.open, lateDefault)}><summary class="sub">Answer now (late)</summary><${QuestionBody} item=${item} path="/v1/late-answer" sendLabel="Send late answer" /></details>` : null}
      ${c.isReopenable(item) ? html`<div class="row"><button class="btn" disabled=${st.busy[item.id]} onClick=${async () => { if (await act('/v1/reopen', { id: item.id }, item.id)) go('/') }}>Reopen</button></div>` : null}
    </div>`}
    ${chat ? html`<${Conversation} key=${item.id} item=${item} defaultOpen=${!!resolved || item.type === 'completed'} />` : null}
    ${cardError(st.sheet, item.id, st.errors[item.id]) && !writable ? html`<div class="err">${st.errors[item.id]}</div>` : null}
    <div class="row"><${ReadAloud} item=${item} /></div>
    ${writable ? html`<${Composer} key=${item.id} item=${item} />` : null}
  </article>`
}

const INSTALL_HINT_KEY = 'rq-m.install-hint-dismissed'
/** Storage can be blocked (private mode): a failure only means the banner is not remembered. */
const installHintDismissed = () => { try { return localStorage.getItem(INSTALL_HINT_KEY) === '1' } catch { return false } }
const dismissInstallHint = () => { try { localStorage.setItem(INSTALL_HINT_KEY, '1') } catch { /* not remembered */ } }

export function App() {
  const st = useStore()
  const route = useRoute()
  const [, tick] = useState(0)
  const [hintGone, setHintGone] = useState(installHintDismissed)
  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 30000); return () => clearInterval(t) }, [])
  // Rotating the phone or toggling Desktop site changes the viewport: re-render so the guard banner follows.
  useEffect(() => { const f = () => tick((n) => n + 1); window.addEventListener('resize', f); return () => window.removeEventListener('resize', f) }, [])
  if (screenFor(st, route) === 'pair') return html`<${PairView} message=${st.pairMessage} />`
  if (!st.ready && !st.snap) return html`<p class="boot">${st.error || 'Loading the Coding Boss Review Queue…'}</p>`
  const item = /^\/item\/(.+)$/.exec(route)
  const isNew = route === '/new'
  const tab = route === '/resolved' ? 'resolved' : route === '/settings' ? 'settings' : route === '/onhold' ? 'onhold' : 'waiting'
  const model = navCounts(getCore(), st.snap) // the shell needs the counts only; each screen builds its own lists
  const count = model.waiting
  const guard = viewIssue({ userAgent: navigator.userAgent, innerWidth: window.innerWidth, maxTouchPoints: navigator.maxTouchPoints })
  // iPhone in a Safari tab: say once how to install the Home Screen app (the only place push works on iOS).
  const install = hintGone ? null : installHint(platformInfo({ userAgent: navigator.userAgent, maxTouchPoints: navigator.maxTouchPoints, standalone: isStandalone(window) }))
  return html`<div class="app">
    <header>${item || isNew ? html`<${BackLink} href=${backHref()} />` : null}<h1>Coding Boss Review Queue</h1><div class="counts"><span class="count">${count} waiting${model.paused ? html` · <span class="paused-count">⏸ ${model.paused} paused</span>` : null}</span><span class="count sessions" title=${getCore().sessionsTitle}>${model.sessions}</span></div></header>
    ${guard ? html`<div class="banner view-guard">${guard.message}</div>` : null}
    ${install ? html`<div class="banner install-hint">${install} <button class="btn" type="button" onClick=${() => { dismissInstallHint(); setHintGone(true) }}>Dismiss</button></div>` : null}
    ${st.error ? html`<div class="banner">${st.error}</div>` : null}
    <main>
      ${item ? html`<${ItemView} id=${decodeURIComponent(item[1])} />` : isNew ? html`<${NewTodoView} />` : tab === 'resolved' ? html`<${ResolvedList} />` : tab === 'onhold' ? html`<${HeldList} />` : tab === 'settings' ? html`<${SettingsView} />` : html`<${WaitingList} />`}
    </main>
    <${UndoToast} />
    <${BottomNav} tab=${tab} inItem=${!!item} model=${model} />
  </div>`
}
