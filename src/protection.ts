/** ACP protection and exact tool-pair checks over current interpreted Surface nodes. */
import type { Message, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import { toolPairingBalancedBefore, toolPairingBalancedAfter } from '@deepseek-ai/dsh-compaction'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionObservation } from '@deepseek-ai/dsh-session-query'
import type { AcpConfig } from './types.ts'

/** Immutable values sampled together by Query capture. */
export interface SurfaceCapture {
  readonly seqs: readonly SessionSeq[]
  readonly events: readonly SessionEvent[]
  readonly messages: readonly (Message | null)[]
  readonly log: readonly SessionEvent[]
}

/** The official SessionQuery peer does not include the synchronous capture extension. */
interface CaptureQuery {
  captureSession<T>(
    id: Session['id'],
    consume: (reader: Pick<Session, 'id'>, observation: SessionObservation) => T & (T extends PromiseLike<unknown> ? never : unknown),
    options: { projectionMode: 'none' },
  ): Promise<T>
}

export function captureQuery(ctx: Context): CaptureQuery {
  const query = ctx.sessionQuery
  if (!('captureSession' in query) || typeof query.captureSession !== 'function') {
    throw new Error('ACP requires SessionQuery.captureSession (capture-capable Session/Query fork required)')
  }
  return query as CaptureQuery
}

/** Detach one actual live Surface while the Query capture reader is borrowed. */
export function sampleSurface(agent: Agent, reader: Pick<Session, 'id'>, observation: SessionObservation): SurfaceCapture {
  const session = agent.session
  if (reader !== session) throw new Error('ACP: Query did not select the calling live Session')
  const seqs = [...session.surface.nodes]
  const events = seqs.map(seq => {
    const event = observation.events[seq]
    if (event === undefined) throw new Error(`ACP: Surface node ${seq} is outside the observed Log`)
    return event
  })
  return { seqs, events, messages: events.map(event => structuredClone(session.deriveEventMessage(event))), log: [...observation.events] }
}

function isTaskInput(message: Message, config: AcpConfig): boolean {
  if (message.role !== 'user') return false
  const source = message.source
  if ('form' in source && source.form === 'notice') return false
  const kind: string = source.kind
  return config.taskSourceKinds.includes(kind)
    && (kind !== 'agent-message' || ('form' in source && source.form === 'relay'))
}

/**
 * Track only the latest task and native checkpoints carrying it, in forward Log order.
 * @param events - Original committed Log events in ascending seq order.
 * @param config - Enabled task source kinds; notices never establish a task.
 * @returns Task/carrier seqs to intersect with the current Surface.
 */
export function latestTaskCarriers(events: Iterable<SessionEvent>, config: AcpConfig): ReadonlySet<SessionSeq> {
  const carriers = new Set<SessionSeq>()
  for (const event of events) {
    if (event.type !== 'user/message') continue
    if (isTaskInput(event.data, config)) {
      carriers.clear()
      carriers.add(event.seq)
    } else if (event.data.source.kind === 'compact-checkpoint' && event.surfaceOp !== 'append'
      && event.sourceEventSeqs?.some(seq => carriers.has(seq))) {
      carriers.add(event.seq)
    }
  }
  return carriers
}

/** Reasons attached to each protected current Surface node. */
export type ProtectionReason = 'system_or_developer' | 'live_instructions' | 'current_step' | 'latest_task_input' | 'latest_task_checkpoint'

/** Identify protected nodes and all applicable reasons for actionable rejection diagnostics. */
export function protectedNodes(
  surface: SurfaceCapture,
  position: { readonly turn: number; readonly step: number },
  config: AcpConfig,
  phase: 'execution' | 'pre-step' = 'execution',
): ReadonlyMap<SessionSeq, readonly ProtectionReason[]> {
  const step = surface.log.findLast(event => event.type === 'step/start')
  if (phase === 'execution') {
    if (step?.type !== 'step/start' || step.data.turn !== position.turn || step.data.step !== position.step) {
      throw new Error('ACP: the calling Step is no longer current')
    }
  } else {
    const turn = surface.log.findLast(event => event.type === 'turn/start' || event.type === 'turn/end')
    const boundary = surface.log.findLast(event => event.type === 'step/start' || event.type === 'step/end')
    const previousStep = step?.type === 'step/start' && step.data.turn === position.turn ? step.data.step : 0
    if (turn?.type !== 'turn/start' || turn.data.turn !== position.turn || position.step !== previousStep + 1
      || boundary?.type === 'step/start') throw new Error('ACP: pressure map requires the actual pre-step position')
  }
  const nodes = new Map<SessionSeq, readonly ProtectionReason[]>()
  const latestTaskNodes = latestTaskCarriers(surface.log, config)
  surface.seqs.forEach((seq, index) => {
    const event = surface.events[index]
    const message = surface.messages[index]
    const reasons: ProtectionReason[] = []
    if (event?.type === 'system/message' || event?.type === 'developer/message') reasons.push('system_or_developer')
    if (phase === 'execution' && step !== undefined && seq >= step.seq) reasons.push('current_step')
    if (message != null && 'form' in message.source && message.source.form === 'instructions') reasons.push('live_instructions')
    if (latestTaskNodes.has(seq)) reasons.push(message?.source.kind === 'compact-checkpoint' ? 'latest_task_checkpoint' : 'latest_task_input')
    if (reasons.length > 0) nodes.set(seq, reasons)
  })
  return nodes
}

