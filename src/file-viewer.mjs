import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename, isAbsolute, posix, relative, sep, win32 } from 'node:path';
import { rasterType } from './dsh-content.mjs';
import { InputError } from './registry.mjs';

const imageLimit = 24 * 1024 * 1024;
const textLimit = 1024 * 1024;
const controlBytes = /[\u0000-\u0008\u000e-\u001f]/u;

export function resolveWorkspaceFilePath(path, cwd, platform = process.platform) {
  if (typeof path !== 'string' || !path.trim() || path.length > 4096 || /[\u0000\r\n]/u.test(path)) {
    throw new InputError('请输入有效的文件路径。');
  }
  const paths = platform === 'win32' ? win32 : posix;
  const input = platform === 'win32' ? windowsFilePath(path.trim()) : path.trim();
  const absolute = paths.isAbsolute(input);
  if (!absolute && !cwd) throw new InputError('请选择一个会话，或输入 dsh 工作区内文件的绝对路径。');
  return absolute ? paths.normalize(input) : paths.resolve(cwd, input);
}

function windowsFilePath(path) {
  const unquoted = path.startsWith('"') && path.endsWith('"') ? path.slice(1, -1) : path;
  let input = unquoted.replaceAll('/', '\\');
  if (/^\\\\\?\\UNC\\/i.test(input)) input = '\\\\' + input.slice(8);
  else if (/^\\\\\?\\[a-z]:\\/i.test(input)) input = input.slice(4);

  const drivePath = /^[a-z]:\\/i.test(input);
  const sharePath = /^\\\\[^?.\\][^\\]*\\[^\\]+(?:\\|$)/u.test(input);
  if ((input.startsWith('\\') || /^[a-z]:/i.test(input)) && !drivePath && !sharePath) {
    throw new InputError('请输入完整的 Windows 盘符或共享路径，也可以使用相对于工作目录的路径。');
  }
  const components = input.slice(drivePath ? 3 : 0).split('\\');
  if (!input.trim() || components.some((part) => /[:"<>|?*\u0001-\u001f]/u.test(part) ||
      /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]) *(?:\.|$)/iu.test(part))) {
    throw new InputError('请输入 Windows 上的普通文件路径。');
  }
  return input;
}

export async function previewWorkspaceFile(path, { cwd, roots }) {
  const candidate = resolveWorkspaceFilePath(path, cwd);
  const allowed = [...new Set([...roots, cwd].filter(Boolean))];
  if (!allowed.some((root) => within(root, candidate))) throw outsideWorkspace();

  try {
    const canonical = await realpath(candidate);
    if (!allowed.some((root) => within(root, canonical))) throw outsideWorkspace();
    const original = await lstat(canonical, { bigint: true });
    if (!original.isFile()) throw new InputError('请输入普通文件的路径。', 415);

    const flags = process.platform === 'win32' ? constants.O_RDONLY
      : constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
    await using file = await open(canonical, flags);
    const info = await file.stat({ bigint: true });
    if (!info.isFile() || info.dev !== original.dev || info.ino !== original.ino) {
      throw new InputError('文件在读取期间发生变化，请重试。', 409);
    }
    const openedPath = process.platform === 'linux' ? await realpath(`/proc/self/fd/${file.fd}`) : await realpath(canonical);
    if (openedPath !== canonical || !allowed.some((root) => within(root, openedPath))) throw outsideWorkspace();
    const name = basename(candidate);
    const size = Number(info.size);
    const header = await readPrefix(file, 16);
    const mediaType = rasterType(header);
    if (mediaType.startsWith('image/')) {
      if (size > imageLimit) throw new InputError('图片超过 24 MiB，无法预览。', 413);
      const data = await readPrefix(file, size);
      if (rasterType(data) !== mediaType) throw new InputError('文件在读取期间发生变化，请重试。', 409);
      return { name, size, mediaType, data };
    }

    const raw = await readPrefix(file, Math.min(size, textLimit + 1));
    const truncated = raw.length > textLimit;
    const encoding = raw[0] === 0xff && raw[1] === 0xfe ? 'utf-16le'
      : raw[0] === 0xfe && raw[1] === 0xff ? 'utf-16be' : 'utf-8';
    let decoded;
    try {
      decoded = new TextDecoder(encoding, { fatal: true }).decode(raw.subarray(0, textLimit), { stream: truncated });
    } catch {
      throw binaryFile();
    }
    if (controlBytes.test(decoded)) throw binaryFile();
    return { name, size, mediaType: 'text/plain; charset=utf-8', data: Buffer.from(decoded), truncated };
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw new InputError('文件不存在，请检查路径。', 404);
    if (['EACCES', 'EPERM', 'ELOOP'].includes(error.code)) throw new InputError('无法读取这个文件。', 403);
    throw error;
  }
}

function within(root, target) {
  const child = relative(root, target);
  return child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

function outsideWorkspace() {
  return new InputError('请打开 dsh 工作区内的文件。', 403);
}

function binaryFile() {
  return new InputError('此文件是二进制格式，或使用了预览器不支持的文本编码。', 415);
}

async function readPrefix(file, length) {
  const data = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await file.read(data, offset, length - offset, offset);
    if (!bytesRead) break;
    offset += bytesRead;
  }
  return data.subarray(0, offset);
}
