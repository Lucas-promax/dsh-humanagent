export const attachmentLimit = 24 * 1024 * 1024;

function textOf(blocks) {
  return blocks.filter((block) => block.type === 'text').map((block) => block.text).join('\n');
}

export function isDelegatedMessage(message) {
  return message?.role === 'user' && ['user', 'agent-message'].includes(message.source?.kind);
}

export function delegatedRequest(message, label) {
  const blocks = message?.content ?? [];
  const head = blocks[0];
  const tail = blocks.at(-1);
  const relayed = message?.source?.kind === 'agent-message' && head?.type === 'text' &&
    head.text === `Agent ${message.source.senderSessionId} sent a message: `;
  const parentHint = tail?.type === 'text' && tail.text.startsWith('Your parent agent id is ') &&
    tail.text.includes('Before you finish, send your result');
  const taskBlocks = blocks.slice(relayed ? 1 : 0, parentHint ? -1 : undefined);
  return {
    messageId: message?.id,
    label: label ?? '子代理任务',
    prompt: textOf(taskBlocks),
    files: taskBlocks.filter(({ type, attachment }) => (type === 'image' || type === 'file') && attachment)
      .map(({ type, attachment }) => ({ type, attachment })),
  };
}

export async function readDelegatedAttachment({ type, attachment }, attachments, signal) {
  if (type === 'image') {
    const { data } = await attachments.readImage(attachment, signal);
    return { data, mediaType: attachment.mediaType };
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of attachments.readFileStream(attachment, signal)) {
    bytes += chunk.length;
    if (bytes > attachment.bytes) throw new Error('附件字节超过记录大小。');
    chunks.push(chunk);
  }
  if (bytes !== attachment.bytes) throw new Error('附件字节不完整。');
  const data = Buffer.concat(chunks);
  return { data, mediaType: rasterType(data) };
}

export async function buildCompletionRequest({ options, session, label, attachments, attribution, manualOnly = false }) {
  const { messages, signal } = options;
  const latest = session?.deriveMessages().findLast(isDelegatedMessage);
  const manual = delegatedRequest(latest ?? messages.findLast(({ role }) => role === 'user'), label);
  if (manualOnly) return { manual };

  const encoded = new Map();
  let size = 0;

  async function encode({ type, attachment }) {
    const key = `${type}:${attachment.attachmentId}`;
    if (encoded.has(key)) return encoded.get(key);
    size += attachment.bytes;
    if (size > attachmentLimit) throw new Error('子代理请求的附件总大小超过 24 MiB。');

    const { data, mediaType } = await readDelegatedAttachment({ type, attachment }, attachments, signal);
    const result = { mediaType, data: data.toString('base64') };
    encoded.set(key, result);
    return result;
  }

  for (const block of manual.files) await encode(block);

  async function imagePart(block) {
    const image = await encode(block);
    return { type: 'image_url', image_url: { url: `data:${image.mediaType};base64,${image.data}` } };
  }

  const wireMessages = [];
  let toolImages = [];
  function flushToolImages() {
    if (toolImages.length) wireMessages.push({ role: 'user', content: toolImages });
    toolImages = [];
  }

  if (options.system) wireMessages.push({ role: 'system', content: options.system });
  for (const { role, content, toolCallId } of messages) {
    if (role !== 'tool') flushToolImages();
    const plain = textOf(content);
    if (role === 'assistant') {
      const calls = content.filter((block) => block.type === 'tool-call').map((block) => ({
        id: block.id,
        type: 'function',
        function: { name: block.name, arguments: block.arguments },
      }));
      wireMessages.push({ role, content: plain || null, ...(calls.length ? { tool_calls: calls } : {}) });
    } else if (role === 'tool') {
      const images = content.filter((block) => block.type === 'image' && !block.offloaded);
      wireMessages.push({ role, content: plain || (images.length ? 'Image output follows.' : ''), tool_call_id: toolCallId });
      if (images.length) {
        toolImages.push({ type: 'text', text: `Image output from tool call ${toolCallId}.` });
        for (const image of images) toolImages.push(await imagePart(image));
      }
    } else if (role === 'user' && content.some((block) => block.type === 'image' && !block.offloaded)) {
      const parts = [];
      for (const block of content) {
        if (block.type === 'text') parts.push({ type: 'text', text: block.text });
        if (block.type === 'image' && !block.offloaded) parts.push(await imagePart(block));
      }
      wireMessages.push({ role, content: parts });
    } else if (plain) {
      wireMessages.push({ role: role === 'developer' ? 'system' : role, content: plain });
    }
  }
  flushToolImages();

  return {
    manual,
    input: {
      messages: wireMessages,
      ...(options.tools?.length ? {
        tools: options.tools.map(({ name, description, parameters }) => ({
          type: 'function', function: { name, description, parameters },
        })),
      } : {}),
      ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
      ...(options.maxTokens === undefined ? {} : { max_tokens: options.maxTokens }),
      ...(options.stop === undefined ? {} : { stop: options.stop }),
    },
    attribution,
  };
}

export function rasterType(data) {
  if (data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png';
  if (data.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg';
  if (['GIF87a', 'GIF89a'].includes(data.subarray(0, 6).toString('ascii'))) return 'image/gif';
  if (data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return 'application/octet-stream';
}
