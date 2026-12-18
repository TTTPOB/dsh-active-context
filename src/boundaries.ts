/** Bounded literal clues and safe reselection help over the same protected Surface. */
import type { Message } from '@deepseek-ai/dsh-llm'
import type { Session, SessionSeq } from '@deepseek-ai/dsh-session'
import type { TokenMeasurement } from '@deepseek-ai/dsh-token-meter'
import { balancedCuts, expandToolPairs, isPassthroughInstruction, selectionSegments, type ProtectionReason, type SurfaceCapture } from './protection.ts'
import type { TextEndpoint } from './types.ts'
import { argumentLeaves, endpointMatches } from './endpoints.ts'

type Protection = ReadonlyMap<SessionSeq, readonly ProtectionReason[]>
type ProtectionClass = Exclude<ProtectionReason, 'live_instructions'>

/** A clue is literal even when no bounded unique endpoint exists. */
export interface LiteralClue {
  readonly role: Message['role'] | null
  readonly text_excerpt: string | null
  readonly unique: boolean
}

function bodyBlocks(message: Message): string[] {
  const blocks = message.content.flatMap(block => block.type === 'text' ? [block.text] : [])
  const kind: string = message.source.kind
  if (kind === 'compact-checkpoint' && blocks.length > 2
    && blocks[0]!.endsWith('<compacted-summary>') && blocks.at(-1) === '</compacted-summary>') return blocks.slice(1, -1)
  if (kind !== 'agent-message') return blocks
  // Relays carry the sender wrapper separately from the actual task body.
  const bodies = blocks.map((text, index) => {
    if (index !== 0) return text
    const wrapper = /^Agent [^\n]* sent a message:\s*/.exec(text)
    return wrapper === null ? text : text.slice(wrapper[0].length)
  }).filter(text => text.length > 0)
  return bodies.length > 0 ? bodies : blocks
}

// Only recommendations share this cap; submitted endpoints always use exhaustive matching.
const searchBudget = () => ({ remaining: 96 })

/** Prefer a real body block and search short unmodified substrings with endpoint semantics. */
export function literalClue(surface: SurfaceCapture, index: number, maxChars = 160, budget = searchBudget()): LiteralClue {
  const message = surface.messages[index]
  if (message == null) return { role: null, text_excerpt: null, unique: false }
  const body = bodyBlocks(message)
  // Argument values are endpoints too; uniqueness below applies the same text-first rule as submission.
  const args = message.role === 'assistant' ? Array.from(argumentLeaves(message), leaf => leaf.text) : []
  const blocks = [...body, ...body.length > 1 ? [body.join('')] : [], ...args]
  const tried = new Set<string>()
  const lengths = new Set([48, 80, maxChars].filter(length => length <= maxChars))
  search: for (const block of blocks) {
    if (budget.remaining <= 0) break
    const chars = Array.from(block)
    const offsets = [0, -1, Math.floor(chars.length / 2)]
    for (let i = 0; i < chars.length && offsets.length < 6; i++) {
      if (chars[i] === '\n') offsets.push(i + 1)
    }
    for (const offset of offsets) {
      for (const length of lengths) {
        if (tried.size >= 12 || budget.remaining <= 0) break search
        const start = offset < 0 ? Math.max(0, chars.length - length) : offset
        const text = chars.slice(start, start + length).join('')
        if (!text || tried.has(text)) continue
        tried.add(text)
        budget.remaining--
        const matches = endpointMatches(surface, { text, role: message.role }, 2)
        if (matches.length === 1 && matches[0]!.index === index) return { role: message.role, text_excerpt: text, unique: true }
      }
    }
  }
  const first = blocks[0]
  return { role: message.role, text_excerpt: first === undefined ? null : Array.from(first.slice(0, maxChars * 2)).slice(0, maxChars).join(''), unique: false }
}

function protectionClass(reasons: readonly ProtectionReason[]): ProtectionClass {
  if (reasons.includes('current_step')) return 'current_step'
  if (reasons.includes('system_or_developer')) return 'system_or_developer'
  return reasons.includes('latest_task_checkpoint') ? 'latest_task_checkpoint' : 'latest_task_input'
}

