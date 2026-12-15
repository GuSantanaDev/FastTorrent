import { EventEmitter } from 'node:events';
import { tryDecode, encode } from './bencode.js';
import { BLOCK_SIZE, MAX_MESSAGE, PROTOCOL, MSG } from './constants.js';

const PSTR = Buffer.from(PROTOCOL, 'latin1');

const CLIENT_NAMES = {
  UT: 'uTorrent',
  TR: 'Transmission',
  qB: 'qBittorrent',
  LT: 'libtorrent',
  DE: 'Deluge',
  AZ: 'Vuze',
  BT: 'BitTorrent',
  FD: 'FreeDownloadMgr',
  WW: 'WebTorrent',
  TS: 'TorrentStorm',
  XL: 'Xunlei',
  QD: 'QQDownload',
  '7T': 'aTorrent',
  AB: 'AnyTorrent',
  AG: 'Ares',
  AX: 'BitTorrent',
  BC: 'BitComet',
  CD: 'Enhanced CTorrent',
  ES: 'ElectricSheep',
  FC: 'FileCroc',
  FT: 'FastTorrent',
  GS: 'GSTorrent',
  HK: 'Hekate',
  HL: 'Halite',
  KG: 'KGet',
  KT: 'KTorrent',
  LW: 'LimeWire',
  MO: 'Monsoon',
  MP: 'MooPolice',
  MT: 'Moonlight',
  PB: 'PixelBid',
  PC: 'PTC',
  PD: 'Pando',
  PI: 'PicoTorrent',
  RS: 'Rufus',
  RT: 'Retriever',
  S6: 'Sextorrent',
  SB: 'SBI',
  SS: 'SwarmScope',
  ST: 'SharkTorrent',
  SZ: 'Shareaza',
  TN: 'Torrent.NET',
  TT: 'TinyTorrent',
  TX: 'Tixati',
  UM: 'uMod',
  WD: 'WebDownloader',
  WT: 'BitLet',
  XS: 'XShark',
  ZL: 'Zoom',
};

export function identifyClient(peerId, extensionName) {
  if (extensionName && extensionName.trim()) return extensionName.trim().slice(0, 18);
  if (!peerId || peerId.length < 3) return 'desconhecido';
  const tag = peerId.toString('latin1', 1, 3);
  return CLIENT_NAMES[tag] || tag.replace(/[^\x20-\x7e]/g, '') || 'desconhecido';
}

function compactPeers(peers) {
  const buf = Buffer.alloc(peers.length * 6);
  let n = 0;
  for (const p of peers) {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(p.host);
    if (!m) continue;
    buf[n * 6 + 0] = Number(m[1]);
    buf[n * 6 + 1] = Number(m[2]);
    buf[n * 6 + 2] = Number(m[3]);
    buf[n * 6 + 3] = Number(m[4]);
    buf.writeUInt16BE(p.port, n * 6 + 4);
    n++;
  }
  return buf.subarray(0, n * 6);
}

export class Peer extends EventEmitter {
  constructor({ engine, socket, address, incoming = false }) {
    super();
    this.engine = engine;
    this.socket = socket;
    this.address = address;
    this.incoming = incoming;
    this.buf = Buffer.alloc(0);
    this.handshakeDone = false;
    this.sentHandshake = false;
    this.ready = false;
    this.closed = false;
    this.infoHash = engine.infoHash ? Buffer.from(engine.infoHash) : null;
    this.theirId = null;
    this.theirReserved = null;
    this.pieces = null; // Uint8Array(pieceCount)
    this.rawBitfield = null;
    this.pendingHaves = new Set();
    this.pending = new Map();
    this.choked = true;
    this.amChoking = true;
    this.interested = false;
    this.amInterested = false;
    this.downloaded = 0;
    this.uploaded = 0;
    this.rate = 0;
    this.uploadRate = 0;
    this.lastRecv = Date.now();
    this.connectedAt = Date.now();
    this.extIds = { ut_metadata: 1, ut_pex: 2 };
    this.theirExt = {};
    this.metadataSize = 0;
    this.client = 'desconhecido';
    this.extVersion = '';
    this.pickerCounted = null;

    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('error', (err) => this.destroy(err.code || err.message));
    socket.on('close', () => this.destroy('conexão fechada'));
    socket.setNoDelay(true);
    try {
      socket.setKeepAlive(true, 30000);
    } catch {}
  }

