/** Independent region validation and tail-to-head native transactions without rollback. */
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, HarnessError } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { CompactionId } from '@deepseek-ai/dsh-compaction'
import type {} from '@deepseek-ai/dsh-token-meter'
import { assertCompleteToolPairs, balancedCuts, expandToolPairs, isPassthroughInstruction, RegionSelectionError, captureQuery, protectedNodes, sampleSurface, selectionSegments, type ProtectionReason, type SurfaceCapture } from './protection.ts'
import { literalClue, safeSplitRanges } from './boundaries.ts'
import { endpointClues, endpointMatches } from './endpoints.ts'
import type { ActiveCompactionEngine } from './provider.ts'
import type { AcpConfig, AcpState, BatchFacts, CompressInput, ExecutionIdentity, RegionFact, RenderedStatus, ResolvedRegion, ResolvedSegment, TextEndpoint } from './types.ts'
import type { ToolExecutionFailure, ToolRunContext } from '@deepseek-ai/dsh-tools'

/** Reject malformed author budgets before any native compaction transaction starts. */
function validateInput(ctx: Context, input: CompressInput, config: AcpConfig): void {
  if (input.regions.length === 0 || input.regions.length > config.maxRegions) {
    throw new Error(`ACP: submit 1-${config.maxRegions} non-overlapping regions`)
  }
  let bytes = 0
  let tokens = 0
  input.regions.forEach((region, index) => {
    if (region.range.length !== 2) throw new Error(`ACP: region ${index} requires exactly two text endpoints`)
    region.range.forEach((endpoint, position) => {
      if (endpoint.text.length === 0) throw new Error(`ACP: region ${index} endpoint ${position} text must not be empty`)
    })
    if (region.summary.trim().length === 0) throw new Error(`ACP: summary ${index} must not be empty`)
    bytes += Buffer.byteLength(region.summary, 'utf8')
    tokens += ctx.tokenMeter.estimateMessage(createUserMessage({ content: [{ type: 'text', text: region.summary }], source: { kind: 'user' } }))
  })
  if (bytes > config.summaryMaxBytes || tokens > config.summaryMaxTokens) {
    throw new Error(`ACP: batch summaries exceed the total budget (${tokens} tokens, ${bytes} bytes)`)
  }
}

/** Scan every current node for a unique endpoint. */
function resolveEndpoint(surface: SurfaceCapture, endpoint: TextEndpoint, regionIndex: number, position: number): number {
  const matches = endpointMatches(surface, endpoint)
  if (matches.length === 1) return matches[0]!.index
  const bounded = (text: string) => Array.from(text).slice(0, 160).join('')
  if (matches.length === 0) {
    const roleMatches = endpoint.role === undefined ? [] : endpointMatches(surface, { text: endpoint.text })
    const actualRoles = [...new Set(roleMatches.map(match => match.role))]
    const roleMismatch = actualRoles.length === 0 ? ''
      : ' Role mismatch: this text exists under actual_roles, not the requested role; no role was changed.'
    throw new RegionSelectionError(
      `ACP: region ${regionIndex} endpoint ${position} has no match: text was not found in any eligible message text or decoded assistant tool-call string value${endpoint.role === undefined ? '' : ' with the requested role'}. Never choose endpoints from any context_compress arguments (including earlier failed/partial calls) or run_code code that calls context_compress; neither is searched. Reasoning and ACP notices/status/results are not searchable.${roleMismatch} Copy a contiguous literal substring from one message without rewording; for a tool-call argument, use only its string value, without the key name or JSON quotes. ${JSON.stringify({ text: bounded(endpoint.text), role: endpoint.role, actual_roles: actualRoles.length === 0 ? undefined : actualRoles, candidate_count: 0 })}`,
    )
  }
  const clues = endpointClues(surface, endpoint, matches)
  throw new RegionSelectionError(`ACP: region ${regionIndex} endpoint ${position} is ambiguous in eligible current derived message text or decoded assistant tool-call string values (text first; case-sensitive literal substring, no normalization; ACP pressure/status displays and context_compress results excluded as endpoints). Choose more distinctive text or add role. ${JSON.stringify({ text: bounded(endpoint.text), role: endpoint.role, candidate_count: matches.length, shown: clues.length, clues })}`)
}