/** Labels are local to this map; first/last clues delimit consecutive same-class nodes. */
export function protectionGroups(surface: SurfaceCapture, protection: Protection, hideCurrentStep = false, budget = searchBudget()) {
  const groups: { label: string; classification: ProtectionClass; start: number; end: number; count: number; hasLatestTask: boolean }[] = []
  surface.seqs.forEach((seq, index) => {
    const reasons = protection.get(seq)
    if (reasons === undefined || isPassthroughInstruction(reasons)) return
    const classification = protectionClass(reasons)
    const previous = groups.at(-1)
    if (previous?.classification === classification && previous.end === index - 1) {
      previous.end = index
      previous.count++
      previous.hasLatestTask ||= reasons.includes('latest_task_input') || reasons.includes('latest_task_checkpoint')
    } else groups.push({ label: `B${groups.length + 1}`, classification, start: index, end: index, count: 1, hasLatestTask: reasons.includes('latest_task_input') || reasons.includes('latest_task_checkpoint') })
  })
  return groups.map(group => ({
    ...group,
    text: `${group.label} ${group.classification} (${group.count} node${group.count === 1 ? '' : 's'}): `
      + (hideCurrentStep && group.classification === 'current_step' ? '[current Step content not shown]' : [group.start, ...(group.end === group.start ? [] : [group.end])].map(index => {
        const clue = literalClue(surface, index, 80, budget)
        return `${clue.role ?? 'no role'} ${clue.text_excerpt === null ? '[no text block]' : JSON.stringify(clue.text_excerpt)}${clue.unique ? '' : ' [no unique short literal]'}`
      }).join(' → ')),
  }))
}

/** Render the same measured Surface map in a pressure notice and a refreshed tool result. */
export function renderSurfaceMap(
  core: string, surface: SurfaceCapture, protection: Protection, session: Session, measurement: TokenMeasurement,
  fits: (text: string) => boolean, hideCurrentStep = false,
): string | undefined {
  const budget = searchBudget()
  const groups = protectionGroups(surface, protection, hideCurrentStep, budget)
  const { ranges, unavailable } = selectableRanges(surface, protection, session, 0, surface.seqs.length - 1, budget)
  const tokens = new Map(measurement.nodes.map(node => [node.seq, node.tokens]))
  // Only passthrough instructions can be protected inside a selectable range; they stay and split the history.
  const measured = ranges.map(({ range, start, end }) => {
    const segments = [0]
    for (const seq of surface.seqs.slice(start, end + 1)) {
      if (!protection.has(seq)) segments[segments.length - 1]! += tokens.get(seq)!
      else if (segments.at(-1) !== 0) segments.push(0)
    }
    const history = segments.filter(value => value > 0)
    const total = history.reduce((sum, value) => sum + value, 0)
    return history.length > 1 ? { range, tokens: total, largest_segment_tokens: Math.max(...history) } : { range, tokens: total }
  }).sort((a, b) => b.tokens - a.tokens)
  const total = measured.reduce((sum, item) => sum + item.tokens, 0)
  const hardNodes = groups.reduce((sum, group) => sum + group.count, 0)
  const selected: typeof groups = []
  const shown: typeof measured = []
  const render = () => {
    const ordered = [...selected].sort((a, b) => a.start - b.start)
    const omitted = groups.length - ordered.length
    const nodes = hardNodes - ordered.reduce((sum, group) => sum + group.count, 0)
    return core + '\nSelectable ranges are completed history, largest first, with estimated tokens. Each endpoint pair was verified against the current context; submit it unchanged as one region, or choose a finer range inside it. '
      + 'Tokens count only the history that will be replaced. Instruction messages inside a range stay in place; do not repeat them in your summary. When largest_segment_tokens is shown, those instructions split the range and your summary must be smaller than that segment. B labels and protected clues are not endpoints. Submissions are validated again.\n'
      + 'Selectable historical ranges: ' + JSON.stringify(shown)
      + (shown.length === measured.length ? '' : `\nOmitted ${measured.length - shown.length} selectable ranges (${total - shown.reduce((sum, item) => sum + item.tokens, 0)} tokens).`)
      + (unavailable === undefined ? '' : '\n' + unavailable + '.')
      + '\nProtected boundaries in Surface order (consecutive same-class nodes grouped):\n'
      + (ordered.length === 0 ? '[none listed]\n' : ordered.map(group => group.text).join('\n') + '\n')
      + (omitted === 0 ? 'All current Surface protection groups listed.'
        : `Omitted ${omitted} protection groups (${nodes} nodes); there are unlisted boundaries.`)
  }
  if (!fits(render())) return undefined
  const addGroup = (group: typeof groups[number]) => {
    selected.push(group)
    if (!fits(render())) selected.pop()
  }
  for (const group of groups.filter(group => group.hasLatestTask)) addGroup(group)
  for (const item of measured) {
    shown.push(item)
    if (!fits(render())) { shown.pop(); break }
  }
  for (const group of groups.filter(group => !group.hasLatestTask)) addGroup(group)
  return render()
}

