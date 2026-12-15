import net from 'node:net';
import { EventEmitter } from 'node:events';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { BLOCK_SIZE, METADATA_PIECE_SIZE } from './constants.js';
import { decode, tryDecode } from './bencode.js';
import { parseTorrent, torrentFromMetadata } from './torrent.js';
import { parseMagnet } from './magnet.js';
import { Storage } from './storage.js';
import { Picker } from './picker.js';
import { Peer } from './peer.js';
import { DHT } from './dht.js';
import { announceHttp, announceUdp, isHttpTracker, isUdpTracker } from './trackers.js';
import { randomPeerId } from './util.js';

export class Engine extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.opts = {
      outDir: resolve('./downloads'),
      maxPeers: 80,
      listenPort: 0,
      dht: true,
      trackers: true,
      verify: true,
      pipeline: 40,
      maxUploads: 40,
      seed: false,
      seedTime: 0,
      ...opts,
    };

    this.peerId = randomPeerId();
    this.infoHash = null;
    this.name = '';
    this.announce = [];
    this.torrent = null;
    this.picker = null;
    this.storage = null;
    this.pieceCount = 0;

    this.peers = new Map();
    this.unchoked = new Set();
    this.candidates = new Map();
    this.attempted = new Map();
    this.trackerStates = new Map();
    this.uploadCache = new Map();

    this.dht = null;
    this.server = null;
    this.listenPort = 0;
    this.startedAt = Date.now();
    this.lastTickAt = 0;
    this.lastRake = 0;
    this.running = false;
    this.stopped = false;
    this.completed = false;

    this.phase = 'iniciando';
    this.logs = [];
    this.uploadQueueSize = 0;

    this.stats = { downloaded: 0, uploaded: 0, hashFails: 0, connections: 0, peersSeen: 0 };
    this.rateDown = 0;
    this.rateUp = 0;
    this.rateDownAvg = 0;
    this.history = [];

    this.metaBuf = null;
    this.metaHave = null;
    this.metaGot = 0;
    this.metaSize = 0;
    this.metaPieceCount = 0;
    this.metaRequested = new Map();

    this.verifyState = null;
    this.key = randomBytes(4);
    this.startedAt = Date.now();
  }

  log(msg) {
    const line = String(msg);
    this.logs.push(`[${new Date().toLocaleTimeString()}] ${line}`);
    if (this.logs.length > 30) this.logs.shift();
    this.emit('log', line);
  }

  async add(source) {
    const s = String(source).trim().replace(/^["']|["']$/g, '');
    if (/^magnet:/i.test(s)) {
      const m = parseMagnet(s);
      this.infoHash = m.infoHash;
      this.name = m.name || m.infoHash.toString('hex').slice(0, 16);
      this.announce = m.trackers;
      this.source = 'magnet';
      this.log(`Magnet carregado: ${this.name}`);
    } else {
      const buf = await readFile(s);
      const torrent = parseTorrent(buf);
      this.infoHash = torrent.infoHash;
      this.name = torrent.name;
      this.announce = torrent.announce;
      this.torrent = torrent;
      this.source = 'torrent';
      this.log(`Torrent carregado: ${torrent.name}`);
    }
  }

  async start() {
    if (!this.infoHash) throw new Error('nenhum torrent carregado');
    this.startedAt = Date.now();
    this.phase = this.torrent ? 'iniciando' : 'descobrindo';
    await this._startServer();
    if (this.torrent) await this._initTorrent(this.torrent);
    if (this.opts.dht) await this._startDht();
    if (this.opts.trackers) this._startTrackers();
    this.running = true;
    this.lastTickAt = Date.now();
    this.timer = setInterval(() => this._tick(), 500);
    this.emit('started');
  }

  async _startServer() {
    const tryListen = (port) =>
      new Promise((res, rej) => {
        const srv = net.createServer((socket) => this._onIncoming(socket));
        srv.once('error', rej);
        srv.listen(port, () => {
          srv.off('error', rej);
          srv.on('error', () => {});
          res(srv);
        });
      });

    const desired = Number(this.opts.listenPort) || 0;
    const ports = desired ? [desired, desired + 1, desired + 2, 0] : [6881, 6882, 6883, 6884, 0];
    for (const port of ports) {
      try {
        this.server = await tryListen(port);
        break;
      } catch (err) {
        if (port === 0) throw err;
      }
    }
    this.listenPort = this.server.address().port;
    this.log(`Ouvindo conexões na porta TCP ${this.listenPort}`);
  }

  async _startDht() {
    try {
      this.dht = new DHT();
      await this.dht.start();
      this.dht.announcePort = this.listenPort;
      this.dht.on('peer', (p) => this._addCandidate(p.host, p.port, 'dht'));
      this.dht.on('progress', (p) => {
        this.dhtState = p;
      });
      const run = () => {
        if (this.stopped) return;
        this.dht
          .lookup(this.infoHash)
          .then(() => this.log(`DHT: ${this.dht.size} nós conhecidos`))
          .catch(() => {});
      };
      run();
      this.dhtTimer = setInterval(run, 4 * 60 * 1000);
      this.dhtTimer.unref?.();
    } catch (err) {
      this.log(`DHT indisponível: ${err.message}`);
    }
  }

  _startTrackers() {
    this._addTrackers(this.announce);
    if (this.trackerStates.size === 0) {
      this.log('Nenhum tracker — usando apenas DHT/PEX');
    }
    this._announceDue(true);
  }

  _addTrackers(list) {
    for (const url of list || []) {
      if (!isHttpTracker(url) && !isUdpTracker(url)) continue;
      if (this.trackerStates.has(url)) continue;
      this.trackerStates.set(url, {
        nextAt: 0,
        interval: 0,
        peers: 0,
        errors: 0,
        lastError: '',
        inFlight: false,
      });
    }
  }

  async _announceOne(url, st, event) {
    if (st.inFlight || this.stopped) return;
    st.inFlight = true;
    const infoHash = this.infoHash;
    const opts = {
      infoHash,
      peerId: this.peerId,
      port: this.listenPort || 6881,
      uploaded: Math.floor(this.stats.uploaded),
      downloaded: Math.floor(this.stats.downloaded),
      left: Math.max(0, Math.floor(this.left())),
      numwant: 200,
      event,
      key: this.key,
    };
    try {
      const fn = isUdpTracker(url) ? announceUdp : announceHttp;
      const res = await fn(url, opts);
      st.errors = 0;
      st.lastError = '';
      st.peers = res.peers.length;
      st.interval = Math.max(60, Math.min(3600, res.interval || 1800));
      st.nextAt = Date.now() + st.interval * 1000;
      st.complete = res.complete;
      st.incomplete = res.incomplete;
      for (const p of res.peers) this._addCandidate(p.host, p.port, 'tracker');
      this.emit('tracker', { url, peers: res.peers.length, complete: res.complete, incomplete: res.incomplete });
    } catch (err) {
      st.errors++;
      st.lastError = err.message;
      st.interval = 60;
      st.nextAt = Date.now() + 60_000 + Math.min(st.errors, 6) * 30_000;
    } finally {
      st.inFlight = false;
    }
  }

  _announceDue(force = false) {
    const now = Date.now();
    for (const [url, st] of this.trackerStates) {
      if (!force && st.nextAt > now) continue;
      if (st.inFlight) continue;
      st.nextAt = now + 10_000; // evita disparar duas vezes no mesmo tick
      this._announceOne(url, st, force ? 'started' : '').catch(() => {});
    }
  }

  async _initTorrent(torrent) {
    this.torrent = torrent;
    this.pieceCount = torrent.pieceCount;
    this.name = torrent.name;
    this.phase = 'preparando disco';

    this.storage = new Storage({
      outDir: this.opts.outDir,
      files: torrent.files,
      pieceLength: torrent.pieceLength,
    });
    await this.storage.prepare();

    const has = new Uint8Array(torrent.pieceCount);
    const ranges = this.storage.availableRanges();
    if (this.opts.verify && ranges.length > 0) {
      this.phase = 'verificando';
      await this._verifyExisting(torrent, has, ranges);
    }

    this.picker = new Picker({
      pieceCount: torrent.pieceCount,
      pieceLength: torrent.pieceLength,
      totalLength: torrent.totalLength,
      has,
    });
    // mantém memória sob controle: no máximo ~96 MiB em peças ativas
    this.picker.activeLimit = Math.max(24, Math.min(160, Math.floor((96 * 1024 * 1024) / torrent.pieceLength)));

    this.phase = 'baixando';
    this.initialLeft = 0;
    for (let i = 0; i < torrent.pieceCount; i++) {
      if (!this.picker.has[i]) this.initialLeft += this.picker.pieceSize(i);
    }
    this.log(
      `${torrent.files.length} arquivo(s), ${(torrent.totalLength / 1024 ** 3).toFixed(2)} GB, ` +
        `${torrent.pieceCount} peças de ${(torrent.pieceLength / 1024).toFixed(0)} KB`
    );

    // ativa peers já conectados (magnet)
    for (const peer of this.peers.values()) {
      if (!peer.ready) continue;
      peer.setPieceCount();
      peer.sendExtendedHandshake(torrent.infoSize);
      peer.sendBitfield(this.picker.has);
      this.picker.addPeer(peer);
      this._updateInterest(peer);
      this._maybeUnchoke(peer);
    }

    this.emit('ready', torrent);
    if (this.picker.remaining === 0) this._onDownloadComplete();
  }

  async _verifyExisting(torrent, has, ranges) {
    const total = torrent.pieceCount;
    let rangeIdx = 0;
    const rangeHas = (start, len) => {
      while (rangeIdx < ranges.length && ranges[rangeIdx][1] <= start) rangeIdx++;
      const r = ranges[rangeIdx];
      return Boolean(r && r[0] <= start && r[1] >= start + len);
    };

    let done = 0;
    for (let i = 0; i < total; i++) {
      const start = i * torrent.pieceLength;
      const len = Math.min(torrent.pieceLength, torrent.totalLength - start);
      if (rangeHas(start, len)) {
        const buf = await this.storage.readRange(start, len);
        const hash = createHash('sha1').update(buf).digest();
        if (hash.equals(torrent.pieces.subarray(i * 20, i * 20 + 20))) has[i] = 1;
      }
      done++;
      if (done % 24 === 0 || done === total) {
        this.verifyState = { done, total };
        this.emit('verify', this.verifyState);
      }
    }
    this.verifyState = null;
    const complete = has.reduce((a, b) => a + b, 0);
    if (complete > 0) this.log(`Retomada: ${complete}/${total} peças já estavam no disco`);
  }

  // ---------- descoberta / conexões ----------

  _addCandidate(host, port, source) {
    if (this.stopped) return;
    if (!host || !port) return;
    if (port < 1 || port > 65535) return;
    const h = String(host).replace(/^::ffff:/, '');
    if (h === '0.0.0.0' || h === '127.0.0.1' || h === '::1') return;
    if (h.includes(':') && !h.startsWith('[')) return; // IPv6 ainda não suportado
    const key = `${h}:${port}`;
    if (this.peers.has(key) || this.candidates.has(key)) return;
    const last = this.attempted.get(key);
    if (last && Date.now() - last < 90_000) return;
    if (this.candidates.size > 6000) return;
    this.candidates.set(key, { host: h, port, source, at: Date.now() });
    this.stats.peersSeen++;
  }

  _connect(host, port) {
    if (this.stopped) return false;
    if (this.peers.size >= this.opts.maxPeers + 20) return false;
    const key = `${host}:${port}`;
    if (this.peers.has(key)) return false;
    this.attempted.set(key, Date.now());
    let socket;
    try {
      socket = net.connect({ host, port });
    } catch {
      return false;
    }
    socket.setTimeout(15_000, () => socket.destroy(new Error('timeout de conexão')));
    const peer = new Peer({ engine: this, socket, address: key, incoming: false });
    this._registerPeer(peer);
    peer.handshake(this.infoHash, this.peerId);
    return true;
  }

  _connectMore() {
    if (!this.infoHash || this.stopped) return;
    if (this.peers.size >= this.opts.maxPeers) {
      this._rakePeers();
      return;
    }
    const now = Date.now();
    let attempts = 0;
    const maxAttempts = 12;
    for (const [key, cand] of this.candidates) {
      if (this.peers.size >= this.opts.maxPeers || attempts >= maxAttempts) break;
      this.candidates.delete(key);
      if (now - cand.at > 10 * 60 * 1000) continue;
      if (this.peers.has(key)) continue;
      const last = this.attempted.get(key);
      if (last && now - last < 60_000) continue;
      if (this._connect(cand.host, cand.port)) attempts++;
    }
  }

  /** Raking: derruba o peer mais lento para abrir vaga a candidatos melhores. */
  _rakePeers() {
    const now = Date.now();
    if (now - this.lastRake < 8_000) return;
    if (this.candidates.size === 0) return;
    this.lastRake = now;
    let worst = null;
    for (const peer of this.peers.values()) {
      if (!peer.ready || now - peer.connectedAt < 25_000) continue;
      if (!worst || peer.rate < worst.rate) worst = peer;
    }
    if (!worst) return;
    const threshold = 25 * 1024; // 25 KB/s
    if (worst.rate < threshold) {
      this.log(`Trocando peer lento ${worst.address} (${(worst.rate / 1024).toFixed(0)} KB/s)`);
      worst.destroy('substituído por peer mais rápido');
    }
  }

  _registerPeer(peer) {
    this.peers.set(peer.address, peer);
    this.stats.connections++;

    peer.on('ready', () => this._onPeerReady(peer));
    peer.on('close', (reason) => this._onPeerClose(peer, reason));
    peer.on('piece', (msg) => this._onPiece(peer, msg));
    peer.on('request', (req) => this._onUploadRequest(peer, req));
    peer.on('have', (index) => this._onPeerHave(peer, index));
    peer.on('bitfield', () => this._onPeerBitfield(peer));
    peer.on('unchoke', () => this._fillPeer(peer));
    peer.on('choke', () => {
      // peer nos deu choke: devolve os blocos pendentes para outros peers
      if (this.picker) {
        this.picker.releasePending(peer);
        this._fillAll();
      }
    });
    peer.on('interested', () => this._maybeUnchoke(peer));
    peer.on('extended', (id, body) => this._onExtended(peer, id, body));
    peer.on('extendedHandshake', () => this._onExtHandshake(peer));
    peer.on('storm-error', (msg) => this.log(msg));
  }

  _onIncoming(socket) {
    if (this.stopped) {
      socket.destroy();
      return;
    }
    if (this.peers.size >= this.opts.maxPeers + 40) {
      socket.destroy();
      return;
    }
    const host = String(socket.remoteAddress || '').replace(/^::ffff:/, '');
    const key = `${host}:${socket.remotePort}`;
    const peer = new Peer({ engine: this, socket, address: key, incoming: true });
    this._registerPeer(peer);
  }

  _onPeerReady(peer) {
    if (this.stopped) {
      peer.destroy('encerrando');
      return;
    }
    if (this.infoHash && (!peer.infoHash || !peer.infoHash.equals(this.infoHash))) {
      peer.destroy('info_hash diferente');
      return;
    }
    try {
      peer.socket.setTimeout(0);
    } catch {}
    peer.sendExtendedHandshake(this.torrent ? this.torrent.infoSize : 0);

    if (this.torrent && this.picker) {
      peer.sendBitfield(this.picker.has);
      peer.setPieceCount();
      this.picker.addPeer(peer);
      this._updateInterest(peer);
      this._maybeUnchoke(peer);
    } else if (peer.theirExt.ut_metadata && peer.metadataSize > 0) {
      this._ensureMetadataBuffer(peer.metadataSize);
      this._requestMetadata(peer);
    }
    this.emit('peer', peer);
  }

  _onPeerClose(peer, reason) {
    if (this.peers.get(peer.address) === peer) this.peers.delete(peer.address);
    this.unchoked.delete(peer);
    if (this.picker) this.picker.removePeer(peer);
    for (const [piece, p] of this.metaRequested) {
      if (p === peer) this.metaRequested.delete(piece);
    }
    if (peer.ready && this.torrent) this._maybeUnchokeNext();
    this.emit('peerClose', peer, reason);
  }

  _onPeerBitfield(peer) {
    if (!this.picker || !peer.pieces) return;
    this.picker.addPeer(peer);
    this._updateInterest(peer);
    this._fillPeer(peer);
  }

  _onPeerHave(peer, index) {
    if (!this.picker) return;
    this.picker.addHave(peer, index);
    if (!this.picker.has[index]) peer.setInterested(true);
    this._fillPeer(peer);
  }

  _updateInterest(peer) {
    if (!this.picker || !peer.pieces || this.picker.remaining === 0) return;
    for (let i = 0; i < this.pieceCount; i++) {
      if (peer.pieces[i] && !this.picker.has[i]) {
        if (!peer.amInterested) peer.setInterested(true);
        return;
      }
    }
    if (peer.amInterested) peer.setInterested(false);
  }

  // ---------- download ----------

  _onPiece(peer, { index, begin, data }) {
    if (!this.picker || index >= this.pieceCount) return;
    if (begin % BLOCK_SIZE !== 0) return;
    const block = begin / BLOCK_SIZE;
    // aceita apenas blocos realmente solicitados, com o tamanho combinado
    const req = peer.pending.get(index * 65536 + block);
    if (!req || data.length !== req.length) return;
    this.stats.downloaded += data.length;
    const result = this.picker.onBlock(peer, index, block, data);
    if (result) this._finishPiece(index, result.buf, result.contributors).catch(() => {});
    this._fillPeer(peer);
  }

  async _finishPiece(index, buf, contributors) {
    if (!this.torrent) return;
    const expected = this.torrent.pieces.subarray(index * 20, index * 20 + 20);
    const hash = createHash('sha1').update(buf).digest();
    if (!hash.equals(expected)) {
      this.stats.hashFails++;
      this.log(`Peça ${index} corrompida (hash inválido) — baixando de novo`);
      this.picker.failPiece(index);
      const blocks = this.picker.blocksIn(index);
      for (const p of this.peers.values()) {
        for (let b = 0; b < blocks; b++) p.pending.delete(index * 65536 + b);
      }
      for (const p of contributors) {
        p.hashErrors = (p.hashErrors || 0) + 1;
        if (p.hashErrors >= 3) p.destroy('várias peças corrompidas');
      }
      this._fillAll();
      return;
    }

    this.picker.markComplete(index);
    try {
      await this.storage.writePiece(index, buf);
    } catch (err) {
      this.picker.undoComplete(index);
      this.log(`Falha ao gravar peça ${index}: ${err.message}`);
      return;
    }

    for (const peer of this.peers.values()) {
      if (peer.ready && !peer.closed) peer.sendHave(index);
    }
    this._fillAll();
    if (this.picker.remaining === 0) this._onDownloadComplete();
  }

  _fillPeer(peer) {
    if (!this.picker || this.stopped) return;
    if (!peer.ready || peer.closed || peer.choked) return;
    if (peer.pending.size >= this.opts.pipeline) return;
    if (peer.writable() < BLOCK_SIZE * 4) return;
    this.picker.pick(peer, this.opts.pipeline);
  }

  _fillAll() {
    for (const peer of this.peers.values()) this._fillPeer(peer);
  }

  // ---------- upload ----------

  async _onUploadRequest(peer, { index, begin, length }) {
    if (!this.picker || !this.picker.has[index]) return;
    const size = this.picker.pieceSize(index);
    if (begin < 0 || length <= 0 || begin + length > size) {
      peer.destroy('requisição inválida');
      return;
    }
    if (this.uploadQueueSize > 400) return;
    this.uploadQueueSize++;
    try {
      const data = await this._readForUpload(index, begin, length);
      if (peer.closed) return;
      peer.sendPiece(index, begin, data);
      this.stats.uploaded += data.length;
    } catch (err) {
      this.log(`Leitura para upload falhou: ${err.message}`);
    } finally {
      this.uploadQueueSize--;
    }
  }

  async _readForUpload(index, begin, length) {
    let buf = this.uploadCache.get(index);
    if (!buf) {
      buf = await this.storage.readPiece(index, this.picker.pieceSize(index));
      this.uploadCache.set(index, buf);
      if (this.uploadCache.size > 32) {
        const oldest = this.uploadCache.keys().next().value;
        this.uploadCache.delete(oldest);
      }
    }
    return buf.subarray(begin, begin + length);
  }

  _maybeUnchoke(peer) {
    if (this.stopped || !this.picker) return;
    if (!peer.interested) return;
    if (peer.amChoking) {
      if (this.unchoked.size >= this.opts.maxUploads) return;
      this.unchoked.add(peer);
      peer.setChoke(false);
    }
  }

  _maybeUnchokeNext() {
    if (!this.picker) return;
    if (this.unchoked.size >= this.opts.maxUploads) return;
    for (const peer of this.peers.values()) {
      if (peer.ready && peer.interested && peer.amChoking) {
        this._maybeUnchoke(peer);
        if (this.unchoked.size >= this.opts.maxUploads) break;
      }
    }
  }

  // ---------- protocolo de extensão / metadata (magnet) ----------

  _onExtHandshake(peer) {
    if (this.torrent) {
      // informa o tamanho do metadata para quem quiser pedir
      return;
    }
    if (peer.metadataSize > 0) {
      this._ensureMetadataBuffer(peer.metadataSize);
      this._requestMetadata(peer);
    }
  }

  _ensureMetadataBuffer(size) {
    if (!Number.isInteger(size) || size <= 0 || size > 16 * 1024 * 1024) return false;
    if (this.metaSize && this.metaSize !== size) return false;
    if (this.metaBuf && this.metaBuf.length === size) return true;
    this.metaSize = size;
    this.metaPieceCount = Math.ceil(size / METADATA_PIECE_SIZE);
    this.metaBuf = Buffer.alloc(size);
    this.metaHave = new Uint8Array(this.metaPieceCount);
    this.metaGot = 0;
    this.metaRequested.clear();
    return true;
  }

  _requestMetadata(peer) {
    if (!this.metaSize || !this.metaHave || this.torrent) return;
    if (!peer.theirExt.ut_metadata) return;
    const maxOutstanding = 3;
    let outstanding = 0;
    for (const [, p] of this.metaRequested) if (p === peer) outstanding++;
    for (let i = 0; i < this.metaPieceCount && outstanding < maxOutstanding; i++) {
      if (this.metaHave[i] || this.metaRequested.has(i)) continue;
      this.metaRequested.set(i, peer);
      peer.utMetadataRequest(i);
      outstanding++;
    }
  }

  _requestMetadataFromAll() {
    for (const peer of this.peers.values()) {
      if (peer.ready && peer.theirExt.ut_metadata) this._requestMetadata(peer);
    }
  }

  _onExtended(peer, extId, body) {
    // IDs recebidos usam o mapa que NÓS declaramos (peer.extIds), não o do peer.
    if (extId === peer.extIds.ut_metadata) {
      this._onMetadataMessage(peer, body);
    } else if (extId === peer.extIds.ut_pex) {
      this._onPexMessage(peer, body);
    }
  }

  _onMetadataMessage(peer, body) {
    let header;
    let end;
    try {
      ({ value: header, end } = decode(body));
    } catch {
      return peer.destroy('metadata inválida');
    }
    const msgType = Number(header.msg_type);

    if (msgType === 0) {
      this._serveMetadataPiece(peer, Number(header.piece));
      return;
    }
    if (msgType === 2) {
      this.metaRequested.delete(Number(header.piece));
      return;
    }
    if (msgType !== 1) return;

    const piece = Number(header.piece);
    this.metaRequested.delete(piece);
    if (!Number.isInteger(piece) || piece < 0) return;

    if (this.torrent) {
      peer.utMetadataReject(piece);
      return;
    }
    const size = Number(header.total_size) || this.metaSize;
    if (!this._ensureMetadataBuffer(size)) return;
    if (piece >= this.metaPieceCount) {
      peer.utMetadataReject(piece);
      return;
    }

    if (!this.metaHave[piece]) {
      const data = body.subarray(end);
      const start = piece * METADATA_PIECE_SIZE;
      const len = Math.min(data.length, this.metaSize - start);
      data.copy(this.metaBuf, start, 0, len);
      this.metaHave[piece] = 1;
      this.metaGot++;
      this.emit('metadataProgress', { got: this.metaGot, total: this.metaPieceCount });
    }

    if (this.metaGot >= this.metaPieceCount) {
      this._onMetadataComplete();
    } else {
      this._requestMetadata(peer);
      this._requestMetadataFromAll();
    }
  }

  _serveMetadataPiece(peer, piece) {
    if (!this.torrent || !this.torrent.infoBuf || !peer.theirExt.ut_metadata) return;
    const total = this.torrent.infoSize;
    if (!Number.isInteger(piece) || piece < 0 || piece * METADATA_PIECE_SIZE >= total) {
      peer.utMetadataReject(piece);
      return;
    }
    const start = piece * METADATA_PIECE_SIZE;
    const data = this.torrent.infoBuf.subarray(start, Math.min(start + METADATA_PIECE_SIZE, total));
    peer.utMetadataData(piece, total, data);
  }

  _onMetadataComplete() {
    if (this.metadataResolving) return;
    this.metadataResolving = true;
    try {
      const buf = this.metaBuf;
      const torrent = torrentFromMetadata(buf, this.infoHash, this.announce);
      this.log(`Metadata recebida: ${torrent.name}`);
      this.metaBuf = null;
      this.metaHave = null;
      this.metaRequested.clear();
      this.metaGot = 0;
      this.torrent = torrent;
      this.announce = [...new Set([...this.announce, ...(torrent.announce || [])])];
      this._addTrackers(this.announce);
      this._initTorrent(torrent)
        .then(() => {
          this.emit('metadata', torrent);
          this._announceDue();
          this._maybeUnchokeNext();
        })
        .catch((err) => this.log(`Erro ao iniciar torrent: ${err.message}`));
    } catch (err) {
      this.log(`Metadata inválida (${err.message}), tentando novamente`);
      this.metaBuf = null;
      this.metaHave = null;
      this.metaSize = 0;
      this.metaPieceCount = 0;
      this.metaGot = 0;
      this.metaRequested.clear();
    } finally {
      this.metadataResolving = false;
    }
  }

  _onPexMessage(peer, body) {
    const msg = tryDecode(body);
    if (!msg) return;
    for (const field of ['added', 'added6']) {
      const buf = msg[field];
      if (!Buffer.isBuffer(buf)) continue;
      const step = field === 'added6' ? 18 : 6;
      const count = Math.floor(buf.length / step);
      for (let i = 0; i < count; i++) {
        if (step === 6) {
          const host = `${buf[i * 6]}.${buf[i * 6 + 1]}.${buf[i * 6 + 2]}.${buf[i * 6 + 3]}`;
          const port = buf.readUInt16BE(i * 6 + 4);
          this._addCandidate(host, port, 'pex');
        } else {
          const parts = [];
          for (let j = 0; j < 16; j += 2) parts.push(buf.readUInt16BE(i * 18 + j).toString(16));
          this._addCandidate(`[${parts.join(':')}]`, buf.readUInt16BE(i * 18 + 16), 'pex');
        }
      }
    }
  }

  _sendPex() {
    const now = Date.now();
    if (now - (this.lastPexAt || 0) < 60_000) return;
    this.lastPexAt = now;
    const list = [];
    for (const peer of this.peers.values()) {
      if (!peer.ready || peer.incoming) continue;
      const addr = peer.address;
      const idx = addr.lastIndexOf(':');
      if (idx < 1) continue;
      list.push({ host: addr.slice(0, idx), port: Number(addr.slice(idx + 1)) });
      if (list.length >= 50) break;
    }
    for (const peer of this.peers.values()) {
      if (peer.ready && !peer.closed) peer.sendPex(list, []);
    }
  }

  // ---------- ciclo principal ----------

  _tick() {
    if (this.stopped) return;
    const now = Date.now();
    const dt = Math.max(0.001, (now - this.lastTickAt) / 1000);
    this.lastTickAt = now;

    const dDown = this.stats.downloaded - (this.lastDownloaded || 0);
    const dUp = this.stats.uploaded - (this.lastUploaded || 0);
    this.rateDown = dDown / dt;
    this.rateUp = dUp / dt;
    this.rateDownAvg = this.rateDownAvg ? this.rateDownAvg * 0.8 + this.rateDown * 0.2 : this.rateDown;
    this.lastDownloaded = this.stats.downloaded;
    this.lastUploaded = this.stats.uploaded;

    this.history.push(this.rateDown);
    if (this.history.length > 60) this.history.shift();

    for (const peer of this.peers.values()) {
      const inst = dt > 0 ? (peer.downloaded - (peer.lastDl || 0)) / dt : 0;
      const instUp = dt > 0 ? (peer.uploaded - (peer.lastUl || 0)) / dt : 0;
      peer.rate = peer.rate * 0.6 + inst * 0.4;
      peer.uploadRate = peer.uploadRate * 0.6 + instUp * 0.4;
      peer.lastDl = peer.downloaded;
      peer.lastUl = peer.uploaded;

      if (!peer.ready && now - peer.connectedAt > 20_000) {
        peer.destroy('handshake não concluído');
        continue;
      }
      if (peer.ready && now - peer.lastRecv > 180_000) {
        peer.destroy('sem resposta');
        continue;
      }
      this._fillPeer(peer);
    }

    if (this.peers.size < this.opts.maxPeers) this._connectMore();
    else this._rakePeers();

    if (this.picker) {
      const released = this.picker.expire(8_000);
      if (released > 0 && process.env.FT_DEBUG) console.log(`[dbg] ${released} requisições expiradas`);
    }

    this._announceDue();
    this._maybeUnchokeNext();
    this._sendPex();
  }

  left() {
    if (!this.picker || !this.torrent) return 0;
    let left = 0;
    for (let i = 0; i < this.pieceCount; i++) {
      if (!this.picker.has[i]) left += this.picker.pieceSize(i);
    }
    return left;
  }

  _onDownloadComplete() {
    if (this.completed) return;
    this.completed = true;
    this.completedAt = Date.now();
    this.phase = this.opts.seed || this.opts.seedTime > 0 ? 'semeando' : 'concluído';
    const elapsed = (this.completedAt - this.startedAt) / 1000;
    // initialLeft = bytes que ainda faltavam baixar quando esta sessão começou
    const sessionBytes = this.initialLeft ?? this.torrent?.totalLength ?? 0;
    this.emit('complete', {
      elapsed,
      size: this.torrent?.totalLength || 0,
      sessionBytes,
      avgRate: elapsed > 0 ? sessionBytes / elapsed : 0,
    });
    if (this.opts.seedTime > 0) {
      this.log(`Semeando por ${this.opts.seedTime}s...`);
      setTimeout(() => this.stop(), this.opts.seedTime * 1000).unref?.();
    }
  }

  snapshot() {
    const total = this.torrent?.totalLength || 0;
    const left = this.left();
    const done = Math.max(0, total - left);
    const elapsed = (Date.now() - this.startedAt) / 1000;
    const peers = [...this.peers.values()]
      .filter((p) => p.ready)
      .sort((a, b) => b.rate + b.uploadRate - (a.rate + a.uploadRate));
    const eta = this.rateDown > 1 ? left / this.rateDown : Infinity;
    return {
      phase: this.phase,
      name: this.name,
      infoHash: this.infoHash ? this.infoHash.toString('hex') : '',
      total,
      left,
      downloaded: done,
      uploaded: this.stats.uploaded,
      rateDown: this.rateDown,
      rateUp: this.rateUp,
      rateDownAvg: this.rateDownAvg,
      elapsed,
      eta,
      pieceCount: this.pieceCount,
      piecesDone: this.picker ? this.pieceCount - this.picker.remaining : 0,
      pendingBlocks: this.picker ? this.picker.inflightBlocks : 0,
      activePieces: this.picker ? this.picker.active : 0,
      hashFails: this.stats.hashFails,
      verifying: this.verifyState,
      metadata: this.metaPieceCount ? { got: this.metaGot, total: this.metaPieceCount } : null,
      complete: this.completed,
      progress: total > 0 ? done / total : 0,
      peersConnected: peers.length,
      peersKnown: this.candidates.size + this.peers.size,
      dhtNodes: this.dht ? this.dht.size : 0,
      trackers: [...this.trackerStates.entries()].map(([url, st]) => ({
        url,
        peers: st.peers,
        errors: st.errors,
        interval: st.interval,
        nextAt: st.nextAt,
      })),
      peers: peers.slice(0, 10).map((p) => ({
        address: p.address,
        rate: p.rate,
        uploadRate: p.uploadRate,
        progress: this.pieceCount ? p.countPieces() / this.pieceCount : 0,
        choked: p.choked,
        interested: p.interested,
        client: p.client,
        incoming: p.incoming,
      })),
      files: (this.torrent?.files || []).map((f) => ({ path: f.path, length: f.length })),
      downSpeedHistory: this.history,
      source: this.source,
      listenPort: this.listenPort,
      webUrl: this.webUrl || '',
      logs: this.logs.slice(-4),
    };
  }

  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.running = false;
    clearInterval(this.timer);
    clearInterval(this.dhtTimer);

    for (const [url, st] of this.trackerStates) {
      st.nextAt = 0;
      try {
        const fn = isUdpTracker(url) ? announceUdp : announceHttp;
        fn(url, {
          infoHash: this.infoHash,
          peerId: this.peerId,
          port: this.listenPort || 6881,
          uploaded: Math.floor(this.stats.uploaded),
          downloaded: Math.floor(this.stats.downloaded),
          left: Math.max(0, Math.floor(this.left())),
          numwant: 0,
          event: 'stopped',
          key: this.key,
        }).catch(() => {});
      } catch {}
    }

    for (const peer of this.peers.values()) peer.destroy('encerrando');
    this.peers.clear();
    this.unchoked.clear();
    if (this.dht) this.dht.stop();
    if (this.server) {
      try {
        this.server.close();
      } catch {}
    }
    if (this.storage) await this.storage.close().catch(() => {});
    this.emit('stopped');
  }
}
