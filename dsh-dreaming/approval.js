export const APPLY = 'Apply'
export const REJECT = 'Reject'
const QUESTION_MAX = 1500
const LISTED = 8

/** A short card text: what would change and where the full diff with evidence is. The card is not the place for a long diff. */
export function approvalText({ changes, reportPath }) {
  const lines = [`Apply ${changes.length} memory change(s) from this dream?`]
  for (const c of changes.slice(0, LISTED)) lines.push(`- ${c.op.toUpperCase()} ${c.file}: ${c.title}`)
  if (changes.length > LISTED) lines.push(`- and ${changes.length - LISTED} more`)
  lines.push(`Full diff and quoted evidence: ${reportPath}`, 'Replaced or removed files are backed up first.')
  const text = lines.join('\n')
  return text.length > QUESTION_MAX ? text.slice(0, QUESTION_MAX) + '…' : text
}

/** @returns {Promise<'apply' | 'reject' | 'unavailable'>} 'unavailable' when no card can be shown or it failed: the caller must then apply nothing. */
export async function askApproval({ questions, agent, proposal, reportPath, signal }) {
  if (typeof questions?.ask !== 'function' || !agent) return 'unavailable'
  let answer
  try {
    answer = await questions.ask({
      agent,
      ...(signal ? { signal } : {}),
      questions: [{ id: 'dream', header: 'Apply dream?', question: approvalText({ changes: proposal.changes, reportPath }), options: [{ label: APPLY }, { label: REJECT }] }],
    })
  } catch { return 'unavailable' }
  const picked = answer?.answers?.find((a) => a?.id === 'dream')?.selected
  return Array.isArray(picked) && picked.includes(APPLY) ? 'apply' : 'reject'
}
