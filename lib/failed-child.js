/**
 * A child whose turn errored can still hold step input (a background-job
 * notice). The harness keeps such a child resident until that input drains,
 * which nothing does, so the parent's `subagent`/`delegate` call never returns.
 * Dropping it lets the failure reach the parent.
 *
 * Queued next-turn prompts stay: they start their own turn.
 */
export function installFailedChildRelease(ctx, { logger } = {}) {
  if (typeof ctx?.on !== 'function') return
  ctx.on('session/event', (session, event) => {
    if (session?.header?.origin !== 'subagent') return
    if (event?.type !== 'turn/end' || event.data?.reason?.kind !== 'error') return
    // Deferred: the inbox appends to the Session that is still dispatching.
    queueMicrotask(() => {
      try {
        const inbox = ctx.get?.('agents')?.get?.(session.id)?.inbox
        for (const message of [...(inbox?.nextStep ?? [])]) inbox.remove(message.id)
      } catch (error) {
        logger?.warn?.(`cross-provider-subagents: could not release failed child ${session.id}: ${error?.message ?? error}`)
      }
    })
  })
}
