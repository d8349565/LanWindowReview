import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

const maxCommand = 64 * 1024;
const cleanupReserve = 8 * 1024;
const maxNativePayload = 32 * 1024 * 1024;

export function nativeProcess(executable, args, cwd) {
  const process = spawn(executable, args, { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
  const events = new EventEmitter();
  const chunks = [];
  let headOffset = 0;
  let bufferedBytes = 0;
  let ended = false;

  function peekHeader(out) {
    let copied = 0;
    let chunkIndex = 0;
    let offset = headOffset;
    while (copied < 5) {
      const chunk = chunks[chunkIndex];
      const available = chunk.length - offset;
      const take = Math.min(5 - copied, available);
      chunk.copy(out, copied, offset, offset + take);
      copied += take;
      offset += take;
      if (offset >= chunk.length) {
        chunkIndex++;
        offset = 0;
      }
    }
  }

  function consumeBytes(count) {
    bufferedBytes -= count;
    const first = chunks[0];
    if (first.length - headOffset >= count) {
      const slice = first.subarray(headOffset, headOffset + count);
      headOffset += count;
      if (headOffset >= first.length) {
        chunks.shift();
        headOffset = 0;
      }
      return slice;
    }
    const out = Buffer.allocUnsafe(count);
    let copied = 0;
    while (copied < count) {
      const chunk = chunks[0];
      const available = chunk.length - headOffset;
      const take = Math.min(count - copied, available);
      chunk.copy(out, copied, headOffset, headOffset + take);
      copied += take;
      headOffset += take;
      if (headOffset >= chunk.length) {
        chunks.shift();
        headOffset = 0;
      }
    }
    return out;
  }

  const headerBuf = Buffer.allocUnsafe(5);

  function finish(error) {
    if (ended) return;
    ended = true;
    events.emit('end', error);
  }

  process.on('error', finish);
  process.on('exit', (code) => finish(new Error(`本机组件已退出（${code ?? '已停止'}）`)));
  process.stdin.on('error', () => {});
  process.stdout.on('data', (data) => {
    if (!data.length) return;
    chunks.push(data);
    bufferedBytes += data.length;
    while (bufferedBytes >= 5) {
      peekHeader(headerBuf);
      const length = headerBuf.readUInt32LE(1);
      if (length > maxNativePayload) {
        finish(new Error('本机组件发送了过大的数据包'));
        process.kill();
        return;
      }
      if (bufferedBytes < 5 + length) return;
      const kind = headerBuf[0];
      consumeBytes(5);
      const payload = length ? consumeBytes(length) : Buffer.alloc(0);
      if (kind !== 1) {
        events.emit('binary', kind, payload);
        continue;
      }
      try { events.emit('message', JSON.parse(payload.toString('utf8'))); }
      catch (error) { events.emit('invalid', error); }
    }
  });

  function write(kind, payload) {
    if (ended || !process.stdin.writable) return false;
    if (kind !== 1 && process.stdin.writableLength + payload.length > 2 * maxNativePayload) return false;
    if (kind === 1 && process.stdin.writableLength > 2 * maxNativePayload + maxCommand) {
      finish(new Error('本机组件处理缓慢，已断开连接'));
      process.kill();
      return false;
    }
    const header = Buffer.alloc(5);
    header[0] = kind;
    header.writeUInt32LE(payload.length, 1);
    process.stdin.cork();
    process.stdin.write(header);
    process.stdin.write(payload);
    process.stdin.uncork();
    return true;
  }

  return {
    events,
    commandBackpressured: () => process.stdin.writableLength > 0,
    send(message, { essential = false } = {}) {
      if (ended || !process.stdin.writable || process.stdin.writableEnded) return false;
      const command = `${JSON.stringify(message)}\n`;
      if (process.stdin.writableLength + Buffer.byteLength(command) > maxCommand + (essential ? cleanupReserve : 0)) return false;
      process.stdin.write(command);
      return true;
    },
    sendCommand(message) { return write(1, Buffer.from(JSON.stringify(message))); },
    sendBinary: write,
    disconnect() { process.stdin.end(); },
    abort() { if (!ended) process.kill(); },
  };
}

function frameHeader(opcode, length) {
  if (length <= 125) return Buffer.from([0x80 | opcode, length]);
  if (length <= 65535) {
    const header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
    return header;
  }
  const header = Buffer.alloc(10);
  header[0] = 0x80 | opcode;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(length), 2);
  return header;
}

export function acceptSocket(request, socket) {
  const key = request.headers['sec-websocket-key'];
  if (request.headers.upgrade?.toLowerCase() !== 'websocket' ||
      request.headers['sec-websocket-version'] !== '13' || typeof key !== 'string' ||
      !/^[A-Za-z0-9+/]{22}==$/.test(key) || Buffer.from(key, 'base64').length !== 16) return null;

  const hash = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${hash}\r\n\r\n`);
  socket.setNoDelay(true);
  const events = new EventEmitter();
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  let pending = Buffer.alloc(0);
  let fragments = [];
  let fragmentLength = 0;
  let closing = false;

  function send(opcode, payload, prefix, flushed) {
    if (socket.destroyed || closing) return false;
    const length = payload.length + (prefix?.length ?? 0);
    if (socket.writableLength + length > 2 * maxNativePayload) {
      socket.destroy();
      return false;
    }
    socket.cork();
    socket.write(frameHeader(opcode, length));
    if (prefix) socket.write(prefix);
    socket.write(payload, flushed);
    socket.uncork();
    return true;
  }

  function close(code = 1000) {
    if (closing || socket.destroyed) return;
    const payload = Buffer.alloc(2);
    payload.writeUInt16BE(code);
    send(8, payload);
    closing = true;
    socket.end();
    setTimeout(() => socket.destroy(), 1000).unref();
  }

  function receive(data) {
    if (closing) return;
    pending = pending.length ? Buffer.concat([pending, data]) : data;
    while (pending.length >= 2) {
      const flags = pending[0];
      const done = Boolean(flags & 0x80);
      const op = flags & 15;
      let length = pending[1] & 127;
      let header = 2;
      if ((flags & 0x70) || !(pending[1] & 128) || ![0, 1, 8, 9, 10].includes(op)) return close(1002);
      if (op >= 8 && (!done || length > 125)) return close(1002);
      if (length === 126) {
        if (pending.length < 4) return;
        length = pending.readUInt16BE(2);
        if (length < 126) return close(1002);
        header = 4;
      } else if (length === 127) {
        if (pending.length < 10) return;
        const longLength = pending.readBigUInt64BE(2);
        if (longLength < 65536n) return close(1002);
        if (longLength > BigInt(maxCommand)) return close(1009);
        length = Number(longLength);
        header = 10;
      }
      if (length > maxCommand || (op < 8 && fragmentLength + length > maxCommand)) return close(1009);
      if (pending.length < header + 4 + length) return;
      const mask = pending.subarray(header, header + 4);
      const payload = Buffer.from(pending.subarray(header + 4, header + 4 + length));
      pending = pending.subarray(header + 4 + length);
      for (let index = 0; index < payload.length; index++) payload[index] ^= mask[index % 4];
      if (op === 8) return close();
      if (op === 9) { send(10, payload); continue; }
      if (op === 10) continue;
      if ((op === 0) !== Boolean(fragments.length)) return close(1002);
      if (!done) {
        fragments.push(payload);
        fragmentLength += payload.length;
        continue;
      }
      const message = fragments.length ? Buffer.concat([...fragments, payload]) : payload;
      fragments = [];
      fragmentLength = 0;
      try { events.emit('message', utf8.decode(message)); }
      catch { return close(1007); }
    }
  }

  socket.on('data', receive);
  socket.on('drain', () => events.emit('drain'));
  socket.on('error', () => {});
  socket.on('close', () => events.emit('close'));
  return {
    events,
    receive,
    close,
    buffered: () => socket.writableLength,
    backpressured: () => socket.writableNeedDrain,
    json: (value) => send(1, Buffer.from(JSON.stringify(value))),
    binary(kind, data, generation, flushed, captureAt) {
      const prefix = Buffer.allocUnsafe(captureAt === undefined ? 5 : 13);
      prefix[0] = kind;
      prefix.writeUInt32LE(generation, 1);
      if (captureAt !== undefined) prefix.writeDoubleLE(captureAt, 5);
      return send(2, data, prefix, flushed);
    },
  };
}
