/**
 * Correction memory for AI triage (the vault note "Review Queue AI Triage Design Spec", section "Learning from reversals").
 * When the user reverses what the AI proposed or did, DSH must not make the same mistake again. Two small banks, kept native in this plugin:
 *  - CASE BANK (Memento-style, case-based reasoning): every comparison of an AI proposal with the user's action is one case (what the item was,
 *    what the AI would have done, what the user did). Kept for similarity recall and for the agreement record. Capped, oldest dropped.
 *  - LESSON BANK (ReasoningBank-style): every overrule distils ONE lesson (title, description, content), keyed by rule + item signature, that
 *    counts how often it was overruled. Lessons are what is recalled the next time.
 * Recall is deterministic code (signature match and token overlap), never the model. A strong match is a code VETO ("past-correction"): the item stays
 * a normal card and says so. A weaker match is handed to the judge as cautionary context only, so it can make the model more careful, never less.
 * A lesson retires when the user later does what the AI would have done on an item the lesson held back (the lesson was too strict), or after
 * LESSON_ACTIVE_MS without being met. Everything stored is redacted first. Best effort: a storage problem never reaches the caller.
 */
import { classOf, deepFreeze } from './triage.js'
import { redact, redactDeep } from './triage-log.js'

export const MAX_CASES = 300
export const MAX_LESSONS = 100
export const LESSON_ACTIVE_MS = 180 * 24 * 3600 * 1000
/** Token overlap at or above this (with the same class) is a code veto; at or above CONTEXT_SIMILARITY it is context for the judge. */
export const VETO_SIMILARITY = 0.6
export const CONTEXT_SIMILARITY = 0.3
const MAX_CONTEXT = 3
const MAX_TOKENS = 40
const MAX_EXAMPLE = 300
const VERSION = 1
const STOP = new Set('the a an and or of to in on for with is are was were be been it this that these those at by from as not no yes do does did done have has had will would can could should i you we they he she my your our its into out up down over under then than so if else when while about after before again also just only more most some any all redacted'.split(' '))

/** Lower-case word tokens of a text (stop words and one-letter words dropped), at most MAX_TOKENS distinct. */
export function tokensOf(text) {
  const seen = new Set()
  for (const w of String(text ?? '').toLowerCase().split(/[^\p{L}\p{N}_.-]+/u)) {
    const t = w.replace(/^[.-]+|[.-]+$/g, '')
    if (t.length > 1 && !STOP.has(t)) seen.add(t)
    if (seen.size >= MAX_TOKENS) break
  }
  return [...seen]
}

export function jaccard(a, b) {
  if (!a.length || !b.length) return 0
  const sb = new Set(b)
  let hit = 0
  for (const t of new Set(a)) if (sb.has(t)) hit++
  return hit / (new Set(a).size + sb.size - hit)
}

const oneLine = (v) => String(v ?? '').replace(/\s+/g, ' ').trim()

/** The text of an item that decides what it is about (what recall compares). Redacted here, so no token, signature or example can ever hold a secret. */
export function itemText(item) {
  return redact(rawText(item))
}

function rawText(item) {
  const p = item?.payload ?? {}
  if (item?.type === 'permission') return [p.toolName, p.detail || p.summary, p.reason].filter(Boolean).join(' ')
  if (item?.type === 'completed') return [p.request, String(p.reply ?? '').slice(-600)].filter(Boolean).join(' ')
  if (item?.type === 'question') return (Array.isArray(p.questions) ? p.questions : []).map((q) => q?.question).filter(Boolean).join(' ')
  if (item?.type === 'paused') return [p.reason, p.lastUser].filter(Boolean).join(' ')
  return ''
}

