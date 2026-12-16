import { redact } from './redact.js'
import { SYSTEM, buildUserPrompt } from './prompt.js'
import { SAFE_FILE } from './store.js'
import { stalePhrases } from './stale.js'

export { SAFE_FILE }
export const MIN_QUOTE = 8
export const MAX_FILE_CHARS = 4000
export const MAX_REASON_CHARS = 200
const OPS = new Set(['add', 'update', 'delete'])
// Cheapest first: Haiku, then other small or fast models (whole words, so "gemini" is not "mini"), then Sonnet, then Opus.
const PREFER = [/haiku/i, /\b(flash|mini|lite|small|fast|nano)\b/i, /sonnet/i, /opus/i]

/** Copied from dsh-review-queue/summary.js (packages are separate): reject when the promise is late or the signal aborts. */
export const within = (promise, ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('timed out')), ms)
  const onAbort = () => reject(new Error('aborted'))
  signal?.addEventListener('abort', onAbort, { once: true })
  promise.then((v) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolve(v) },
    (e) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); reject(e) })
})

/** The version in a model id as a number: claude-sonnet-4-5-2025... is 4.5, claude-sonnet-5-5 is 5.5 (a date is not read as a minor). */
const versionOf = (id) => { const m = /(\d+)(?:[.-](\d{1,2})(?!\d))?/.exec(String(id)); return m ? Number(m[1]) + (m[2] ? Number(m[2]) / 10 : 0) : 0 }

/** The dream model: the override (config.model), else the newest Haiku, else another small model, else the newest Sonnet, else the newest Opus, else the first model listed. Cheap by default; set `model` for a stronger one. */
export async function pickModel(llm, override, timeoutMs = 15000) {
  if (override?.provider && override?.model) return override
  const providers = await within(Promise.resolve().then(() => llm.listProviders()), timeoutMs)
  const listed = await Promise.all(providers.map(async (p) => {
    try { return (await within(Promise.resolve().then(() => llm.listModels(p.id)), timeoutMs)).map((m) => ({ provider: p.id, model: m.id, name: m.id + ' ' + (m.name ?? '') })) } catch { return [] }
  }))
  const all = listed.flat()
  for (const re of PREFER) {
    const hit = all.filter((m) => re.test(m.name)).sort((a, b) => versionOf(b.model) - versionOf(a.model))[0]
    if (hit) return hit
  }
  return all[0]
}

/** The model's answer as a list of raw changes, or undefined when it is not the JSON object the prompt asks for. */
export function parseChanges(raw) {
  let text = String(raw ?? '').trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)
  if (fenced) text = fenced[1].trim()
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    const obj = JSON.parse(text.slice(start, end + 1))
    return Array.isArray(obj?.changes) ? obj.changes : undefined
  } catch { return undefined }
}

const norm = (s) => String(s).replace(/\s+/g, ' ').trim()
const oneLine = (s, n) => norm(s).slice(0, n)

const USER_TAG = /\(user \d{4}-\d{2}-\d{2}\)$/
const userLines = (text) => String(text ?? '').split('\n').map((l) => l.trim()).filter((l) => USER_TAG.test(l))
/** Provenance rule: a line tagged `(user YYYY-MM-DD)` may leave a file only when the new content carries at least as many new user-tagged lines (an edit under the user's newer words). */
export function removesUserLines(oldText, newText) {
  const before = new Set(String(oldText ?? '').split('\n').map((l) => l.trim()))
  const after = new Set(String(newText ?? '').split('\n').map((l) => l.trim()))
  const lost = userLines(oldText).filter((l) => !after.has(l)).length
  const added = userLines(newText).filter((l) => !before.has(l)).length
  return lost > added
}

/**
 * Keeps only the changes the code can stand behind. A change is dropped when its op or file name is unsafe, its target does not exist (update, delete) or
 * already exists (add), it repeats an earlier change's file, its content is missing or too long, or none of its evidence quotes appears verbatim inside a
 * single USER turn the model was shown (assistant, unknown-role and turn-spanning quotes do not count). Only those verified user quotes are kept.
 * @returns {{ accepted: object[], dropped: { reason: string, change: any }[] }}
 */
