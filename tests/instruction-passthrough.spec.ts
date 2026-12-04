import { isDeepStrictEqual } from 'node:util'
import { expect, it } from 'vitest'
import { createMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionSeq } from '@deepseek-ai/dsh-session'
import { providerFixture } from './provider-fixture.ts'

function instruction(session: Session, text: string) {
  return session.append('user/message', createUserMessage({
    content: [{ type: 'text', text }], source: { kind: 'acp-pressure', form: 'instructions' },
  }), { surfaceOp: 'append' })
}

function history(session: Session, shortMiddle = false, shortHead = false) {
  const work = (text: string) => session.append('assistant/message', { turn: 3, step: 1, stream: [],
    message: createMessage({ role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model', provider: 'author', model: 'working' } }),
  }, { surfaceOp: 'append' })
  return [work('Original first conclusion ' + (shortHead ? 'opening request '.repeat(60) : 'head detail '.repeat(200))), instruction(session, 'Keep instruction A verbatim.'),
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
    expect(transactions.map(event => event.data.shadowedSeqs).toSorted((a, b) => a[0]! - b[0]!)).toEqual([0, 2, 4].map(index => [original[index]!.seq]))
    // The middle segment is the largest, so it carries the authored summary.
    const authored = transactions.find(event => isDeepStrictEqual(event.data.shadowedSeqs, [original[2].seq]))!
    expect(authored.data.summary).toEqual([{ type: 'text', text: summary }])
    expect(transactions[0]).toBe(authored)
    const referenceText = (index: number) => transactions.find(event => event.data.shadowedSeqs[0] === original[index]!.seq)!.data.summary
    expect(referenceText(0)).toEqual([{ type: 'text', text: 'History compressed into the summary below.' }])
    expect(referenceText(4)).toEqual([{ type: 'text', text: 'History compressed into the summary above.' }])
    const replacementOf = (seq: SessionSeq) => log.find(event => event.type === 'user/message' && event.sourceEventSeqs?.includes(seq))!.seq
    const replacements = transactions.map(transaction => replacementOf(transaction.seq))
    const [head, middle, tail] = [0, 2, 4].map(index => replacementOf(transactions.find(event => event.data.shadowedSeqs[0] === original[index]!.seq)!.seq))
    const live = f.session.surface.nodes
    expect(live.slice(live.indexOf(head!), live.indexOf(tail!) + 1)).toEqual([head, original[1].seq, middle, original[3].seq, tail])
    for (const event of [original[1], original[3]]) {
      expect(f.session.eventAt(event.seq)).toEqual(event)
      expect(f.session.deriveEventMessage(f.session.eventAt(event.seq)!)).toEqual(event.data)
    }
    const tokens = f.ctx.tokenMeter.measure(f.session).nodes.filter(node => replacements.includes(node.seq)).reduce((sum, node) => sum + node.tokens, 0)
    expect(facts.regions[0]).toMatchObject({ status: 'committed', range, source_start_seq: original[0].seq, source_end_seq: original[4].seq,
      retained_instruction_nodes: 2, placeholder_segments: 2, skipped_segments: 0, replacement_tokens: tokens,
      readback: { summary_seq: authored.seq } })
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

it('puts the summary on the largest history segment when a small segment precedes the first instruction', async () => {
  let original!: ReturnType<typeof history>
  const f = await providerFixture(session => { original = history(session, false, true) })
  try {
    const long = 'Preserved the completed conclusions with their evidence. '.repeat(30)
    const { result, facts } = await f.submit(f.input([{ range, summary: long }]))
    expect(result.isError, JSON.stringify(result)).toBe(false)
    const log = f.session.snapshotEvents()
    const transactions = log.filter(event => event.type === 'compaction/summary')
    const authored = transactions.find(event => event.data.summary[0]?.type === 'text' && event.data.summary[0].text === long)!
    expect(authored.data.shadowedSeqs).not.toContain(original[0].seq)
    expect(facts.regions[0]).toMatchObject({ status: 'committed', readback: { summary_seq: authored.seq } })
    const live = f.session.surface.nodes
    const summaryNode = log.find(event => event.type === 'user/message' && event.sourceEventSeqs?.includes(authored.seq))!.seq
    const references = transactions.filter(event => event !== authored)
    expect(references.map(event => event.data.shadowedSeqs[0])).toEqual([original[0].seq, original[4].seq])
    for (const transaction of references) {
      const node = log.find(event => event.type === 'user/message' && event.sourceEventSeqs?.includes(transaction.seq))!.seq
      const text = transaction.data.summary[0]?.type === 'text' ? transaction.data.summary[0].text : ''
      expect(text).toMatch(live.indexOf(node) < live.indexOf(summaryNode) ? /below\.$/ : /above\.$/)
    }
  } finally { await f.dispose() }
})

it('explains a summary that is larger than every history segment in terms of the whole region', async () => {
  const f = await providerFixture(session => { history(session) })
  try {
    const { facts } = await f.submit(f.input([{ range, summary: 'Too long. '.repeat(2000) }]))
    expect(facts.regions[0]).toMatchObject({ status: 'failed' })
    expect(facts.regions[0].error).toMatch(/summary replaces only the largest one, which has \d+ of the region's \d+ tokens/)
    expect(f.session.snapshotEvents().filter(event => event.type === 'compaction/summary')).toEqual([])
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

it('reports the Log seq range after an earlier compression put a newer checkpoint first', async () => {
  let original!: ReturnType<typeof history>
  const f = await providerFixture(session => { original = history(session) })
  try {
    const first = await f.submit(f.input([{ range: [{ text: 'Original first conclusion' }, { text: 'Original first conclusion' }], summary: 'Earlier head digest.' }]))
    expect(first.result.isError, JSON.stringify(first.result)).toBe(false)
    const checkpoint = f.session.snapshotEvents().find(event => event.type === 'user/message' && event.sourceEventSeqs?.includes(original[0].seq))!.seq
    expect(checkpoint).toBeGreaterThan(original[4].seq)
    // The checkpoint becomes selectable once its Step has ended.
    f.session.append('tool/result', { turn: 4, step: 1, message: createToolResultMessage({ callId: f.identity.callId, isError: false, content: [] }) }, { surfaceOp: 'append' })
    f.session.append('step/end', { turn: 4, step: 1 })
    f.session.append('step/start', { turn: 4, step: 2 })
    const { result, facts } = await f.submit(f.input([{ range: [{ text: 'Earlier head digest.' }, { text: 'Original last conclusion' }], summary }]), { ...f.identity, step: 2 })
    expect(result.isError, JSON.stringify(result)).toBe(false)
    expect(facts.regions[0]).toMatchObject({ source_start_seq: original[1].seq, source_end_seq: checkpoint })
    for (const event of f.session.snapshotEvents()) {
      if (event.type !== 'compaction/summary' || event.data.summary[0]?.type !== 'text') continue
      if (event.data.summary[0].text.startsWith('History compressed')) expect(event.data.summary[0].text).not.toMatch(/\d/)
    }
  } finally { await f.dispose() }
})

it('lists the hard blocker before instructions that would have filled the diagnostic', async () => {
  const f = await providerFixture(session => {
    history(session)
    for (const text of ['Extra one', 'Extra two', 'Extra three', 'Extra four']) instruction(session, text)
  })
  try {
    const { facts } = await f.submit(f.input([{ range: [{ text: 'Original first conclusion' }, { text: 'current task' }], summary }]))
    const error: string = facts.regions[0].error
    const shown = JSON.parse(error.slice(error.indexOf('['), error.indexOf(']', error.indexOf('reasons')) + error.slice(error.indexOf(']', error.indexOf('reasons'))).indexOf('}]') + 2))
    expect(error).toMatch(/Protected blockers: 7; showing 4/)
    expect(shown[0].reasons).toContain('latest_task_input')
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
