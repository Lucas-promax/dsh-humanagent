import { delegatedRequest, isDelegatedMessage } from './dsh-content.mjs';

export function restoreNativeHistory(ctx, tasks, registry, provider, signal) {
  let started;
  return () => started ??= restore().catch((error) => {
    started = undefined;
    throw error;
  });

  async function restore() {
    if (tasks.historyRestored) return;
    const humans = new Set(registry.entriesForOperator().filter(({ kind }) => kind === 'human').map(({ alias }) => alias));
    const sessions = await ctx.sessionQuery.listSessions(signal);
    signal.throwIfAborted();
    let incomplete = false;
    for (const { header } of sessions) {
      if (header.origin !== 'subagent') continue;
      try {
        using observation = await ctx.sessionQuery.observeSession(header.id, { projectionMode: 'none', signal });
        signal.throwIfAborted();
        const own = observation.events.slice(observation.inheritedEventCount);
        const descriptor = own.find(({ type }) => type === 'subagent/descriptor')?.data;
        if (descriptor?.agentProvider === provider && humans.has(descriptor.agentModel)) {
          tasks.restore(readHumanTurns(header.id, descriptor, own));
        }
      } catch {
        signal.throwIfAborted();
        incomplete = true;
        ctx.logger.warn('无法恢复一个子代理会话的工作台历史。');
      }
    }
    signal.throwIfAborted();
    if (!incomplete) tasks.finishRestore();
  }
}

export function readHumanTurns(conversationId, { agentModel: alias, label }, events) {
  const history = [];
  let current;
  function settle(reply) {
    if (!current) return;
    history.push({ ...current, status: reply === undefined ? 'cancelled' : 'submitted', reply });
    current = undefined;
  }
  for (const { type, time, data } of events) {
    if (type === 'user/message' && isDelegatedMessage(data) && data.id) {
      current = {
        ...delegatedRequest(data, label),
        conversationId, alias, createdAt: new Date(time).toISOString(),
      };
    } else if (current && type === 'assistant/message') {
      const reply = data.message.content.filter(({ type }) => type === 'text').map(({ text }) => text).join('\n');
      if (reply) settle(reply);
    } else if (type === 'turn/start' || type === 'turn/end') {
      settle();
    }
  }
  settle();
  return history;
}
