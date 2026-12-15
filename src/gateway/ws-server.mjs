// Zero-dependency RFC 6455 WebSocket server helper for CodexGravity
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export class WsConnection extends EventEmitter {
  constructor(socket, { maxPayloadBytes = 16 * 1024 * 1024 } = {}) {
    super();
    this.socket = socket;
    this.maxPayloadBytes = maxPayloadBytes;
    this.closed = false;
    this._buf = Buffer.alloc(0);
    this._fragments = [];
    this._fragmentBytes = 0;

    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._markClosed(1006, 'closed'));
    socket.on('error', (err) => {
      this.emit('error', err);
      this._markClosed(1006, err.message);
    });
  }

  send(text) {
    if (this.closed || this.socket.destroyed) return false;
    return this._sendFrame(0x1, Buffer.from(String(text), 'utf8'));
  }

  ping(payload = '') {
    if (this.closed || this.socket.destroyed) return false;
    return this._sendFrame(0x9, Buffer.from(payload));
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    if (!this.socket.destroyed) {
      const reasonBuf = Buffer.from(reason, 'utf8').subarray(0, 120);
      const body = Buffer.alloc(2 + reasonBuf.length);
      body.writeUInt16BE(code, 0);
      reasonBuf.copy(body, 2);
      this._sendFrame(0x8, body);
      this.socket.end();
    }
    this._markClosed(code, reason);
  }

  terminate(reason = 'terminated') {
    if (!this.socket.destroyed) {
      try { this.socket.destroy(); } catch {}
    }
    this._markClosed(1006, reason);
  }

  _sendFrame(opcode, payload) {
    if (this.socket.destroyed) return false;
    let header;
    if (payload.length < 126) {
      header = Buffer.from([0x80 | opcode, payload.length]);
    } else if (payload.length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    this.socket.write(Buffer.concat([header, payload]));
    return true;
  }

  _onData(chunk) {
    this._buf = Buffer.concat([this._buf, chunk]);
    while (this._buf.length >= 2) {
      const b0 = this._buf[0];
      const b1 = this._buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (this._buf.length < 4) return;
        len = this._buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this._buf.length < 10) return;
        const bigLen = this._buf.readBigUInt64BE(2);
        if (bigLen > BigInt(this.maxPayloadBytes)) {
          this.close(1009, 'message_too_big');
          return;
        }
        len = Number(bigLen);
        offset = 10;
      }

      if (len > this.maxPayloadBytes) {
        this.close(1009, 'message_too_big');
        return;
      }

      const maskLen = masked ? 4 : 0;
      if (this._buf.length < offset + maskLen + len) return;

      const mask = masked ? this._buf.subarray(offset, offset + 4) : null;
      const data = Buffer.from(this._buf.subarray(offset + maskLen, offset + maskLen + len));
      this._buf = this._buf.subarray(offset + maskLen + len);

      if (masked && mask) {
        for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
      }

      if (opcode === 0x8) {
        const code = data.length >= 2 ? data.readUInt16BE(0) : 1000;
        this.close(code, 'peer_close');
        return;
      }
      if (opcode === 0x9) {
        this._sendFrame(0xa, data);
        continue;
      }
      if (opcode === 0xa) {
        this.emit('pong', data);
        continue;
      }

      this._fragments.push(data);
      this._fragmentBytes += data.length;
      if (this._fragmentBytes > this.maxPayloadBytes) {
        this.close(1009, 'message_too_big');
        return;
      }

      if (fin) {
        const full = Buffer.concat(this._fragments).toString('utf8');
        this._fragments = [];
        this._fragmentBytes = 0;
        this.emit('message', full);
      }
    }
  }

  _markClosed(code, reason) {
    if (this.closed) return;
    this.closed = true;
    this.emit('close', code, reason);
  }
}

export function upgradeToWebSocket(req, socket, options = {}) {
  const key = req.headers['sec-websocket-key'];
  if (!key || typeof key !== 'string') {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return null;
  }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  return new WsConnection(socket, options);
}