/** Report bounded blocker text and reasons without introducing another selection interface. */
function rejectProtected(
  surface: SurfaceCapture, seqs: readonly SessionSeq[], protection: ReadonlyMap<SessionSeq, readonly ProtectionReason[]>,
  regionIndex: number, phase: 'preflight' | 'revalidation', agent: Agent, originalStart: number, originalEnd: number,
): never {
  // Instructions alone never reject a region, so show the hard blockers first.
  const blocked = seqs.filter(seq => protection.has(seq))
    .sort((a, b) => Number(isPassthroughInstruction(protection.get(a)!)) - Number(isPassthroughInstruction(protection.get(b)!)))
  const blockers = blocked.slice(0, 4).map(seq => {
    const index = surface.seqs.indexOf(seq)
    const message = surface.messages[index]
    const clue = literalClue(surface, index)
    return {
      role: message?.role ?? null,
      event_type: surface.events[index]?.type,
      reasons: protection.get(seq),
      selection_origin: index >= originalStart && index <= originalEnd ? 'original_range' : 'tool_pair_expansion',
      text_excerpt: clue.text_excerpt,
      unique: clue.unique,
    }
  })
  const currentStep = blocked.some(seq => protection.get(seq)?.includes('current_step'))
  const splits = currentStep
    ? { ranges: [], unavailable: 'current_step is a hard rejection; no split suggestions' }
    : safeSplitRanges(surface, protection, agent.session, originalStart, originalEnd)
  const status = `${phase} rejected this region; independent regions may continue.`
  const carrier = blocked.some(seq => protection.get(seq)?.includes('latest_task_checkpoint'))
    ? ' A blocked summary carries the latest request driving the current Turn and is protected until a newer request arrives.' : ''
  throw new RegionSelectionError(
    `ACP: region ${regionIndex} contains protected context. ${status}`
    + ` Protected blockers: ${blocked.length}; showing ${blockers.length}. ${JSON.stringify(blockers)}`
    + carrier
    + ` Safe split ranges (within original range; write a separate summary for each; finer selections allowed): ${JSON.stringify(splits)}.`
    + ' Each range includes both complete endpoint nodes and every node between them.'
    + (currentStep ? ' Current-Step nodes can only be compressed in a later Step; other protection rules still apply.'
      : ' Move the boundaries or split around the blockers.')
    + ' Tool-call/result pairs are automatically completed before protection checks. Retry with distinctive literal text endpoints, not diagnostic metadata. A null text_excerpt means the node has no text block.',
  )
}