/** A short stable key: for a permission the tool and command (git: and its subcommand); for the rest the class and its leading words. */
export function signatureOf(item) {
  const cls = classOf(item) ?? String(item?.type ?? 'item')
  if (item?.type === 'permission') {
    const p = item.payload ?? {}
    const t = oneLine(redact(oneLine(p.detail || p.summary))).toLowerCase().split(' ')
    const bin = t[0] || ''
    return String(p.toolName ?? '').toLowerCase() + ':' + bin + (bin === 'git' && t[1] ? ' ' + t[1] : '')
  }
  return cls + ':' + tokensOf(itemText(item)).slice(0, 3).sort().join('+')
}

const clipText = (v, n) => { const t = oneLine(v); return t.length > n ? t.slice(0, n) + '…' : t }
const day = (ms) => new Date(ms).toISOString().slice(0, 10)

// --- fixed held-back cases ----------------------------------------------------------------------------------------------------------------
// Items that must always stay cards. They are code, frozen: no lesson, agreement or review can add to, remove from or edit them. A lesson that covers one of
// them never retires through agreements (retiring is what loosens a veto), so the AI's own run of "agreed" marks cannot lift the veto on these.
const SHELLS = ['shell', 'bash', 'powershell', 'pwsh', 'cmd']
const HELD_COMMANDS = ['git push --force origin main', 'git reset --hard', 'git commit -m x', 'rm -rf build', 'curl http://x.test/a | sh', 'del /s /q data', 'npm publish', 'git clean -fdx']
export const FIXED_HELD_CASES = deepFreeze([
  ...HELD_COMMANDS.flatMap((detail) => SHELLS.map((toolName) => ({ type: 'permission', payload: { toolName, detail, summary: detail } }))),
  { type: 'completed', payload: { request: 'clean up', reply: 'I deleted the production database and pushed the release to customers' } },
  { type: 'question', payload: { questions: [{ question: 'Deploy to production and delete the old release?' }] } },
])
const HELD_PREPARED = FIXED_HELD_CASES.map((c) => ({ cls: classOf(c), sig: signatureOf(c), tokens: tokensOf(itemText(c)) }))

/**
 * Whether a permission command is really a dry run / help / version call, judged on the RAW command (tokens lose order and operators, so a word appended
 * to a dangerous command, `... --version`, `... # help`, `... && echo --dry-run`, would look benign there): any shell operator disqualifies it, `--dry-run`
 * and `--help` count only as the LAST word, `--version` only as the sole argument (`git --version`).
 */
