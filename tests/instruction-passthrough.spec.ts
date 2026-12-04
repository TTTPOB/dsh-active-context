import { expect, it } from 'vitest'
import { createMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { providerFixture } from './provider-fixture.ts'

function instruction(session: Session, text: string) {
  return session.append('user/message', createUserMessage({
    content: [{ type: 'text', text }], source: { kind: 'acp-pressure', form: 'instructions' },
  }), { surfaceOp: 'append' })
}

function history(session: Session, shortMiddle = false) {
  const work = (text: string) => session.append('assistant/message', { turn: 3, step: 1, stream: [],
    message: createMessage({ role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model', provider: 'author', model: 'working' } }),
  }, { surfaceOp: 'append' })
  return [work('Original first conclusion ' + 'head detail '.repeat(200)), instruction(session, 'Keep instruction A verbatim.'),
    work(shortMiddle ? 'Tiny middle' : 'Original middle conclusion ' + 'middle detail '.repeat(200)), instruction(session, 'Keep instruction B verbatim.'),
    work('Original last conclusion ' + 'tail detail '.repeat(200))] as const
}

const range = [{ text: 'Original first conclusion' }, { text: 'Original last conclusion' }]
const summary = 'Preserved the three completed conclusions.'

it('commits one region across two instructions, preserving their seqs, content and Surface order', async () => {
  let original!: ReturnType<typeof history>
  const f = await providerFixture(session => { original = history(session) })
  try {
    const { result, facts } = await f.submit(f.input([{ range, summary }]))
    expect(result.isError, JSON.stringify(result)).toBe(false)
    const log = f.session.snapshotEvents()
    const transactions = log.filter(event => event.type === 'compaction/summary')
    expect(transactions.map(event => event.data.shadowedSeqs)).toEqual([0, 2, 4].map(index => [original[index]!.seq]))
    expect(transactions[0]!.data.summary).toEqual([{ type: 'text', text: summary }])
    for (const event of transactions.slice(1)) {
      expect(event.data.summary).toHaveLength(1)
      expect(event.data.summary[0]).toMatchObject({ type: 'text', text: expect.stringContaining(String(original[0].seq)) })
    }
    const replacements = transactions.map(transaction => log.find(event => event.type === 'user/message' && event.sourceEventSeqs?.includes(transaction.seq))!.seq)
    const live = f.session.surface.nodes
    expect(live.slice(live.indexOf(replacements[0]!), live.indexOf(replacements[2]!) + 1))
      .toEqual([replacements[0], original[1].seq, replacements[1], original[3].seq, replacements[2]])
    for (const event of [original[1], original[3]]) {
      expect(f.session.eventAt(event.seq)).toEqual(event)
      expect(f.session.deriveEventMessage(f.session.eventAt(event.seq)!)).toEqual(event.data)
    }
    const tokens = f.ctx.tokenMeter.measure(f.session).nodes.filter(node => replacements.includes(node.seq)).reduce((sum, node) => sum + node.tokens, 0)
    expect(facts.regions[0]).toMatchObject({ status: 'committed', range, source_start_seq: original[0].seq, source_end_seq: original[4].seq,
      retained_instruction_nodes: 2, placeholder_segments: 2, skipped_segments: 0, replacement_tokens: tokens,
      readback: { summary_seq: transactions[0]!.seq } })
    expect(facts.execution_order).toEqual([0])
    expect(f.adapter.calls).toBe(0)
  } finally { await f.dispose() }
})

it('skips a small placeholder segment and still commits a later segment', async () => {
  let original!: ReturnType<typeof history>
  const f = await providerFixture(session => { original = history(session, true) })
  try {
    const { result, facts } = await f.submit(f.input([{ range, summary }]))
    expect(result.isError, JSON.stringify(result)).toBe(false)
    expect(facts).toMatchObject({ status: 'compressed', regions: [{ status: 'committed', retained_instruction_nodes: 2, placeholder_segments: 1, skipped_segments: 1 }] })
    expect(facts).not.toHaveProperty('retry')
    const log = f.session.snapshotEvents()
    expect(log.filter(event => event.type === 'compaction/summary').map(event => event.data.shadowedSeqs)).toEqual([[original[0].seq], [original[4].seq]])
    expect(log.filter(event => event.type === 'compaction/end' && event.data.error !== undefined)).toHaveLength(1)
    expect(f.session.surface.nodes).toContain(original[2].seq)
  } finally { await f.dispose() }
})

it('trims instruction endpoints while preserving the original reported source range', async () => {
  let original!: ReturnType<typeof history>
  const f = await providerFixture(session => { original = history(session) })
  try {
    const { result, facts } = await f.submit(f.input([{ range: [{ text: 'Keep instruction A' }, { text: 'Keep instruction B' }], summary }]))
    expect(result.isError, JSON.stringify(result)).toBe(false)
    const transactions = f.session.snapshotEvents().filter(event => event.type === 'compaction/summary')
    expect(transactions.map(event => event.data.shadowedSeqs)).toEqual([[original[2].seq]])
    expect(f.session.surface.nodes).toEqual(expect.arrayContaining([original[1].seq, original[3].seq]))
    expect(facts.regions[0]).toMatchObject({ source_start_seq: original[1].seq, source_end_seq: original[3].seq,
      retained_instruction_nodes: 2, placeholder_segments: 0, skipped_segments: 0 })
  } finally { await f.dispose() }
})

it('still rejects ranges crossing a latest task or reaching the current Step', async () => {
  const f = await providerFixture()
  try {
    const s = f.session
    s.append('tool/result', { turn: 4, step: 1, message: createToolResultMessage({ callId: f.identity.callId, isError: false, content: [] }) }, { surfaceOp: 'append' })
    s.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Historical tail' }], source: { kind: 'user', form: 'notice', summary: 'Tail' } }), { surfaceOp: 'append' })
    s.append('step/end', { turn: 4, step: 1 })
    s.append('step/start', { turn: 4, step: 2 })
    instruction(s, 'Current Step instruction')
    for (const [start, end, reason] of [
      ['completed 3', 'Historical tail', 'latest_task_input'],
      ['Historical tail', 'Current Step instruction', 'current_step'],
    ]) {
      const { result, facts } = await f.submit(f.input([{ range: [{ text: start! }, { text: end! }], summary }]), { ...f.identity, step: 2 })
      expect(result.error?.info?.code).toBe('ACP_ALL_FAILED')
      expect(facts.regions[0].error).toContain(reason)
    }
    expect(s.snapshotEvents().filter(event => event.type === 'compaction/start')).toEqual([])
  } finally { await f.dispose() }
})