/** Resolve independent selections, then reject every participant in a positional conflict. */
export async function preflightRegions(
  ctx: Context, agent: Agent, identity: ExecutionIdentity, input: CompressInput, config: AcpConfig,
): Promise<{ regions: ResolvedRegion[]; facts: RegionFact[] }> {
  validateInput(ctx, input, config)
  return captureQuery(ctx).captureSession(agent.id, (reader, observation) => {
    const surface = sampleSurface(agent, reader, observation)
    const protection = protectedNodes(surface, identity, config)
    const expand = expandToolPairs(surface.messages)
    const measurement = ctx.tokenMeter.measure(agent.session)
    if (!isDeepStrictEqual(measurement.nodes.map(node => node.seq), surface.seqs)) throw new Error('ACP: Surface changed during preflight; select current text again')
    const facts: RegionFact[] = input.regions.map((item, inputIndex) => ({
      inputIndex, range: item.range, expanded: false, status: 'not_attempted',
      shadowedSeqs: [], shadowedRouteTokens: 0, shadowedHeuristicTokens: 0,
      retainedInstructionNodes: 0, placeholderSegments: 0, skippedSegments: 0,
    }))
    const resolved: ResolvedRegion[] = []
    input.regions.forEach((item, inputIndex) => {
      const fact = facts[inputIndex]!
      try {
        const originalStart = resolveEndpoint(surface, item.range[0]!, inputIndex, 0)
        const originalEnd = resolveEndpoint(surface, item.range[1]!, inputIndex, 1)
        if (originalEnd < originalStart) throw new RegionSelectionError(`ACP: region ${inputIndex} endpoints are reversed`)
        const { start: startIndex, end: endIndex, missingCounterpart } = expand(originalStart, originalEnd)
        const seqs = surface.seqs.slice(startIndex, endIndex + 1)
        const measured = measurement.nodes.slice(startIndex, endIndex + 1)
        const segments: ResolvedSegment[] = []
        const endpointSeqs = [surface.seqs[originalStart]!, surface.seqs[originalEnd]!] as const
        facts[inputIndex] = { ...fact, expanded: startIndex !== originalStart || endIndex !== originalEnd, shadowedSeqs: seqs,
          shadowedRouteTokens: measured.reduce((sum, node) => sum + node.tokens, 0),
          shadowedHeuristicTokens: measured.reduce((sum, node) => sum + node.heuristicTokens, 0) }
        // Keep known selections for conflicts even when pairing or protection rejects them.
        resolved.push({ inputIndex, startIndex, endIndex, seqs, endpointSeqs, segments })
        if (missingCounterpart) throw new RegionSelectionError(`ACP: region ${inputIndex} tool call/result counterpart is missing from the current context`)
        if (!balancedCuts(agent.session, surface, startIndex, endIndex)) {
          throw new RegionSelectionError(`ACP: region ${inputIndex} cannot complete balanced native tool-pair boundaries in the current context`)
        }
        const selection = selectionSegments(agent.session, surface, protection, expand, startIndex, endIndex)
        if (selection === undefined || selection.spans.length === 0) {
          rejectProtected(surface, seqs, protection, inputIndex, 'preflight', agent, originalStart, originalEnd)
        }
        facts[inputIndex]!.retainedInstructionNodes = selection.instructions
        const spans = selection.spans.map(([start, end]) => {
          const measuredSegment = measurement.nodes.slice(start, end + 1)
          return { start, end,
            shadowedRouteTokens: measuredSegment.reduce((sum, node) => sum + node.tokens, 0),
            shadowedHeuristicTokens: measuredSegment.reduce((sum, node) => sum + node.heuristicTokens, 0) }
        })
        // The native shrink check compares a summary with its own segment, so the summary replaces the largest one.
        const primary = spans.reduce((best, span) => span.shadowedRouteTokens > best.shadowedRouteTokens ? span : best)
        const reference = (start: number) => `History compressed into the summary ${start < primary.start ? 'below' : 'above'}.`
        facts[inputIndex]!.shadowedRouteTokens = spans.reduce((sum, span) => sum + span.shadowedRouteTokens, 0)
        facts[inputIndex]!.shadowedHeuristicTokens = spans.reduce((sum, span) => sum + span.shadowedHeuristicTokens, 0)
        // The summary commits first so a reference never points to a missing summary.
        for (const span of [primary, ...spans.filter(span => span !== primary)]) {
          segments.push({ input: span === primary ? item : { range: item.range, summary: reference(span.start) }, inputIndex,
            start: surface.seqs[span.start]!, end: surface.seqs[span.end]!, endpointSeqs, seqs: surface.seqs.slice(span.start, span.end + 1),
            events: surface.events.slice(span.start, span.end + 1), messages: surface.messages.slice(span.start, span.end + 1),
            shadowedRouteTokens: span.shadowedRouteTokens, shadowedHeuristicTokens: span.shadowedHeuristicTokens })
        }
      } catch (error) {
        if (!(error instanceof RegionSelectionError)) throw error
        facts[inputIndex]!.status = 'failed'
        facts[inputIndex]!.error = error.message
      }
    })
    for (let left = 0; left < resolved.length; left += 1) {
      for (let right = left + 1; right < resolved.length; right += 1) {
        const a = resolved[left]!
        const b = resolved[right]!
        if (a.startIndex > b.endIndex || b.startIndex > a.endIndex) continue
        const intersectionCount = Math.min(a.endIndex, b.endIndex) - Math.max(a.startIndex, b.startIndex) + 1
        const relation = a.startIndex === b.startIndex && a.endIndex === b.endIndex
          ? `regions ${a.inputIndex} and ${b.inputIndex} have identical ranges`
          : a.startIndex <= b.startIndex && a.endIndex >= b.endIndex
            ? `region ${b.inputIndex} is fully contained in region ${a.inputIndex}`
            : b.startIndex <= a.startIndex && b.endIndex >= a.endIndex
              ? `region ${a.inputIndex} is fully contained in region ${b.inputIndex}`
              : `regions ${a.inputIndex} and ${b.inputIndex} partially overlap`
        const reason = `ACP: ${relation} after tool-pair expansion (shared node_count: ${intersectionCount}); select them again`
        for (const region of [a, b]) {
          const fact = facts[region.inputIndex]!
          fact.status = 'failed'
          fact.error = fact.error === undefined ? reason : fact.error + '\n' + reason
        }
      }
    }
    return { regions: resolved.filter(region => facts[region.inputIndex]!.status !== 'failed'), facts }
  }, { projectionMode: 'none' })
}

