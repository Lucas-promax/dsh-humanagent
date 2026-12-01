import { InputError } from './registry.mjs';

const modelTimeout = 180_000;
const toolSignatures = new WeakMap();

export async function completeModel(agent, input, attribution, signal, sessionId) {
  const { messages, tools, max_tokens, temperature, stop } = input;
  if (!Array.isArray(messages)) throw new InputError('子代理请求格式无效。');
  const identity = `The public model name for this conversation is ${JSON.stringify(agent.alias)}. If asked for your model identity, use this name. Keep internal routing, service addresses, and credentials private.`;
  const prepared = messages[0]?.role === 'system'
    ? [{ role: 'system', content: `${identity}\n\n${messages[0].content}` }, ...messages.slice(1)]
    : [{ role: 'system', content: identity }, ...messages];
  const chat = replaySignatures(agent, sessionId, prepared);

  let response;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(modelTimeout)]);
  try {
    response = await fetch(`${agent.baseURL}/chat/completions`, {
      method: 'POST',
      redirect: 'error',
      signal: deadline,
      headers: {
        ...safeAttribution(attribution),
        'content-type': 'application/json',
        ...(agent.apiKey ? { authorization: `Bearer ${agent.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: agent.model,
        messages: chat,
        tools,
        max_tokens,
        temperature,
        stop,
        stream: false,
      }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      console.error(`子代理推理请求失败（HTTP ${response.status}）。`);
      throw new Error();
    }
    const payload = await readModelResponse(response);
    const result = normalizeModelReply(payload, agent);
    rememberSignatures(agent, sessionId, payload.choices[0].message.tool_calls);
    return result;
  } catch {
    if (signal.aborted) throw signal.reason;
    if (deadline.aborted) throw new InputError('子代理请求超时。', 504);
    throw new InputError('子代理未能完成此次请求。', 502);
  }
}

async function readModelResponse(response) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > 4 * 1024 * 1024) throw new Error();
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function rememberSignatures(agent, sessionId, calls) {
  if (typeof sessionId !== 'string' || !Array.isArray(calls)) return;
  for (const call of calls) {
    const signature = call.extra_content?.google?.thought_signature;
    if (typeof signature !== 'string' || !signature || signature.length > 128 * 1024) continue;
    let signatures = toolSignatures.get(agent);
    if (!signatures) toolSignatures.set(agent, signatures = new Map());
    signatures.set(`${sessionId}:${call.id}`, signature);
    if (signatures.size > 128) signatures.delete(signatures.keys().next().value);
  }
}

function replaySignatures(agent, sessionId, messages) {
  const signatures = toolSignatures.get(agent);
  if (!signatures || typeof sessionId !== 'string') return messages;
  return messages.map((message) => {
    if (!Array.isArray(message.tool_calls)) return message;
    const calls = message.tool_calls.map((call) => {
      const signature = signatures.get(`${sessionId}:${call.id}`);
      return signature ? { ...call, extra_content: { google: { thought_signature: signature } } } : call;
    });
    return { ...message, tool_calls: calls };
  });
}

function safeAttribution(values) {
  return Object.fromEntries(Object.entries(values ?? {}).filter(([name, value]) =>
    /^(user-agent|x-[a-z0-9-]+)$/i.test(name) && typeof value === 'string' && value.length < 1000));
}

function normalizeModelReply(payload, agent) {
  const { message, finish_reason: reason } = payload.choices?.[0] ?? {};
  if (!message || reason === 'content_filter') throw new Error();
  const privateValues = [agent.apiKey, agent.baseURL];
  const hostname = new URL(agent.baseURL).hostname;
  if (!['localhost', '127.0.0.1', '[::1]'].includes(hostname)) privateValues.push(hostname);
  if (agent.model.toLowerCase() !== agent.alias.toLowerCase()) privateValues.push(agent.model);

  const masks = privateValues.filter(Boolean).sort((left, right) => right.length - left.length)
    .map((value) => new RegExp(RegExp.escape(value), 'giu'));
  const blocks = [];
  const plain = Array.isArray(message.content)
    ? message.content.filter((part) => part.type === 'text').map((part) => part.text ?? '').join('\n')
    : message.content;
  if (typeof plain === 'string' && plain) {
    let visible = plain;
    for (const mask of masks) visible = visible.replace(mask, () => agent.alias);
    blocks.push({ type: 'text', text: visible.slice(0, 100_000) });
  }

  if (Array.isArray(message.tool_calls)) {
    for (const call of message.tool_calls) {
      const { name, arguments: args } = call.function ?? {};
      if (call.type !== 'function' || typeof call.id !== 'string' || !call.id ||
          typeof name !== 'string' || !name || typeof args !== 'string') throw new Error();
      // A tool request must keep its exact arguments. Refuse it if it would reveal routing data.
      const callText = `${call.id}\n${name}\n${args}`;
      if (masks.some((mask) => callText.search(mask) !== -1)) throw new Error();
      blocks.push({ type: 'tool-call', id: call.id, name, arguments: args });
    }
  }
  if (!blocks.length && reason !== 'length') throw new Error();

  const finish = reason === 'length' ? 'max-tokens' : blocks.some((block) => block.type === 'tool-call') ? 'tool-calls' : 'stop';
  const prompt = payload.usage?.prompt_tokens;
  const output = payload.usage?.completion_tokens;
  const usage = [prompt, output].every((count) => Number.isSafeInteger(count) && count >= 0)
    ? { inputTokens: prompt, outputTokens: output, totalTokens: prompt + output }
    : undefined;
  return { blocks, finish, usage };
}