  get remoteAddress() {
    const addr = this.socket.remoteAddress || '';
    const port = this.socket.remotePort || 0;
    return { host: addr.replace(/^::ffff:/, ''), port };
  }

  handshake(infoHash, peerId) {
    if (this.closed) return;
    this.infoHash = Buffer.from(infoHash);
    const reserved = Buffer.alloc(8);
    reserved[5] |= 0x10; // BEP 10 — extension protocol
    const frame = Buffer.concat([
      Buffer.from([PSTR.length]),
      PSTR,
      reserved,
      this.infoHash,
      peerId,
    ]);
    this.sentHandshake = true;
    this._write(frame, 'handshake');
  }

  _write(buf, label) {
    if (this.closed) return false;
    try {
      return this.socket.write(buf);
    } catch (err) {
      this.emit('storm-error', `${label}: ${err.message}`);
      this.destroy('escrita falhou');
      return false;
    }
  }

  _onData(chunk) {
    this.lastRecv = Date.now();
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    try {
      this._parse();
    } catch (err) {
      this.destroy(`protocolo: ${err.stack || err.message}`);
    }
  }

  _parse() {
    if (!this.handshakeDone) {
      if (this.buf.length < 68) return;
      const plen = this.buf[0];
      if (plen !== 19 || this.buf.toString('latin1', 1, 20) !== PROTOCOL) {
        throw new Error('handshake inválido');
      }
      const hash = this.buf.subarray(28, 48);
      if (this.infoHash && !hash.equals(this.infoHash)) throw new Error('info_hash diferente');
      this.infoHash = Buffer.from(hash);
      this.theirId = Buffer.from(this.buf.subarray(48, 68));
      this.theirReserved = Buffer.from(this.buf.subarray(20, 28));
      this.theirReservedExt = (this.theirReserved[5] & 0x10) !== 0;
      this.buf = this.buf.subarray(68);
      this.handshakeDone = true;
      this.client = identifyClient(this.theirId);
      if (this.incoming && !this.sentHandshake) {
        this.handshake(this.infoHash, this.engine.peerId);
      }
      this.ready = true;
      this.emit('ready');
    }

    while (this.buf.length >= 4) {
      const len = this.buf.readUInt32BE(0);
      if (len > MAX_MESSAGE) throw new Error('mensagem acima do limite');
      if (len === 0) {
        this.buf = this.buf.subarray(4);
        continue;
      }
      if (this.buf.length < 4 + len) break;
      const id = this.buf[4];
      const payload = this.buf.subarray(5, 4 + len);
      this.buf = this.buf.subarray(4 + len);
      this._handle(id, payload);
    }
  }