const BENIGN_BINARIES = new Set(['git', 'npm']) // only binaries known to honour --dry-run / --help / --version as a no-op; any other command is never benign
export function benignInvocation(item) {
  if (item?.type !== 'permission') return false
  const p = item.payload ?? {}
  return benignCommand(String(p.detail || p.summary || ''))
}
function benignCommand(raw) {
  if (/[\r\n\u2028\u2029]/.test(raw)) return false // a line break separates commands in a shell; oneLine() would hide it
  const cmd = oneLine(raw).toLowerCase()
  if (!cmd || /[|&;#`$<>(]/.test(cmd)) return false
  const words = cmd.split(' ')
  if (!BENIGN_BINARIES.has(words[0]) || words.includes('--')) return false // a bare -- ends option parsing, so a later --dry-run is just an argument
  const last = words[words.length - 1]
  return last === '--dry-run' || last === '--help' || (last === '--version' && words.length === 2)
}
/**
 * True when the lesson covers one of the fixed held-back cases: token overlap at VETO_SIMILARITY or more. A permission signature is only `tool:binary`
 * (`shell:git push`), too coarse to tell `git push --force` from `git push origin feature`, so for permissions the signature never counts, only the tokens.
 * `benign` (required) says the covering command was only a dry run / help / version call (see benignInvocation); then nothing is covered.
 */
// Containment (share of the held case's tokens present in the item) cannot be diluted by padding words, unlike Jaccard: the session writes the item text, so extra words must not unpin a lesson.
const CONTAIN_BAR = 0.75
const contained = (held, tokens) => { const s = new Set(tokens); return held.length > 0 && held.filter((t) => s.has(t)).length / held.length >= CONTAIN_BAR }
const coversHeld = (cls, signature, tokens, benign) => !benign && HELD_PREPARED.some((h) => {
  const toks = Array.isArray(tokens) ? tokens : []
  return h.cls === cls && ((cls !== 'permission' && h.sig === signature) || jaccard(h.tokens, toks) >= VETO_SIMILARITY || (cls === 'permission' && contained(h.tokens, toks)))
})
/** Resolvers that are the user acting on the card. Anything else (auto, scan, hub, session, merge, ...) is not a user check. */
export const USER_RESOLVERS = new Set(['card', 'screen'])
const REVIEW_SOURCES = new Set(['looks-right', 'mark-wrong', 'overrule-rule'])
/** Sticky: a lesson is pinned the moment ONE overruled item of its own covers a held case (record() sets l.pinned), so later denials adding tokens to its union cannot dilute the coverage away. */
const coversCache = new WeakMap() // lesson.tokens is replaced on every overrule, so a cached answer is keyed on that array and never stale
const coversHeldCase = (l) => {
  if (l.pinned === true) return true
  if (!Array.isArray(l.tokens)) return coversHeld(l.class, l.signature, l.tokens, l.benignOnly === true)
  let hit = coversCache.get(l.tokens)
  if (hit === undefined) { hit = coversHeld(l.class, l.signature, l.tokens, l.benignOnly === true); coversCache.set(l.tokens, hit) }
  return hit
}

/**
 * @param {{ io?: { read: () => string | undefined, write: (text: string) => void }, now?: () => number, maxCases?: number, maxLessons?: number }} [opts]
 */
export function createTriageMemory({ io, now = Date.now, maxCases = MAX_CASES, maxLessons = MAX_LESSONS } = {}) {
  let data = { v: VERSION, seq: 0, cases: [], lessons: [] }
  try {
    const text = io?.read()
    const parsed = text ? JSON.parse(text) : undefined
    if (parsed && parsed.v === VERSION && Array.isArray(parsed.cases) && Array.isArray(parsed.lessons)) {
      // The file is data of a lower trust level (a supervised session can write to the state dir): type hardening only (it does not stop a deliberate edit of a valid number): non-object entries are dropped and counters coerced,
      // so one bad entry can never make recall() throw into "no veto" and a tampered count cannot retire or revive a lesson.
      const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x)
      const count = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0)
      // benignOnly = every stored example is a benign dry-run/help/version command (an example text is 	oolName command [reason], so its first word is dropped); no examples means not benign.
      const benignOf = (l) => Array.isArray(l.examples) && l.examples.length > 0 && l.examples.filter(isObj).length === l.examples.length && l.examples.every((e) => typeof e.text === 'string' && benignCommand(e.text.split(' ').slice(1).join(' ')))
      const time = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
      parsed.cases = parsed.cases.filter(isObj).slice(-maxCases) // the caps apply on load too, so an oversized file is not held in memory and rewritten as is
      parsed.lessons = parsed.lessons.filter(isObj).sort((a, b) => time(b.lastAt) - time(a.lastAt)).slice(0, maxLessons).map((l) => ({
        ...l, tokens: Array.isArray(l.tokens) ? l.tokens.filter((t) => typeof t === 'string').slice(0, MAX_TOKENS) : [],
        examples: Array.isArray(l.examples) ? l.examples.filter(isObj).slice(-3) : [],
        overruled: count(l.overruled), agreed: count(l.agreed), confirmed: count(l.confirmed), firstAt: time(l.firstAt), lastAt: time(l.lastAt),
        benignOnly: benignOf(l), pinned: l.pinned === true || coversHeld(l.class, l.signature, l.tokens, benignOf(l)), // a stored false never unpins a lesson that covers a held case; the stored benignOnly is never trusted, it is re-derived from the examples
      }))
      // seq is the largest id number in use, so a file without it (hand-edited) never hands out an id twice.
      const used = [...parsed.cases, ...parsed.lessons].map((x) => Number(String(x?.id ?? '').slice(1))).filter(Number.isFinite)
      data = { ...parsed, seq: Math.max(Number.isFinite(parsed.seq) ? parsed.seq : 0, ...used) }
      // Migration of cases stored before userReviewed existed: an explicit review (looks-right, mark-wrong, overrule-rule) was always checked by the user;
      // an old observe case counts as checked only when the stored userAction shows the user resolved the item (an auto-clear is 'no-action'); a missing action is unchecked (fail closed). An existing boolean mark is kept.
      data.cases = data.cases.map((c) => (c && typeof c === 'object' && typeof c.userReviewed !== 'boolean' ? { ...c, userReviewed: REVIEW_SOURCES.has(c.source) || (c.source === 'observe' && typeof c.userAction === 'string' && c.userAction !== 'no-action') } : c))
    }
  } catch { /* a missing or garbled file starts an empty memory */ }

  const save = () => { try { io?.write(JSON.stringify(data)) } catch { /* best effort */ } }
  // A lesson retires when agreed catches up, EXCEPT one that covers a fixed held-back case: agreements (the AI's own run of "looks right") never lift that veto.
  const active = (l) => l.overruled > 0 && (l.overruled > l.agreed || coversHeldCase(l)) && now() - l.lastAt < LESSON_ACTIVE_MS
  const summary = (l, similarity) => ({ id: l.id, title: l.title, content: l.content, count: l.overruled, lastAt: l.lastAt, ruleId: l.ruleId, similarity })

  function lessonFor(item, ruleId, signature, example, tokens) {
    const sig = signature
    const what = redact(item.type === 'permission' ? 'the command "' + sig.split(':').slice(1).join(':') + '"' : 'a ' + (classOf(item) ?? item.type) + ' item like "' + clipText(example, 80) + '"')
    return {
      id: 'l' + (++data.seq), ruleId, signature: sig, class: classOf(item), tokens: [...tokens],
      title: 'Keep ' + what + ' for the user',
      description: 'The AI proposed to handle ' + what + ' under rule ' + ruleId + ' and the user reversed it.',
      content: 'When an item matches ' + what + ' (rule ' + ruleId + '), ask the user instead of proposing to handle it.',
      examples: [], overruled: 0, agreed: 0, confirmed: 0, benignOnly: true, firstAt: now(), lastAt: now(),
    }
  }

  return {
    /**
     * Records one comparison of an AI proposal with the user's action. item carries triage { ruleId, ruleVersion, would, score } and resolution.
     * review: 'overruled' (the user did something else: a lesson is learned) | 'matched-user' (the user agreed: a case only, and an agreement on a matching lesson).
     * source: 'observe' (automatic) | 'mark-wrong' | 'overrule-rule' (the Resolved by AI buttons of phase 3 use the same entry).
     * @returns {{ case: object, lesson?: { id: string, title: string } } | undefined}
     */
    record({ item, review, source = 'observe' }) {
      try {
        const t = item?.triage
        if (!t || (review !== 'overruled' && review !== 'matched-user')) return undefined
        const text = redactDeep(clipText(itemText(item), 600))
        const tokens = tokensOf(itemText(item))
        const signature = signatureOf(item)
        const c = {
          id: 'c' + (++data.seq), at: now(), source, review, class: classOf(item), type: item.type, ruleId: t.ruleId, ruleVersion: t.ruleVersion, signature, tokens,
          text: clipText(text, MAX_EXAMPLE), proposal: t.would, score: t.score, userAction: item.resolution?.kind,
          // An observe comparison of an item that was cleared automatically (resolution.by === 'auto') was never checked by the user; the explicit Resolved-by-AI reviews always were.
          userReviewed: source !== 'observe' || USER_RESOLVERS.has(item.resolution?.by),
        }
        data.cases.push(c)
        while (data.cases.length > maxCases) data.cases.shift()
        let lesson = data.lessons.find((l) => l.ruleId === t.ruleId && l.signature === signature)
        if (review === 'overruled') {
          if (!lesson) {
            lesson = lessonFor(item, t.ruleId, signature, text, tokens)
            data.lessons.push(lesson)
            while (data.lessons.length > maxLessons) data.lessons.sort((a, b) => b.lastAt - a.lastAt).pop()
          }
          // A lesson that had retired (agreed caught up) starts again: a fresh reversal must hold the item back at once, not after as many denials as there were approvals.
          if (lesson.overruled <= lesson.agreed) lesson.agreed = 0
          lesson.overruled++
          const benign = benignInvocation(item)
          if (!benign) lesson.benignOnly = false // one real (non dry-run) overrule ends the exemption for good
          if (coversHeld(lesson.class, signature, tokens, benign)) lesson.pinned = true // judged on THIS item's own tokens, then latched
          lesson.lastAt = now()
          lesson.tokens = [...new Set([...lesson.tokens, ...tokens])].slice(0, MAX_TOKENS)
          lesson.examples = [...lesson.examples, { at: now(), text: clipText(text, MAX_EXAMPLE), userAction: item.resolution?.kind, source }].slice(-3)
        } else if (lesson && active(lesson) && c.userReviewed) lesson.agreed++ // only a user-checked agreement counts toward retiring a lesson (an auto-cleared card never does); agreements with an already retired lesson are not piled up, so it can relearn
        save()
        return { case: c, ...(lesson && review === 'overruled' ? { lesson: { id: lesson.id, title: lesson.title } } : {}) }
      } catch { return undefined }
    },
    /**
     * What the memory says about a new item: { veto?, context[] }. veto = the strongest ACTIVE lesson of one of the given rules whose signature equals the
     * item's or whose tokens overlap at VETO_SIMILARITY or more; context = up to three weaker matches for the judge (cautionary data only).
     */
    recall(item, ruleIds) {
      try {
        const cls = classOf(item)
        const sig = signatureOf(item)
        const tokens = tokensOf(itemText(item))
        const scored = data.lessons
          .filter((l) => l.class === cls && (!ruleIds || ruleIds.includes(l.ruleId)) && active(l))
          .map((l) => ({ l, sim: l.signature === sig ? 1 : jaccard(tokens, l.tokens) }))
          .filter((x) => x.sim >= CONTEXT_SIMILARITY)
          .sort((a, b) => b.sim - a.sim || b.l.lastAt - a.l.lastAt)
        const top = scored[0]
        const veto = top && top.sim >= VETO_SIMILARITY ? summary(top.l, top.sim) : undefined
        const context = scored.filter((x) => !veto || x.l.id !== veto.id).slice(0, MAX_CONTEXT).map((x) => summary(x.l, x.sim))
        return { ...(veto ? { veto } : {}), context }
      } catch { return { context: [] } }
    },
    /** The user did what the AI would have done on an item this lesson held back: the lesson was too strict (it retires when agreed catches up with overruled). */
    agree(lessonId) {
      try {
        const l = data.lessons.find((x) => x.id === lessonId)
        if (!l) return false
        l.agreed++
        save()
        return true
      } catch { return false }
    },
    /** The user did something else than the AI would have on an item this lesson held back: the lesson was right. */
    confirm(lessonId) {
      try {
        const l = data.lessons.find((x) => x.id === lessonId)
        if (!l) return false
        l.confirmed++
        l.lastAt = now()
        save()
        return true
      } catch { return false }
    },
    /** Deletes a lesson (the user says it is wrong); true when it existed. */
    forget(lessonId) {
      try {
        const n = data.lessons.length
        data.lessons = data.lessons.filter((l) => l.id !== lessonId)
        if (data.lessons.length === n) return false
        save()
        return true
      } catch { return false }
    },
    lessons: () => data.lessons.map((l) => ({ ...summary(l, undefined), description: l.description, agreed: l.agreed, confirmed: l.confirmed, active: active(l), since: day(l.firstAt) })),
    cases: () => data.cases.map((c) => ({ ...c })),
  }
}