/** Re-resolve each original node list after earlier native replacements. */
async function revalidate(ctx: Context, agent: Agent, identity: ExecutionIdentity, region: ResolvedRegion, segment: ResolvedSegment, config: AcpConfig): Promise<void> {
  await captureQuery(ctx).captureSession(agent.id, (reader, observation) => {
    const surface = sampleSurface(agent, reader, observation)
    const start = surface.seqs.indexOf(segment.start)
    const end = surface.seqs.indexOf(segment.end)
    if (start < 0 || end < start || !isDeepStrictEqual(surface.seqs.slice(start, end + 1), segment.seqs)
      || !isDeepStrictEqual(surface.events.slice(start, end + 1), segment.events)
      || !isDeepStrictEqual(surface.messages.slice(start, end + 1), segment.messages)) {
      throw new RegionSelectionError(`ACP: target ${region.inputIndex} changed since preflight; select current text again`)
    }
    const protection = protectedNodes(surface, identity, config)
    if (segment.seqs.some(seq => protection.has(seq))) {
      const originalStart = surface.seqs.indexOf(segment.endpointSeqs[0])
      const originalEnd = surface.seqs.indexOf(segment.endpointSeqs[1])
      rejectProtected(surface, segment.seqs, protection, region.inputIndex, 'revalidation', agent,
        originalStart < 0 ? start : originalStart, originalEnd < 0 ? end : originalEnd)
    }
    assertCompleteToolPairs(surface.messages.slice(start, end + 1))
  }, { projectionMode: 'none' })
}

/** Reconcile native append evidence, including a replacement followed by a closing failure. */
function observeCommit(segment: ResolvedSegment, emitted: readonly SessionEvent[]) {
  const summary = emitted.find(event => event.type === 'compaction/summary'
    && isDeepStrictEqual(event.data.shadowedSeqs, segment.seqs))
  if (summary?.type !== 'compaction/summary') return undefined
  const replacement = emitted.find(event => event.type === 'user/message'
    && event.surfaceOp !== 'append'
    && event.sourceEventSeqs?.includes(summary.seq))
  return { compactionId: summary.data.compactionId, replacementSeq: replacement?.seq }
}

/** Expected region failures remain tool errors without losing successful commits. */
export function isBatchOutcomeError(code: string | undefined): boolean {
  return code === 'ACP_PARTIAL' || code === 'ACP_ALL_FAILED'
}

/** A failed call never reports complete success, even after every region committed. */
function renderedStatus(facts: BatchFacts, finalError?: Readonly<ToolExecutionFailure>): RenderedStatus {
  if (facts.status === 'batch_success') return finalError === undefined ? 'compressed' : 'partial'
  return facts.status === 'partial' ? 'partial' : 'failed'
}

/** Sole retry wording; shared with the archived-pair status record. */
export const RETRY_INSTRUCTION = 'Reselect only failed/not_attempted regions using current text; committed original endpoints may no longer match.'