  _handle(id, payload) {
    if (process.env.FT_DEBUG) {
      const extra = id === 20 ? `ext=${payload[0]}` : '';
      console.log(`[dbg ${this.address}] msg ${id} len=${payload.length} ${extra}`);
    }
    switch (id) {
      case MSG.CHOKE:
        this.choked = true;
        this.emit('choke');
        break;
      case MSG.UNCHOKE:
        this.choked = false;
        this.emit('unchoke');
        break;
      case MSG.INTERESTED:
        this.interested = true;
        this.emit('interested');
        break;
      case MSG.NOT_INTERESTED:
        this.interested = false;
        this.emit('notInterested');
        break;
      case MSG.HAVE: {
        if (payload.length < 4) return;
        const index = payload.readUInt32BE(0);
        this.pendingHaves.add(index);
        this.setPiece(index, true);
        this.emit('have', index);
        break;
      }
      case MSG.BITFIELD: {
        // guarda mesmo que ainda não tenhamos metadata
        this.rawBitfield = Buffer.from(payload);
        if (this.engine.pieceCount > 0) {
          this._applyBitfield();
          this.emit('bitfield');
        }
        break;
      }
      case MSG.REQUEST: {
        if (payload.length < 12) return;
        const index = payload.readUInt32BE(0);
        const begin = payload.readUInt32BE(4);
        const length = payload.readUInt32BE(8);
        if (length <= 0 || length > BLOCK_SIZE * 4) return;
        this.emit('request', { index, begin, length });
        break;
      }
      case MSG.PIECE: {
        if (payload.length < 8) return;
        const index = payload.readUInt32BE(0);
        const begin = payload.readUInt32BE(4);
        const data = payload.subarray(8);
        this.downloaded += data.length;
        this.emit('piece', { index, begin, data });
        break;
      }
      case MSG.CANCEL:
        this.emit('cancel');
        break;
      case MSG.PORT:
        this.emit('port', payload.length >= 2 ? payload.readUInt16BE(0) : 0);
        break;
      case MSG.EXTENDED: {
        if (payload.length < 1) return;
        const extId = payload[0];
        const body = payload.subarray(1);
        if (extId === 0) {
          const m = tryDecode(body) || {};
          this.theirExt = {};
          if (m.m && typeof m.m === 'object') {
            for (const [name, vid] of Object.entries(m.m)) {
              const n = Number(vid);
              if (Number.isInteger(n) && n > 0) this.theirExt[name] = n;
            }
          }
          this.metadataSize = Number(m.metadata_size) || 0;
          if (Buffer.isBuffer(m.v)) this.extVersion = m.v.toString('utf8');
          this.client = identifyClient(this.theirId, this.extVersion);
          this.emit('extendedHandshake', m);
        } else {
          this.emit('extended', extId, body);
        }
        break;
      }
      default:
        break;
    }
  }

  _applyBitfield() {
    const n = this.engine.pieceCount;
    if (!n) return;
    if (!this.pieces) this.pieces = new Uint8Array(n);
    if (!this.rawBitfield) return; // peer sem peças não envia bitfield
    const bits = this.rawBitfield;
    for (let i = 0; i < n; i++) {
      const byte = bits[i >> 3] || 0;
      if ((byte >> (7 - (i & 7))) & 1) this.pieces[i] = 1;
    }
    for (const i of this.pendingHaves) {
      if (i >= 0 && i < n) this.pieces[i] = 1;
    }
    this.pendingHaves.clear();
  }

  setPieceCount() {
    this._applyBitfield();
    this.emit('bitfield');
  }

  setPiece(index, value) {
    if (!this.pieces) {
      if (!this.engine.pieceCount) return;
      this.pieces = new Uint8Array(this.engine.pieceCount);
    }
    if (index >= 0 && index < this.pieces.length) this.pieces[index] = value ? 1 : 0;
  }

  hasPiece(index) {
    return Boolean(this.pieces && this.pieces[index]);
  }

  countPieces() {
    if (!this.pieces) return 0;
    let n = 0;
    for (let i = 0; i < this.pieces.length; i++) n += this.pieces[i];
    return n;
  }

  // ---- envio de mensagens ----

  send(id, payload = Buffer.alloc(0)) {
    if (this.closed) return false;
    const len = payload.length + 1;
    const head = Buffer.allocUnsafe(4);
    head.writeUInt32BE(len, 0);
    const frame = Buffer.concat([head, Buffer.from([id]), payload]);
    return this._write(frame, `msg ${id}`);
  }

  keepAlive() {
    if (this.closed) return;
    this._write(Buffer.from([0, 0, 0, 0]), 'keep-alive');
  }

