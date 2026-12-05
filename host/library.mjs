import { randomUUID } from 'node:crypto';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';

const mimeByExtension = new Map(Object.entries({
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
  '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo', '.wmv': 'video/x-ms-wmv',
  '.mxf': 'application/mxf', '.mpg': 'video/mpeg', '.mpeg': 'video/mpeg',
}));
const stableTime = 3000;
const historySize = 3;
const statOptions = { bigint: true };
const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const identity = (stat) => `${stat.dev}:${stat.ino}`;
const fileSignature = (stat) => `${identity(stat)}:${stat.size}:${stat.mtimeNs}`;
const mediaType = (file) => mimeByExtension.get(path.extname(file).toLowerCase());

function publicVersion(version) {
  const { id, name, mime, size, modifiedAt } = version;
  return { id, name, mime, size, modifiedAt };
}

async function* readBytes(handle, start, end) {
  let position = start;
  while (position <= end) {
    const buffer = Buffer.allocUnsafe(Math.min(256 * 1024, end - position + 1));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (!bytesRead) throw new Error('The authorized file changed during the read.');
    position += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

export function parseRange(header, size) {
  if (!header) return { start: 0, end: size - 1, partial: false };
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match || !size || (!match[1] && !match[2])) return null;
  const first = match[1] ? BigInt(match[1]) : null;
  const last = match[2] ? BigInt(match[2]) : null;
  const total = BigInt(size);
  if (first === null) {
    if (!last) return null;
    return { start: last >= total ? 0 : size - Number(last), end: size - 1, partial: true };
  }
  if (first >= total || (last !== null && last < first)) return null;
  return { start: Number(first), end: last === null || last >= total ? size - 1 : Number(last), partial: true };
}

export class MediaLibrary {
  grants = new Map();
  items = new Map();
  transfers = new Set();
  scanning = false;

  constructor(onChange, readyToRead) {
    this.onChange = onChange;
    this.readyToRead = readyToRead;
  }

  async add(input, kind) {
    if (typeof input !== 'string' || !path.isAbsolute(input) || input.startsWith('\\\\') ||
        !['file', 'directory'].includes(kind)) throw new Error('请选择此电脑上的视频文件或导出目录');
    const entry = path.resolve(input);
    const info = await lstat(entry, statOptions);
    if (info.isSymbolicLink() || (kind === 'directory' ? !info.isDirectory() : !info.isFile())) {
      throw new Error('请选择普通文件或目录');
    }
    const canonical = await realpath(entry);
    if (kind === 'file' && !mediaType(canonical)) throw new Error('请选择支持的视频文件类型');
    if ([...this.grants.values()].some((grant) => samePath(grant.path, canonical))) return;
    const id = randomUUID();
    this.grants.set(id, { id, path: canonical, kind, identity: identity(info), files: new Map() });
    this.onChange();
    await this.scan();
  }

  summary() {
    return [...this.grants.values()].map(({ id, path, kind }) => ({ id, path, kind }));
  }

  list() {
    return [...this.items.values()].map((item) => {
      const { id, name, mime } = item;
      const versions = item.versions.map(publicVersion);
      const current = item.versions.find((version) => version.signature === item.signature);
      return {
        id, name, mime, versions,
        state: current ? 'ready' : 'preparing',
        versionId: current?.id ?? null,
        size: current?.size ?? item.size,
        modifiedAt: current?.modifiedAt ?? item.modifiedAt,
      };
    }).sort((a, b) => (b.modifiedAt ?? 0) - (a.modifiedAt ?? 0) || a.name.localeCompare(b.name, 'zh-CN'));
  }

  abortTransfers(matches) {
    for (const transfer of this.transfers) if (matches(transfer)) transfer.abort();
  }

  discard(version) {
    this.abortTransfers((transfer) => transfer.version === version);
    void version.handle.close().catch(() => {});
  }

  removeItem(grant, name, item) {
    grant.files.delete(name);
    this.items.delete(item.id);
    for (const version of item.versions) this.discard(version);
  }

  revoke(id) {
    const grant = this.grants.get(id);
    if (!grant) return;
    this.grants.delete(id);
    for (const [name, item] of grant.files) this.removeItem(grant, name, item);
    this.onChange();
  }

  clear() { for (const id of this.grants.keys()) this.revoke(id); }

  async folderIsAuthorized(grant) {
    if (grant.kind !== 'directory') return true;
    const stat = await lstat(grant.path, statOptions);
    return !stat.isSymbolicLink() && stat.isDirectory() && identity(stat) === grant.identity &&
      samePath(await realpath(grant.path), grant.path);
  }

  async grantFiles(grant) {
    if (grant.kind === 'file') return [path.basename(grant.path)];
    if (!(await this.folderIsAuthorized(grant))) return [];
    return (await readdir(grant.path, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && mediaType(entry.name)).map((entry) => entry.name);
  }

  async observe(grant, name) {
    const file = grant.kind === 'file' ? grant.path : path.join(grant.path, name);
    const current = grant.files.get(name);
    const stat = await lstat(file, statOptions);
    if (stat.isSymbolicLink() || !stat.isFile() || !samePath(await realpath(file), file)) return false;
    if (!this.grants.has(grant.id)) return false;
    const signature = fileSignature(stat);
    const size = stat.size <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(stat.size) : null;
    const modifiedAt = Number(stat.mtimeMs);
    let item = current;
    if (!item) {
      item = { id: randomUUID(), grant, name, mime: mediaType(file), versions: [], signature, size, modifiedAt, since: Date.now() };
      grant.files.set(name, item);
      this.items.set(item.id, item);
      this.onChange();
    }
    if (item.signature !== signature) {
      Object.assign(item, { signature, size, modifiedAt, since: Date.now() });
      const outdated = item.versions.filter((version) => version.identity === identity(stat));
      item.versions = item.versions.filter((version) => !outdated.includes(version));
      for (const version of outdated) this.discard(version);
      this.onChange();
    }
    if (!size || Date.now() - item.since < stableTime || item.versions[0]?.signature === signature) return true;
    if (!(await this.readyToRead(file))) return true;

    const handle = await open(file, 'r');
    try {
      const opened = await handle.stat(statOptions);
      if (fileSignature(opened) !== signature || !samePath(await realpath(file), file) ||
          !(await this.folderIsAuthorized(grant)) || !this.grants.has(grant.id)) {
        await handle.close();
        return true;
      }
      item.versions.unshift({ id: randomUUID(), identity: identity(opened), handle, signature, name, mime: item.mime, size, modifiedAt });
      if (item.versions.length > historySize) this.discard(item.versions.pop());
      this.onChange();
      return true;
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
  }

  async scan() {
    if (this.scanning || this.grants.size === 0) return;
    this.scanning = true;
    try {
      for (const grant of this.grants.values()) {
        const names = await this.grantFiles(grant).catch(() => []);
        const seen = new Set();
        for (const name of names) {
          if (await this.observe(grant, name).catch(() => false)) seen.add(name);
        }
        for (const [name, item] of grant.files) {
          if (seen.has(name)) continue;
          this.removeItem(grant, name, item);
          this.onChange();
        }
      }
    } finally { this.scanning = false; }
  }

  async serve(request, response, { itemId, versionId, clientId, stillAuthorized, download }) {
    const item = this.items.get(itemId);
    const version = item?.versions.find((candidate) => candidate.id === versionId);
    if (!version || !stillAuthorized()) return false;
    if (item.signature === version.signature) {
      const file = item.grant.kind === 'file' ? item.grant.path : path.join(item.grant.path, item.name);
      if (!(await this.readyToRead(file))) return false;
    }
    const stat = await version.handle.stat(statOptions).catch(() => null);
    if (!stat || fileSignature(stat) !== version.signature ||
        !(await this.folderIsAuthorized(item.grant).catch(() => false)) ||
        !this.grants.has(item.grant.id) || !stillAuthorized() || !item.versions.includes(version)) return false;

    const etag = `"${version.id}"`;
    response.setHeader('ETag', etag);
    response.setHeader('Last-Modified', new Date(version.modifiedAt).toUTCString());
    response.setHeader('Accept-Ranges', 'bytes');
    if (request.headers['if-none-match'] === etag && !request.headers.range) {
      response.writeHead(304).end();
      return true;
    }
    const keepRange = !request.headers['if-range'] || request.headers['if-range'] === etag;
    const range = parseRange(keepRange ? request.headers.range : undefined, version.size);
    if (!range) {
      response.writeHead(416, { 'Content-Range': `bytes */${version.size}` }).end();
      return true;
    }
    response.setHeader('Content-Type', version.mime);
    response.setHeader('Content-Length', range.end - range.start + 1);
    if (download) {
      const name = encodeURIComponent(version.name.toWellFormed()).replace(/['()*]/g, (value) => `%${value.charCodeAt(0).toString(16)}`);
      response.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${name}`);
    }
    if (range.partial) response.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${version.size}`);
    response.writeHead(range.partial ? 206 : 200);
    if (request.method === 'HEAD') { response.end(); return true; }

    const stream = Readable.from(readBytes(version.handle, range.start, range.end), { objectMode: false, highWaterMark: 256 * 1024 });
    const transfer = { clientId, version, abort: () => { stream.destroy(); response.destroy(); } };
    this.transfers.add(transfer);
    stream.once('error', () => response.destroy());
    response.once('close', () => { this.transfers.delete(transfer); stream.destroy(); });
    stream.pipe(response);
    return true;
  }
}
