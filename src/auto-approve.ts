import type { Plugin } from '@opencode/plugin'

// Server-side auto-approve for one session tree. The flag lives in the root
// session's metadata (`osbAutoApprove: true`), so it applies with no manager
// or editor open, and to every subagent the session starts. Only requests
// OpenCode would ask about are allowed; deny rules still deny.

type Context = Plugin.Context
type SessionInfo = Awaited<ReturnType<Context['session']['get']>>

export const AUTO_APPROVE_KEY = 'osbAutoApprove'
/** Subagents of subagents; a deeper chain is cut off, not followed. */
const MAX_DEPTH = 16

/** The session's root (itself when it has no parent), with the chain walked. */
export async function rootSession(
  get: (id: string) => Promise<SessionInfo>,
  id: string,
): Promise<{ root: SessionInfo; chain: string[] }> {
  let session = await get(id)
  const chain = [session.id]
  for (let depth = 0; session.parentID && depth < MAX_DEPTH; depth++) {
    session = await get(session.parentID)
    chain.push(session.id)
  }
  return { root: session, chain }
}

export function autoApproveOn(session: Pick<SessionInfo, 'metadata'>): boolean {
  return (session.metadata as Record<string, unknown> | undefined)?.[AUTO_APPROVE_KEY] === true
}

/** Registers the permission hook for one OpenCode location. */
export async function registerAutoApprove(ctx: Context): Promise<{ dispose(): Promise<void> }> {
  return ctx.permission.hook('evaluate', async (input) => {
    if (input.effect !== 'ask') return
    try {
      const { root } = await rootSession((sessionID) => ctx.session.get({ sessionID }), input.sessionID)
      if (autoApproveOn(root)) input.effect = 'allow'
    } catch {
      // Unknown session: OpenCode asks as usual.
    }
  })
}