/** Model-facing results preserve original ranges and bounded errors without duplicating summaries. */
export function renderBatchFacts(facts: BatchFacts, config: AcpConfig, finalError?: Readonly<ToolExecutionFailure>): string {
  if (isBatchOutcomeError(finalError?.error.info?.code)) finalError = undefined
  const retryable = facts.regions.filter(fact => fact.status === 'failed' || fact.status === 'not_attempted').map(fact => fact.inputIndex)
  const output = {
    status: renderedStatus(facts, finalError),
    // A tool-level failure never hides in the batch status; it stays visible on its own axis.
    call_error: finalError === undefined ? undefined
      : finalError.error.info?.code === 'ABORTED' || finalError.error.info?.name === 'AbortError' ? 'aborted' : 'error',
    final_error: finalError === undefined ? undefined : {
      name: finalError.error.info?.name,
      code: finalError.error.info?.code,
      message: finalError.error.message,
      content: finalError.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n'),
    },
    stop_reason: facts.stopReason,
    regions: facts.regions.map(fact => ({
      input_index: fact.inputIndex, status: fact.status, range: fact.range, expanded: fact.expanded || undefined,
      source_session_id: fact.source?.sessionId, source_start_seq: fact.source?.startSeq, source_end_seq: fact.source?.endSeq,
      nodes: fact.shadowedSeqs.length,
      retained_instruction_nodes: fact.retainedInstructionNodes,
      placeholder_segments: fact.placeholderSegments,
      skipped_segments: fact.skippedSegments,
      shadowed_tokens: fact.shadowedRouteTokens,
      replacement_tokens: fact.replacementRouteTokens,
      readback: fact.result === undefined ? undefined : {
        start_seq: fact.result.startSeq, summary_seq: fact.result.summarySeq, end_seq: fact.result.endSeq,
      },
      error: fact.error,
    })),
    retry: retryable.length === 0 ? undefined : { regions: retryable, instruction: RETRY_INSTRUCTION },
    execution_order: facts.executionOrder,
  }
  let rendered = JSON.stringify(output)
  while (Buffer.byteLength(rendered, 'utf8') > config.resultMaxBytes) {
    const diagnostic = output.regions.find(region => region.error !== undefined && region.error.length > 1)
    if (diagnostic?.error !== undefined) diagnostic.error = diagnostic.error.slice(0, Math.floor(diagnostic.error.length / 2))
    else if (output.stop_reason !== undefined && output.stop_reason.length > 1) output.stop_reason = output.stop_reason.slice(0, Math.floor(output.stop_reason.length / 2))
    else if (output.final_error !== undefined && output.final_error.content.length > 1) output.final_error.content = output.final_error.content.slice(0, Math.floor(output.final_error.content.length / 2))
    else if (output.final_error !== undefined && output.final_error.message.length > 1) output.final_error.message = output.final_error.message.slice(0, Math.floor(output.final_error.message.length / 2))
    else throw new Error('ACP: resultMaxBytes cannot contain the batch facts; increase the configured budget')
    rendered = JSON.stringify(output)
  }
  return rendered
}