/** A selection failure can be reported without hiding a host/service failure. */
export class RegionSelectionError extends Error {}

/** Index intersecting tool spans once for closure checks over a captured Surface. */
export function expandToolPairs(messages: readonly (Message | null)[]) {
  const pending = new Map<ToolCallId, number[]>()
  const pairs: [number, number][] = []
  const missing = new Set<number>()
  messages.forEach((message, index) => {
    if (message?.role === 'assistant') {
      for (const block of message.content) {
        if (block.type === 'tool-call') pending.set(block.id, [...pending.get(block.id) ?? [], index])
      }
    } else if (message?.role === 'tool') {
      const call = pending.get(message.toolCallId)?.shift()
      if (call === undefined) missing.add(index)
      else pairs.push([call, index])
    }
  })
  for (const calls of pending.values()) for (const index of calls) missing.add(index)
  const spans: [number, number][] = []
  for (const [call, result] of pairs.sort((a, b) => a[0] - b[0])) {
    const previous = spans.at(-1)
    if (previous !== undefined && previous[1] >= call) previous[1] = Math.max(previous[1], result)
    else spans.push([call, result])
  }
  // Index interior positions too: even text alone can cut a tool span.
  const spanAt: ([number, number] | undefined)[] = []
  for (const span of spans) for (let index = span[0]; index <= span[1]; index++) spanAt[index] = span
  const missingBefore = [0]
  for (let index = 0; index < messages.length; index++) missingBefore.push(missingBefore[index]! + Number(missing.has(index)))
  return (left: number, right: number) => {
    const start = spanAt[left]?.[0] ?? left
    const end = spanAt[right]?.[1] ?? right
    return { start, end, missingCounterpart: missingBefore[end + 1] !== missingBefore[start] }
  }
}

export function isPassthroughInstruction(reasons: readonly ProtectionReason[]): boolean {
  return reasons.length === 1 && reasons[0] === 'live_instructions'
}

export function balancedCuts(session: Session, surface: SurfaceCapture, start: number, end: number): boolean {
  return toolPairingBalancedBefore(session, surface.seqs[start]!) && toolPairingBalancedAfter(session, surface.seqs[end]!)
}

/** Split a tool-complete range only where the protected instructions can stay untouched. */
export function selectionSegments(
  session: Session, surface: SurfaceCapture, protection: ReadonlyMap<SessionSeq, readonly ProtectionReason[]>,
  expand: ReturnType<typeof expandToolPairs>, start: number, end: number,
): { spans: [number, number][]; instructions: number } | undefined {
  const spans: [number, number][] = []
  let first = start
  let instructions = 0
  for (let index = start; index <= end; index++) {
    const reasons = protection.get(surface.seqs[index]!)
    if (reasons === undefined) continue
    if (!isPassthroughInstruction(reasons)) return undefined
    if (first < index) spans.push([first, index - 1])
    first = index + 1
    instructions++
  }
  if (first <= end) spans.push([first, end])
  if (instructions > 0 && spans.some(([left, right]) => {
    const expanded = expand(left, right)
    return expanded.start !== left || expanded.end !== right || expanded.missingCounterpart || !balancedCuts(session, surface, left, right)
  })) return undefined
  return { spans, instructions }
}

/** Each selected call occurrence must have exactly one selected matching result. */
export function assertCompleteToolPairs(messages: readonly (Message | null)[]): void {
  const pending = new Map<ToolCallId, number>()
  for (const message of messages) {
    if (message?.role === 'assistant') {
      for (const block of message.content) {
        if (block.type !== 'tool-call') continue
        pending.set(block.id, (pending.get(block.id) ?? 0) + 1)
      }
    }
    if (message?.role === 'tool') {
      const count = pending.get(message.toolCallId) ?? 0
      if (count === 0) throw new Error(`ACP: selected result ${message.toolCallId} has no selected call`)
      if (count === 1) pending.delete(message.toolCallId)
      else pending.set(message.toolCallId, count - 1)
    }
  }
  if (pending.size > 0) throw new Error('ACP: selection splits a tool call/result pair')
}
