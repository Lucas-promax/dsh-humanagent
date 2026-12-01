import { realpathSync } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Registry } from './registry.mjs';
import { Tasks } from './tasks.mjs';
import { completeModel } from './model.mjs';
import { mountWorkbench } from './workbench.mjs';
import { attachmentLimit, buildCompletionRequest } from './dsh-content.mjs';
import { restoreNativeHistory } from './history.mjs';
import { WorkbenchSettings } from './settings.mjs';
import { WorkbenchTerminals } from './terminals.mjs';

export const name = 'humanagent';
export const inject = [
  'llm', 'tools', 'subagents', 'sessions', 'sessionProjections', 'sessionQuery', 'sessionPersistence',
  'workspaceRegistry', 'attachments', 'systemPrompt', 'webServer', 'connection', 'subprocess',
];

const provider = 'registered-agents';
const text = (value) => ({ type: 'text', text: value });

export async function apply(ctx) {
  // Load these from the running dsh installation so the adapter uses the host's classes.
  const host = createRequire(realpathSync(process.argv[1]));
  const load = (id) => import(pathToFileURL(host.resolve(`@deepseek-ai/dsh-${id}`)).href);
  const [
    { LlmAdapter, LlmError, resolveRetryPolicy, attributionHeaders },
    { defineTool },
    { dshHomePath },
  ] = await Promise.all([load('llm'), load('tools'), load('home-paths')]);

  const registry = new Registry(dshHomePath('humanagent', 'agents.json'));
  const settings = new WorkbenchSettings(dshHomePath('humanagent', 'settings.json'));
  await Promise.all([registry.load(), settings.load()]);
  const path = dshHomePath('humanagent', 'history.sqlite');
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await (await open(path, 'a', 0o600)).close();
  const tasks = new Tasks(path, ctx.attachments);
  const terminals = new WorkbenchTerminals(ctx.subprocess, ctx.logger);
  const lifetime = new AbortController();
  ctx.effect(() => async () => {
    lifetime.abort();
    tasks.close();
    await terminals.closeAll();
  });
  const restoreHistory = restoreNativeHistory(ctx, tasks, registry, provider, lifetime.signal);

  class RegisteredAgentAdapter extends LlmAdapter {
    providerRetryPolicy() {
      return resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, provider);
    }

    providerInfo(route) {
      return { id: route, name: 'Registered aliases' };
    }

    async listModels(route) {
      return registry.aliases().map((alias) => ({ provider: route, id: alias, name: alias, inputModalities: ['text', 'image'] }));
    }

    async resolveModel(route, alias) {
      registry.get(alias);
      return { provider: route, id: alias, name: alias, inputModalities: ['text', 'image'] };
    }

    async *stream(options) {
      const { sessionId, model } = options;
      const signal = options.signal ? AbortSignal.any([options.signal, lifetime.signal]) : lifetime.signal;
      const session = sessionId && ctx.sessions.get(sessionId);
      if (options.purpose === 'session-title') {
        yield* completionChunks({ blocks: [text(model)], finish: 'stop' });
        return;
      }

      try {
        const target = registry.get(model);
        const parentId = session?.header.origin === 'subagent' ? session.header.parentSession : undefined;
        const parent = parentId && ctx.sessions.get(parentId);
        if (!allowsModel(ctx, parent, provider, model)) {
          throw new Error('当前会话未授权将此别名用作子智能体模型。');
        }
        const identity = ctx.sessionProjections.stateOf(session, 'subagent')?.identity;
        const label = identity && session.isOwnSeq(identity.seq) ? identity.label : undefined;
        const { manual, input, attribution } = await buildCompletionRequest({
          options: { ...options, signal },
          session,
          label,
          attachments: ctx.attachments,
          attribution: attributionHeaders(),
          manualOnly: target.kind === 'human',
        });
        let result;
        if (target.kind === 'human') {
          const reply = options.purpose
            ? (manual.prompt || model).slice(0, 4000)
            : await tasks.request(model, { ...manual, conversationId: session.id }, signal);
          signal.throwIfAborted();
          result = { blocks: [text(reply)], finish: 'stop' };
        } else {
          result = await completeModel(target, input, attribution, signal, sessionId);
        }
        yield* completionChunks(result);
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        throw new LlmError(error.message, 'REGISTERED_AGENT_FAILED');
      }
    }
  }

  const adapter = ctx.llm.registerAdapter([provider], new RegisteredAgentAdapter());
  mountWorkbench(ctx, {
    registry, settings, tasks, terminals, restoreHistory,
    catalogChanged: () => adapter.replace([provider]),
  });

  ctx.systemPrompt.section({
    name: 'humanagent:delegation',
    order: ctx.systemPrompt.getSectionOrder('TOOL_SUBAGENT'),
    text({ scope }) {
      if (!ctx.tools.get('subagent', scope)) return '';
      const guidance = [
        'Inspect subagent configuration or implementation only if the user explicitly asks for that inspection. A request to delegate does not authorize searching local files, running commands to inspect configuration, or probing service endpoints, even if delegation fails.',
      ];
      if (ctx.tools.get('list_subagent_models', scope)) {
        guidance.push('When the user names a subagent or model, first use list_subagent_models to find the authorized route. Delegate with the exact provider and model it returns. If no matching route is listed, tell the user it is unavailable in this session.');
        if (ctx.tools.get('subagent_with_attachments', scope)) {
          guidance.push('Use subagent for regular delegation. To forward uploaded images and files from the latest user message, use subagent_with_attachments with the same authorized provider and model.');
        }
      } else {
        guidance.push('If the user asks to delegate to a named subagent or model, tell the user that this session does not support selecting a named route.');
      }
      return guidance.join('\n');
    },
  });

  ctx.tools.register(defineTool({
    name: 'subagent_with_attachments',
    description: 'Start a native dsh subagent and forward uploaded images and files from the latest user message. Use an exact provider and model allowed by the built-in subagent settings. For text-only delegation, use subagent.',
    parameters: {
      provider: { type: 'string', required: true, description: 'The provider ID from list_subagent_models.' },
      model: { type: 'string', required: true, description: 'The model ID allowed for that provider.' },
      description: { type: 'string', required: true, description: 'A short task title.' },
      prompt: { type: 'string', required: true, description: 'The task and the relevant context to delegate.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { subagentId: { type: 'string', required: true } },
      },
      render: (_args, { subagentId }) => [text(`Started subagent ${subagentId}.`)],
    },
    isConcurrencySafe: () => true,
    async execute(args, { agent, signal }) {
      if (!agent || !ctx.tools.get('subagent', agent) || !ctx.tools.get('list_subagent_models', agent) ||
          !allowsModel(ctx, agent.session, args.provider, args.model)) {
        throw new Error('This child model is not authorized for this session. Use list_subagent_models to discover allowed routes. Subagent model selections apply to new sessions.');
      }
      if (!args.prompt.trim() || !args.description.trim() || args.description.length > 160 || args.prompt.length > 100_000) {
        throw new Error('Provide a nonempty task title (up to 160 characters) and task (up to 100,000 characters).');
      }

      const latest = agent.session.deriveMessages().findLast((message) => message.role === 'user' && message.source.kind === 'user');
      const uploaded = latest?.content.filter((block) => block.type === 'image' || block.type === 'file') ?? [];
      if (!uploaded.length) throw new Error('The latest user message has no uploaded attachments.');
      if (uploaded.length > 40 || uploaded.reduce((total, { attachment }) => total + attachment.bytes, 0) > attachmentLimit) {
        throw new Error('Delegation supports up to 40 attachments and 24 MiB in total.');
      }
      const prompt = [text(args.prompt), ...uploaded.map(({ type, attachment }) => ({ type, attachment }))];
      const agentOptions = { provider: args.provider, model: args.model };
      await ctx.llm.resolveCallConfig(agentOptions, signal);
      signal.throwIfAborted();

      const activation = await ctx.subagents.startActivation({
        provider: 'spawn',
        label: args.description,
        delivery: 'parent',
        signal,
        request: { prompt, parent: agent, agentOptions, maxDepth: ctx.subagents.resolveMaxDepth() },
      });
      return { subagentId: activation.childId };
    },
  }));
}

function allowsModel(ctx, session, provider, model) {
  // Read the same durable session projection used by dsh's built-in subagent tool.
  const allowed = session && ctx.sessionProjections.stateOf(session, 'subagentModelSelectionPolicy');
  return allowed?.some((route) => route.provider === provider && route.model === model) === true;
}

function* completionChunks({ blocks, finish, usage }) {
  for (const [index, block] of blocks.entries()) {
    yield { type: 'block-start', index, blockType: block.type };
    if (block.type === 'text') yield { type: 'text-delta', index, text: block.text };
    if (block.type === 'tool-call') {
      yield { type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments };
    }
    yield { type: 'block-end', index, block };
  }
  if (usage) yield { type: 'usage', usage };
  yield { type: 'finish', reason: { kind: finish } };
}
