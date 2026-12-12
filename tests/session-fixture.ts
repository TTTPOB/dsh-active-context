import { Context } from '@deepseek-ai/cordis'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { buildSessionHeader, checkSessionLog, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { Session } from '@deepseek-ai/dsh-session-store'
import { onTestFinished } from 'vitest'

/** Reconstruct an independent in-memory log without entering the live store. */
export function detachedSession(id: SessionId, events?: readonly SessionEvent[]): Session {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  const service = new MemorySessionDataService(ctx)
  const log = checkSessionLog(id, buildSessionHeader(id), events, undefined, 'snapshot')
  return Session.fromData(new ArraySessionData(log, service), { mode: events === undefined ? 'create' : 'restore' })
}