/** Submit valid regions tail to head; only attributable selection/shrink failures continue. */
export async function submitRegions(
  ctx: Context, engine: ActiveCompactionEngine, exec: ToolRunContext,
  identity: ExecutionIdentity, input: CompressInput, config: AcpConfig, state: AcpState,
): Promise<string> {
  const agent = exec.agent
  if (agent === undefined || agent.id !== identity.sessionId || identity.callId !== exec.callId) throw new Error('ACP: execution identity does not match the calling Agent')
  exec.signal.throwIfAborted()
  const { regions, facts: regionFacts } = await preflightRegions(ctx, agent, identity, input, config)
  const facts: BatchFacts = {
    status: 'all_failed', executionOrder: [],
    regions: regionFacts,
  }
  state.facts.set(exec, facts)
  // Reserve enough output space for the bounded native identifiers before the first write.
  const reservedSeq = SessionSeq(Number.MAX_SAFE_INTEGER)
  const reservedId = CompactionId('00000000-0000-0000-0000-000000000000')
  const reserve: BatchFacts = { ...facts, status: 'batch_success', stopReason: 'x',
    executionOrder: regions.map(region => region.inputIndex),
    regions: facts.regions.map(fact => ({
      ...fact, status: 'committed_with_error', compactionId: reservedId,
      replacementSeq: reservedSeq, error: 'x',
      source: { sessionId: agent.id, startSeq: reservedSeq, endSeq: reservedSeq },
      replacementRouteTokens: Number.MAX_SAFE_INTEGER,
      replacementHeuristicTokens: Number.MAX_SAFE_INTEGER,
      placeholderSegments: fact.retainedInstructionNodes,
      skippedSegments: fact.retainedInstructionNodes,
      result: { compactionId: reservedId, startSeq: reservedSeq, summarySeq: reservedSeq,
        endSeq: reservedSeq, summary: [], shadowedRange: { start: reservedSeq, end: reservedSeq },
        shadowedSeqs: [], shadowedTokenCount: fact.shadowedHeuristicTokens },
    })),
  }
  renderBatchFacts(reserve, config)
  renderBatchFacts(reserve, config, {
    isError: true,
    error: { message: 'x', info: { name: 'ToolExecutionAbortedError', code: 'ABORTED' } },
    content: [{ type: 'text', text: 'x' }],
  })
  const ordered = [...regions].sort((a, b) => b.startIndex - a.startIndex)
  for (const region of ordered) {
    const fact = facts.regions[region.inputIndex]!
    for (const [index, segment] of region.segments.entries()) {
      const primary = index === 0
      const emitted: SessionEvent[] = []
      const dispose = ctx.on('session/event', (session, event) => {
        if (session === agent.session) emitted.push(event)
      })
      let result: RegionFact['result']
      let observed: ReturnType<typeof observeCommit>
      const reconcileCommit = () => {
        if (observed?.replacementSeq !== undefined) return observed.replacementSeq
        observed = observeCommit(segment, emitted)
        if (primary && observed !== undefined) fact.compactionId = observed.compactionId
        const replacementSeq = observed?.replacementSeq
        if (replacementSeq === undefined) return undefined
        if (primary) {
          // Replacement nodes carry newer seqs at earlier Surface positions, so Surface order is not Log order.
          fact.source = { sessionId: agent.id, startSeq: SessionSeq(Math.min(...region.seqs)), endSeq: SessionSeq(Math.max(...region.seqs)) }
          fact.replacementSeq = replacementSeq
          fact.shadowedRouteTokens = segment.shadowedRouteTokens
          fact.shadowedHeuristicTokens = segment.shadowedHeuristicTokens
        } else {
          fact.placeholderSegments++
          fact.shadowedRouteTokens += segment.shadowedRouteTokens
          fact.shadowedHeuristicTokens += segment.shadowedHeuristicTokens
        }
        return replacementSeq
      }
      try {
        exec.signal.throwIfAborted()
        await revalidate(ctx, agent, identity, region, segment, config)
        exec.signal.throwIfAborted()
        if (primary) facts.executionOrder.push(region.inputIndex)
        result = await engine.compactPrewritten(segment, agent, identity, exec.signal)
        if (primary) fact.result = result
        const replacementSeq = reconcileCommit()
        if (replacementSeq === undefined) throw new Error('ACP: native result has no observable replacement; commit is unconfirmed')
        fact.status = 'committed'
        const replacement = ctx.tokenMeter.measure(agent.session).nodes.find(node => node.seq === replacementSeq)
        if (replacement !== undefined) {
          fact.replacementRouteTokens = (fact.replacementRouteTokens ?? 0) + replacement.tokens
          fact.replacementHeuristicTokens = (fact.replacementHeuristicTokens ?? 0) + replacement.heuristicTokens
        }
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error)
        reconcileCommit()
        const closedShrinkFailure = observed === undefined
          && message.startsWith('summary is not smaller than the shadowed content (')
          && emitted.some(event => event.type === 'compaction/end' && event.data.error !== undefined)
        if (!primary && !exec.signal.aborted && closedShrinkFailure) {
          fact.skippedSegments++
          continue
        }
        fact.error = primary && closedShrinkFailure && region.segments.length > 1
          ? `${message}. Kept instructions split this region into ${region.segments.length} history segments; the summary replaces only the largest one, which has ${segment.shadowedRouteTokens} of the region's ${region.segments.reduce((sum, item) => sum + item.shadowedRouteTokens, 0)} tokens. Write a shorter summary or choose a range with a larger segment.`
          : message
        fact.status = fact.source === undefined ? 'failed' : 'committed_with_error'
        // A durable summary without observable replacement cannot confirm the commit outcome.
        if (observed?.replacementSeq === undefined && (result !== undefined || (observed !== undefined
          && segment.seqs.some(seq => !agent.session.surface.nodes.includes(seq))))) fact.status = 'unconfirmed'
        if (!exec.signal.aborted && fact.status !== 'unconfirmed'
          && (error instanceof RegionSelectionError || closedShrinkFailure)) break
        facts.stopReason = fact.error
        for (const remaining of facts.regions) {
          if (remaining.status === 'not_attempted') remaining.error = 'Execution stopped: ' + fact.error
        }
        facts.status = facts.regions.some(item => item.status === 'committed' || item.status === 'committed_with_error' || item.status === 'unconfirmed') ? 'partial' : 'all_failed'
        // Unknown host/native faults remain tool errors, not ordinary region diagnostics.
        if (!exec.signal.aborted) throw error
        return renderBatchFacts(facts, config)
      } finally {
        dispose()
      }
    }
  }
  facts.status = facts.regions.every(fact => fact.status === 'committed') ? 'batch_success'
    : facts.regions.some(fact => fact.status === 'committed' || fact.status === 'committed_with_error') ? 'partial' : 'all_failed'
  if (facts.status !== 'batch_success') throw new HarnessError(
    facts.status === 'partial' ? 'Some regions failed; committed regions are preserved.' : 'No regions were compressed.',
    facts.status === 'partial' ? 'ACP_PARTIAL' : 'ACP_ALL_FAILED',
  )
  return renderBatchFacts(facts, config)
}
