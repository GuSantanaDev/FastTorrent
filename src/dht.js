import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import { createHash, randomBytes } from 'node:crypto';
import { encode, tryDecode } from './bencode.js';

const BOOTSTRAP = [
  ['router.bittorrent.com', 6881],
  ['router.utorrent.com', 6881],
  ['dht.transmissionbt.com', 6881],
  ['dht.libtorrent.org', 25401],
  ['dht.aelitis.com', 6881],
  ['router.bitcomet.com', 6881],
  ['dht.leechbyte.net', 6881],
];

function parseNodes(buf) {
  const out = [];
  if (!Buffer.isBuffer(buf)) return out;
  for (let i = 0; i + 26 <= buf.length; i += 26) {
    const id = Buffer.from(buf.subarray(i, i + 20));
    const host = `${buf[i + 20]}.${buf[i + 21]}.${buf[i + 22]}.${buf[i + 23]}`;
    const port = buf.readUInt16BE(i + 24);
    if (port > 0) out.push({ id, host, port });
  }
  return out;
}

function parseValues(values) {
  const out = [];
  if (!Array.isArray(values)) return out;
  for (const v of values) {
    if (!Buffer.isBuffer(v) || v.length < 6) continue;
    const host = `${v[0]}.${v[1]}.${v[2]}.${v[3]}`;
    const port = v.readUInt16BE(4);
    if (port > 0) out.push({ host, port });
  }
  return out;
}

/**
 * Nó DHT (Kademlia / BEP 5) simplificado, focado em descoberta rápida de peers.
 * Responde consultas (bom cidadão) e faz lookups iterativos.
 */
export class DHT extends EventEmitter {
  constructor() {
    super();
    this.socket = dgram.createSocket('udp4');
    this.id = randomBytes(20);
    this.vid = BigInt(`0x${this.id.toString('hex')}`);
    this.nodes = new Map();
    this.pending = new Map();
    this.tx = 0;
    this.tokens = new Map();
    this.secret = randomBytes(16);
    this.infoHash = null;
    this.announcePort = 0;
    this.port = 0;
    this.queries = 0;
    this.responses = 0;
    this.socket.on('message', (msg, rinfo) => this._onMessage(msg, rinfo));
    this.socket.on('error', () => {});
  }

  async start() {
    await new Promise((resolve, reject) => {
      const onErr = (err) => reject(err);
      this.socket.once('error', onErr);
      this.socket.bind(0, () => {
        this.socket.off('error', onErr);
        resolve();
      });
    });
    this.port = this.socket.address().port;
    for (const [host, port] of BOOTSTRAP) {
      this._send(host, port, 'find_node', { target: randomBytes(20) });
    }
    // procura nós próximos para popular a tabela
    setTimeout(() => {
      for (const n of this.closest(this.vid, 16)) {
        this._send(n.host, n.port, 'find_node', { target: randomBytes(20) });
      }
    }, 1500).unref?.();
  }

  _send(host, port, q, args) {
    return new Promise((resolve) => {
      const t = String(++this.tx);
      const msg = encode({
        t: Buffer.from(t, 'latin1'),
        y: 'q',
        q,
        a: { id: this.id, ...args },
      });
      const timer = setTimeout(() => {
        this.pending.delete(t);
        resolve(null);
      }, 2500);
      this.pending.set(t, { resolve, timer });
      this.queries++;
      try {
        this.socket.send(msg, port, host, (err) => {
          if (err) {
            clearTimeout(timer);
            this.pending.delete(t);
            resolve(null);
          }
        });
      } catch {
        clearTimeout(timer);
        this.pending.delete(t);
        resolve(null);
      }
    });
  }

  _addNode(id, host, port) {
    if (!Buffer.isBuffer(id) || id.length !== 20) return false;
    if (!host || !port || port < 1 || port > 65535) return false;
    if (id.equals(this.id)) return false;
    if (host.startsWith('0.') || host.startsWith('127.')) return false;
    const key = id.toString('hex');
    const existing = this.nodes.get(key);
    if (existing) {
      existing.lastSeen = Date.now();
      return false;
    }
    if (this.nodes.size >= 4000) {
      // descarta o nó mais antigo
      let oldestKey = null;
      let oldest = Infinity;
      for (const [k, n] of this.nodes) {
        if (n.lastSeen < oldest) {
          oldest = n.lastSeen;
          oldestKey = k;
        }
      }
      if (oldestKey) this.nodes.delete(oldestKey);
    }
    this.nodes.set(key, {
      id,
      vid: BigInt(`0x${key}`),
      host,
      port,
      lastSeen: Date.now(),
    });
    return true;
  }