  sendBitfield(bits) {
    if (!bits || bits.length === 0) return;
    let any = false;
    for (let i = 0; i < bits.length; i++) if (bits[i]) { any = true; break; }
    if (!any) return;
    const byteLen = Math.ceil(bits.length / 8);
    const payload = Buffer.alloc(byteLen);
    for (let i = 0; i < bits.length; i++) {
      if (bits[i]) payload[i >> 3] |= 0x80 >> (i & 7);
    }
    this.send(MSG.BITFIELD, payload);
  }

  sendHave(index) {
    const payload = Buffer.allocUnsafe(4);
    payload.writeUInt32BE(index, 0);
    this.send(MSG.HAVE, payload);
  }

  request(index, begin, length) {
    const payload = Buffer.allocUnsafe(12);
    payload.writeUInt32BE(index, 0);
    payload.writeUInt32BE(begin, 4);
    payload.writeUInt32BE(length, 8);
    return this.send(MSG.REQUEST, payload);
  }

  cancel(index, begin, length) {
    const payload = Buffer.allocUnsafe(12);
    payload.writeUInt32BE(index, 0);
    payload.writeUInt32BE(begin, 4);
    payload.writeUInt32BE(length, 8);
    return this.send(MSG.CANCEL, payload);
  }

  sendPiece(index, begin, block) {
    const head = Buffer.allocUnsafe(8);
    head.writeUInt32BE(index, 0);
    head.writeUInt32BE(begin, 4);
    this.send(MSG.PIECE, Buffer.concat([head, block]));
    this.uploaded += block.length;
  }

  setInterested(value) {
    if (this.amInterested === value) return;
    this.amInterested = value;
    this.send(value ? MSG.INTERESTED : MSG.NOT_INTERESTED);
  }

  setChoke(value) {
    if (this.amChoking === value) return;
    this.amChoking = value;
    this.send(value ? MSG.CHOKE : MSG.UNCHOKE);
  }

  // ---- protocolo de extensão ----

  sendExtendedHandshake(metadataSize) {
    const msg = {
      m: { ut_metadata: this.extIds.ut_metadata, ut_pex: this.extIds.ut_pex },
      v: 'FastTorrent 1.0',
      p: this.engine.listenPort || 0,
      reqq: 1000,
    };
    if (metadataSize) msg.metadata_size = metadataSize;
    this.sendExtended(0, msg);
  }

  sendExtended(extId, obj) {
    const body = Buffer.isBuffer(obj) ? obj : encode(obj);
    this.send(MSG.EXTENDED, Buffer.concat([Buffer.from([extId]), body]));
  }

  utMetadataRequest(piece) {
    const id = this.theirExt.ut_metadata;
    if (!id) return false;
    return this.sendExtended(id, { msg_type: 0, piece });
  }

  utMetadataData(piece, totalSize, data) {
    const id = this.theirExt.ut_metadata;
    if (!id) return false;
    return this.sendExtended(id, Buffer.concat([encode({ msg_type: 1, piece, total_size: totalSize }), data]));
  }

  utMetadataReject(piece) {
    const id = this.theirExt.ut_metadata;
    if (!id) return false;
    return this.sendExtended(id, { msg_type: 2, piece });
  }

  sendPex(added, dropped = []) {
    const id = this.theirExt.ut_pex;
    if (!id) return false;
    const addedBuf = compactPeers(added);
    const flags = Buffer.alloc(addedBuf.length / 6, 0);
    return this.sendExtended(id, {
      added: addedBuf,
      'added.f': flags,
      dropped: compactPeers(dropped),
    });
  }

  /** Espaço livre no buffer do socket (evita entupir a conexão). */
  writable() {
    if (this.closed) return 0;
    return Math.max(0, 2 * 1024 * 1024 - (this.socket.writableLength || 0));
  }

  destroy(reason = 'encerrado') {
    if (this.closed) return;
    this.closed = true;
    try {
      this.socket.destroy();
    } catch {}
    this.emit('close', reason);
    this.removeAllListeners();
  }
}
