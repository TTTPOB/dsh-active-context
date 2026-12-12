import type { Context } from '@deepseek-ai/cordis'
import { createToolResultMessage, HarnessError } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { renderSurfaceMap } from './boundaries.ts'
import { captureQuery, protectedNodes, sampleSurface } from './protection.ts'
import type { AcpConfig } from './types.ts'

/** Register the optional read-only Surface map for the calling Session. */
export function installBoundaryTool(ctx: Context, config: AcpConfig): void {
  ctx.tools.register(defineTool({
    name: 'context_boundaries',
    description: 'Refresh selectable historical ranges and protected boundaries when the pressure map is stale, for example after a partially successful context_compress call. Optional; may be called alongside other tools.',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute(_args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new HarnessError('ACP: an active Session is required for a boundary map.', 'ACP_BOUNDARIES_NO_STEP')
      return captureQuery(ctx).captureSession(agent.id, (reader, observation) => {
        exec.signal.throwIfAborted()
        const surface = sampleSurface(agent, reader, observation)
        const boundary = surface.log.findLast(event => event.type === 'step/start' || event.type === 'step/end')
        if (boundary?.type !== 'step/start') throw new HarnessError('ACP: a boundary map requires an executing Step.', 'ACP_BOUNDARIES_NO_STEP')
        const protection = protectedNodes(surface, boundary.data, config)
        const intro = 'Surface at capture time. Current Step content is hidden.'
        const fits = (text: string) => {
          const message = createToolResultMessage({ callId: exec.callId, isError: false, content: [{ type: 'text', text }] })
          return ctx.tokenMeter.estimateMessage(message) <= config.reminderMaxTokens
            && Buffer.byteLength(JSON.stringify(message), 'utf8') <= config.reminderMaxBytes
        }
        const map = renderSurfaceMap(intro, surface, protection, agent.session, ctx.tokenMeter.measure(agent.session), fits, true)
        if (map === undefined) throw new HarnessError('ACP: the boundary map exceeds the configured reminder budget.', 'ACP_BOUNDARIES_BUDGET')
        return map
      }, { projectionMode: 'none' })
    },
  }))
}