  closest(target, count) {
    const arr = [];
    for (const n of this.nodes.values()) {
      arr.push({ n, d: n.vid ^ target });
    }
    arr.sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : 0));
    return arr.slice(0, count).map((x) => x.n);
  }

  _token(ip) {
    return createHash('sha1').update(this.secret).update(ip).digest().subarray(0, 8);
  }

  _onMessage(buf, rinfo) {
    const msg = tryDecode(buf);
    if (!msg || typeof msg !== 'object') return;
    const host = rinfo.address;
    const type = Buffer.isBuffer(msg.y) ? msg.y.toString('latin1') : String(msg.y || '');
    const query = Buffer.isBuffer(msg.q) ? msg.q.toString('latin1') : String(msg.q || '');

    if (type === 'r' && msg.r) {
      this.responses++;
      const t = msg.t ? msg.t.toString('latin1') : null;
      if (t && this.pending.has(t)) {
        const p = this.pending.get(t);
        this.pending.delete(t);
        clearTimeout(p.timer);
        p.resolve(msg.r);
      }
      if (msg.r.id) this._addNode(msg.r.id, host, rinfo.port);
      return;
    }

    if (type === 'q' && query) {
      const q = query;
      const args = msg.a || {};
      if (args.id) this._addNode(args.id, host, rinfo.port);
      const reply = { id: this.id };
      if (q === 'ping') {
        // só responde
      } else if (q === 'find_node') {
        reply.nodes = this._compactNodes(this.closest(this.vid, 8));
      } else if (q === 'get_peers') {
        reply.token = this._token(host);
        reply.nodes = this._compactNodes(this.closest(this.vid, 8));
      } else if (q === 'announce_peer') {
        const token = args.token;
        if (Buffer.isBuffer(token) && token.equals(this._token(host))) {
          reply.id = this.id;
        } else {
          this._error(msg.t, host, rinfo.port, 203, 'bad token');
          return;
        }
      } else {
        this._error(msg.t, host, rinfo.port, 204, 'method unknown');
        return;
      }
      this._reply(msg.t, host, rinfo.port, reply);
    }
  }

  _reply(t, host, port, r) {
    if (!t) return;
    const out = encode({ t, y: 'r', r });
    try {
      this.socket.send(out, port, host);
    } catch {}
  }

  _error(t, host, port, code, message) {
    if (!t) return;
    const out = encode({ t, y: 'e', e: [code, message] });
    try {
      this.socket.send(out, port, host);
    } catch {}
  }

  _compactNodes(nodes) {
    const buf = Buffer.alloc(nodes.length * 26);
    nodes.forEach((n, i) => {
      n.id.copy(buf, i * 26);
      const parts = n.host.split('.').map(Number);
      if (parts.length !== 4) return;
      buf[i * 26 + 20] = parts[0] & 0xff;
      buf[i * 26 + 21] = parts[1] & 0xff;
      buf[i * 26 + 22] = parts[2] & 0xff;
      buf[i * 26 + 23] = parts[3] & 0xff;
      buf.writeUInt16BE(n.port, i * 26 + 24);
    });
    return buf;
  }

  /** Lookup iterativo: descobre peers e anuncia nossa presença. */
  async lookup(infoHash, { announce = true } = {}) {
    this.infoHash = Buffer.from(infoHash);
    const target = BigInt(`0x${infoHash.toString('hex')}`);
    // garante que a tabela tem nós antes de começar (bootstrap síncrono)
    if (this.nodes.size < 8) {
      await Promise.allSettled(
        BOOTSTRAP.map(([host, port]) => this._send(host, port, 'find_node', { target: randomBytes(20) }))
      );
    }
    const queried = new Set();
    const peers = new Map();
    let idleRounds = 0;

    for (let round = 0; round < 10; round++) {
      const nodes = this.closest(target, 48).filter((n) => !queried.has(`${n.host}:${n.port}`));
      if (!nodes.length) break;
      const batch = nodes.slice(0, 16);
      let discovered = 0;

      const results = await Promise.all(
        batch.map(async (n) => {
          queried.add(`${n.host}:${n.port}`);
          const r = await this._send(n.host, n.port, 'get_peers', { info_hash: infoHash });
          return { n, r };
        })
      );

      for (const { n, r } of results) {
        if (!r) continue;
        if (r.nodes) {
          for (const nd of parseNodes(r.nodes)) {
            if (this._addNode(nd.id, nd.host, nd.port)) discovered++;
          }
        }
        if (r.values) {
          for (const p of parseValues(r.values)) {
            const key = `${p.host}:${p.port}`;
            if (!peers.has(key)) {
              peers.set(key, p);
              this.emit('peer', p);
            }
          }
        }
        if (Buffer.isBuffer(r.token)) this.tokens.set(n.id.toString('hex'), Buffer.from(r.token));
        if (Buffer.isBuffer(r.id)) this._addNode(r.id, n.host, n.port);
      }

      this.emit('progress', { round, nodes: this.nodes.size, peers: peers.size });
      if (discovered === 0) idleRounds++;
      else idleRounds = 0;
      if (idleRounds >= 3) break;
    }

    if (announce) {
      const candidates = this.closest(target, 24).filter((n) => this.tokens.has(n.id.toString('hex')));
      for (const n of candidates.slice(0, 8)) {
        this._send(n.host, n.port, 'announce_peer', {
          info_hash: infoHash,
          port: this.announcePort || 6881,
          token: this.tokens.get(n.id.toString('hex')),
          implied_port: 0,
        }).catch(() => {});
      }
    }

    return [...peers.values()];
  }

  get size() {
    return this.nodes.size;
  }

  stop() {
    for (const [, p] of this.pending) clearTimeout(p.timer);
    this.pending.clear();
    try {
      this.socket.close();
    } catch {}
  }
}
