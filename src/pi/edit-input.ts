import type { SessionEntry, SessionMessageEntry } from '@earendil-works/pi-coding-agent';
import type { ToWorker } from './wire';
import { quotedBody, readQuote } from './message-quote';

type Input = Pick<Extract<ToWorker, { type: 'send' }>, 'text' | 'images' | 'materialIndex' | 'replyTo'>;

/** Both the host and the copy thread validate the id against the persisted active branch. */
export function editBoundary(branch: SessionEntry[], entryId: string): SessionMessageEntry {
  const entry = branch.findLast((row) => row.type === 'message' && row.message.role === 'user');
  if (!entry || entry.type !== 'message' || entry.id !== entryId || entry.message.role !== 'user')
    throw Error('只能编辑当前会话最后一条已保存的用户消息');
  if ('forestTaskOrigin' in entry.message || 'forestTaskReference' in entry.message)
    throw Error('任务或定时指令不支持编辑');
  // A steering input may have interrupted a tool turn. Only copy a complete tool context.
  const pending = new Set<string>();
  for (const row of branch.slice(0, branch.indexOf(entry))) {
    if (row.type !== 'message') continue;
    if (row.message.role === 'assistant') {
      for (const part of row.message.content) if (part.type === 'toolCall') pending.add(part.id);
    } else if (row.message.role === 'toolResult') pending.delete(row.message.toolCallId);
  }
  if (pending.size) throw Error('该消息之前有未完成的工具调用，无法安全创建编辑分支');
  return entry;
}

/** Reconstruct exactly the submitted attachment snapshots using Friend's stored offsets. */
export function editedInput(entry: SessionMessageEntry, text: string): Input {
  const message = entry.message;
  if (message.role !== 'user') throw Error('编辑来源无效');
  const unsupported = () => Error('原消息的附件快照格式不支持编辑，请使用原会话内容');
  const content =
    typeof message.content === 'string'
      ? [{ type: 'text' as const, text: message.content }]
      : message.content;
  if (!Array.isArray(content)) throw unsupported();
  const textBlock = content[0];
  if (
    textBlock?.type !== 'text' ||
    typeof textBlock.text !== 'string' ||
    content.slice(1).some((part) => part?.type !== 'image')
  )
    throw unsupported();
  const original = textBlock.text;
  const images = content.flatMap((part) =>
    part.type === 'image' ? [{ data: part.data, mimeType: part.mimeType }] : [],
  );
  const index = (message as typeof message & { forestMaterials?: Input['materialIndex'] }).forestMaterials;
  const replyTo = readQuote(message, original.slice(0, index?.length), true).replyTo;
  if ((message as { forestReplyTo?: unknown }).forestReplyTo !== undefined && !replyTo) throw unsupported();
  if (replyTo && !text) throw Error('请填写新的回复。');
  text = quotedBody(text, replyTo);
  if (!Object.hasOwn(message, 'forestMaterials')) {
    if (images.length) throw unsupported();
    if (!text) throw Error('请输入消息');
    return { text, ...(replyTo && { replyTo }) };
  }
  if (
    !index ||
    !Number.isSafeInteger(index.length) ||
    index.length < 0 ||
    index.length > original.length ||
    !Array.isArray(index.files) ||
    !index.files.length ||
    index.files.length > 20 ||
    images.some(
      (image) =>
        !/^image\/(jpeg|png|webp|gif)$/.test(image.mimeType) ||
        typeof image.data !== 'string' ||
        !image.data.length ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data),
    )
  )
    throw unsupported();
  // Validate each stored attachment delimiter and range before moving it to the edited input.
  let oldOffset = index.length;
  let imageCount = 0;
  let body = text;
  const files: NonNullable<Input['materialIndex']>['files'] = [];
  for (const file of index.files) {
    if (
      !file ||
      typeof file.name !== 'string' ||
      !file.name ||
      !Number.isSafeInteger(file.start) ||
      !Number.isSafeInteger(file.size) ||
      file.size < 0
    )
      throw unsupported();
    const separator = oldOffset ? '\n\n' : '';
    if (body) body += '\n\n';
    const marker =
      file.image === undefined
        ? '[附件资料 ' + JSON.stringify(file.name) + ']\n'
        : '[图片附件 ' + file.name + ']';
    if (!original.startsWith(separator + marker, oldOffset)) throw unsupported();
    oldOffset += separator.length + marker.length;
    body += marker;
    if (file.image !== undefined) {
      if (file.image !== imageCount || file.start !== 0 || file.size !== 0 || !images[imageCount++])
        throw unsupported();
      files.push({ name: file.name, start: 0, size: 0, image: file.image });
      continue;
    }
    const end = oldOffset + file.size;
    if (file.start !== oldOffset || !original.startsWith('\n[附件结束]', end)) throw unsupported();
    files.push({ name: file.name, start: body.length, size: file.size });
    body += original.slice(oldOffset, end) + '\n[附件结束]';
    oldOffset = end + '\n[附件结束]'.length;
  }
  if (oldOffset !== original.length || imageCount !== images.length) throw unsupported();
  return { text: body, images, materialIndex: { length: text.length, files }, ...(replyTo && { replyTo }) };
}

/** Rebuild an edited input with every image snapshot removed, keeping authored text, quote and text files. */
export function withoutImages(input: Input): Input {
  if (!input.images?.length) return input;
  const index = input.materialIndex;
  if (!index) throw Error('原消息的图片附件快照格式不支持移除');
  let body = input.text.slice(0, index.length);
  const files: NonNullable<Input['materialIndex']>['files'] = [];
  for (const file of index.files) {
    if (file.image !== undefined) continue;
    if (body) body += '\n\n';
    body += '[附件资料 ' + JSON.stringify(file.name) + ']\n';
    const start = body.length;
    files.push({ name: file.name, start, size: file.size });
    body += input.text.slice(file.start, file.start + file.size) + '\n[附件结束]';
  }
  return {
    text: body,
    ...(files.length && { materialIndex: { length: index.length, files } }),
    ...(input.replyTo && { replyTo: input.replyTo }),
  };
}
