import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const tempDir = () => mkdtempSync(join(tmpdir(), 'dream-test-'))

/** sessions: [{ header, title?, events: [{ type, text, time }] }]. Honours the `type` filter like session-query does. */
export function fakeQuery(sessions) {
  const find = (id) => sessions.find((s) => s.header.id === id)
  return {
    filterSessions: async () => sessions.map((s) => ({ header: s.header, live: false, persisted: true })),
    filterEvents: async (id, filters) => {
      const s = find(id)
      if (!s) throw new Error('missing session')
      let events = s.events.map((e, i) => ({ sessionId: id, seq: i, surface: 'current', ...e }))
      for (const f of filters) if (f.kind === 'type') events = events.filter((e) => f.values.includes(e.type))
      return events
    },
    readTitle: async (id) => (find(id)?.title ? { title: find(id).title } : undefined),
  }
}

/** A model service that records every stream call in `calls` and answers with `answer`. */
export function fakeLlm({ models = ['claude-sonnet-5-5'], answer = '{"changes":[]}', calls = [] } = {}) {
  return {
    calls,
    listProviders: async () => [{ id: 'p' }],
    listModels: async () => models.map((id) => ({ id })),
    prepareCall: async (selection) => ({
      config: { selection },
      stream: async function* (args) { calls.push(args); yield { type: 'text-delta', text: answer } },
    }),
  }
}

export const user = (text, time = 2_000) => ({ type: 'user/message', text, time })
export const assistant = (text, time = 2_000) => ({ type: 'assistant/message', text, time })
export const tool = (text, time = 2_000) => ({ type: 'tool/result', text, time })
