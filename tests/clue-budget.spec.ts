import { expect, it } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { literalClue } from '../src/boundaries.ts'
import { endpointMatches } from '../src/endpoints.ts'

it('bounds repeated multiline probes without truncating submitted matches', () => {
  const text = Array.from({ length: 300 }, (_, i) => `Repeated output line ${i}`).join('\n')
  const messages = Array.from({ length: 5 }, () => createUserMessage({
    content: [{ type: 'text', text }], source: { kind: 'user', form: 'notice', summary: 'Output' },
  }))
  const surface = { messages, events: [], seqs: [], log: [] }
  const budget = { remaining: 16 }
  expect(literalClue(surface, 0, 160, budget).unique).toBe(false)
  expect(budget.remaining).toBeGreaterThan(0)
  for (let i = 1; i < messages.length; i++) literalClue(surface, i, 160, budget)
  expect(budget.remaining).toBe(0)
  expect(endpointMatches(surface, { text: 'Repeated output' })).toHaveLength(messages.length)
})