/** Return bounded selectable fragments, never summaries, inside the original submitted range. */
export function safeSplitRanges(surface: SurfaceCapture, protection: Protection, session: Session, start: number, end: number) {
  if (surface.seqs.slice(start, end + 1).some(seq => protection.get(seq)?.includes('current_step'))) {
    return { ranges: [], unavailable: 'current_step is a hard rejection; no split suggestions' }
  }
  const { ranges, unavailable } = selectableRanges(surface, protection, session, start, end)
  return { ranges: ranges.slice(0, 4).map(item => item.range), omitted_ranges: Math.max(0, ranges.length - 4), unavailable }
}

/** Find historical spans using the same closure, balance and instruction cuts as preflight. */
function selectableRanges(surface: SurfaceCapture, protection: Protection, session: Session, start: number, end: number, budget = searchBudget()) {
  const expand = expandToolPairs(surface.messages)
  const safe = (left: number, right: number) => {
    const expanded = expand(left, right)
    return !expanded.missingCounterpart && expanded.start >= start && expanded.end <= end
      && balancedCuts(session, surface, expanded.start, expanded.end)
      && selectionSegments(session, surface, protection, expand, expanded.start, expanded.end) !== undefined ? expanded : undefined
  }
  const ranges: { range: [TextEndpoint, TextEndpoint]; start: number; end: number }[] = []
  const endpoint = (first: number, last: number, stride: 1 | -1) => {
    for (let index = first; stride * (last - index) >= 0; index += stride) {
      if (budget.remaining <= 0) return undefined
      if (protection.has(surface.seqs[index]!)) continue
      const { role, text_excerpt, unique } = literalClue(surface, index, 160, budget)
      if (unique && role !== null && text_excerpt !== null) return { index, endpoint: { role, text: text_excerpt } }
    }
    return undefined
  }
  let unavailable = 0
  for (let index = start; index <= end;) {
    const span = safe(index, index)
    if (span === undefined) { index = expand(index, index).end + 1; continue }
    const first = index
    index = span.end + 1
    while (index <= end) {
      const next = safe(index, index)
      if (next === undefined) break
      index = next.end + 1
    }
    const left = endpoint(first, index - 1, 1)
    const right = left && endpoint(index - 1, first, -1)
    if (left === undefined || right === undefined) { unavailable++; continue }
    const expanded = safe(left.index, right.index)
    if (expanded === undefined) { unavailable++; continue }
    ranges.push({ range: [left.endpoint, right.endpoint], start: expanded.start, end: expanded.end })
  }
  if (unavailable > 0) {
    const reason = budget.remaining <= 0 ? 'Endpoint search budget reached; some fragments omitted'
      : `${unavailable} fragment(s) have no unique selectable endpoints`
    return { ranges, unavailable: reason }
  }
  return { ranges, unavailable: ranges.length === 0 ? 'No fragment fits protection and complete balanced tool spans' : undefined }
}