export function validateChanges({ changes, sessions, existing = [] }) {
  const files = new Set(existing.map((f) => f.file))
  const byId = new Map(sessions.map((s) => [s.id, s]))
  const seen = new Set()
  const accepted = []
  const dropped = []
  // Reasons can embed model text (a file name, an op): redact first so a cut cannot leave half a secret, then cap.
  const drop = (reason, change) => dropped.push({ reason: oneLine(redact(reason), MAX_REASON_CHARS), change })
  for (const c of changes) {
    if (!c || typeof c !== 'object' || Array.isArray(c)) { drop('not an object', c); continue }
    if (!OPS.has(c.op)) { drop(`unknown op ${JSON.stringify(c.op)}`, c); continue }
    if (typeof c.file !== 'string' || !SAFE_FILE.test(c.file)) { drop(`unsafe file name ${JSON.stringify(c.file)}`, c); continue }
    if (c.op === 'add' && files.has(c.file)) { drop(`add targets existing file ${c.file}`, c); continue }
    if (c.op !== 'add' && !files.has(c.file)) { drop(`${c.op} targets missing file ${c.file}`, c); continue }
    if (seen.has(c.file)) { drop(`second change for ${c.file}`, c); continue }
    let content = ''
    if (c.op !== 'delete') {
      if (typeof c.content !== 'string' || !c.content.trim()) { drop('empty content', c); continue }
      content = redact(c.content).trim()
      if (content.length > MAX_FILE_CHARS) { drop(`content longer than ${MAX_FILE_CHARS} characters`, c); continue }
    }
    if (c.op === 'update' && removesUserLines(existing.find((f) => f.file === c.file)?.content, content)) { drop(`update of ${c.file} removes a user-stated line without a newer user-tagged one`, c); continue }
    // Evidence binds to the user: a quote counts only when it sits inside ONE user-role turn (not an assistant or unknown turn, not spanning turns).
    const evidence = []
    for (const e of Array.isArray(c.evidence) ? c.evidence : []) {
      const quote = typeof e?.quote === 'string' ? norm(e.quote) : ''
      const session = byId.get(e?.sessionId)
      if (quote.length < MIN_QUOTE || !session) continue
      const turn = Array.isArray(session.turns) ? session.turns.find((t) => t?.role === 'user' && typeof t.text === 'string' && norm(t.text).includes(quote)) : undefined
      if (turn) evidence.push({ sessionId: session.id, quote, role: 'user' })
    }
    if (!evidence.length) { drop('no evidence quoted from a user message', c); continue }
    seen.add(c.file)
    accepted.push({
      op: c.op,
      file: c.file,
      title: oneLine(typeof c.title === 'string' ? redact(c.title) : c.file, 100),
      description: oneLine(typeof c.description === 'string' ? redact(c.description) : '', 200),
      content,
      reason: oneLine(typeof c.reason === 'string' ? redact(c.reason) : '', 400),
      evidence,
      stale: stalePhrases(c).map((s) => oneLine(redact(s), 80)),
    })
  }
  return { accepted, dropped }
}

/**
 * One model call: the memory and the gathered sessions go in, validated changes come out. Never writes anything.
 * @returns {Promise<{ model: string, changes: object[], dropped: object[], raw: string }>}
 */
export async function propose({ llm, sessions, existing = [], instructions = '', recurred = [], model: override, timeoutMs = 180000, maxTokens = 8000, signal }) {
  if (!llm) throw new Error('no LLM service')
  const m = await pickModel(llm, override)
  if (!m) throw new Error('no model available')
  const ac = new AbortController()
  const stop = () => ac.abort()
  signal?.addEventListener('abort', stop, { once: true })
  try {
    const ask = async () => {
      const prepared = await llm.prepareCall({ provider: m.provider, model: m.model, maxTokens }, ac.signal)
      let out = ''
      for await (const chunk of prepared.stream({
        ...prepared.config,
        system: SYSTEM,
        messages: [{ role: 'user', content: [{ type: 'text', text: buildUserPrompt({ sessions, existing, instructions, recurred }) }] }],
        signal: ac.signal,
      })) {
        if (chunk.type === 'text-delta') out += chunk.text
      }
      return out
    }
    const raw = await within(ask(), timeoutMs, signal)
    const parsed = parseChanges(raw)
    if (!parsed) return { model: m.model, changes: [], dropped: [{ reason: 'the model answer was not the expected JSON object', change: undefined }], raw }
    const { accepted, dropped } = validateChanges({ changes: parsed, sessions, existing })
    return { model: m.model, changes: accepted, dropped, raw }
  } catch (error) {
    ac.abort()
    throw error
  } finally {
    signal?.removeEventListener('abort', stop)
  }
}
