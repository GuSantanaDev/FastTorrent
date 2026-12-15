import dgram from 'node:dgram';
import { randomBytes } from 'node:crypto';
import { decode } from './bencode.js';
import { escapeBytes } from './util.js';

const UDP_PROTOCOL_ID = 0x41727101980n;
const UDP_ACTIONS = { CONNECT: 0, ANNOUNCE: 1, SCRAPE: 2, ERROR: 3 };

/** Converte "IP:porta" em {host, port}. */
export function splitAddr(addr) {
  if (typeof addr !== 'string') return null;
  const idx = addr.lastIndexOf(':');
  if (idx < 1) return null;
  const host = addr.slice(0, idx).replace(/^\[|\]$/g, '');
  const port = Number(addr.slice(idx + 1));
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host, port };
}

function parseCompact(buf) {
  const out = [];
  if (!Buffer.isBuffer(buf)) return out;
  for (let i = 0; i + 6 <= buf.length; i += 6) {
    const ip = `${buf[i]}.${buf[i + 1]}.${buf[i + 2]}.${buf[i + 3]}`;
    const port = buf.readUInt16BE(i + 4);
    if (port > 0) out.push({ host: ip, port });
  }
  return out;
}

function parseCompact6(buf) {
  const out = [];
  if (!Buffer.isBuffer(buf)) return out;
  for (let i = 0; i + 18 <= buf.length; i += 18) {
    const parts = [];
    for (let j = 0; j < 16; j += 2) parts.push(buf.readUInt16BE(i + j).toString(16));
    const port = buf.readUInt16BE(i + 16);
    if (port > 0) out.push({ host: `[${parts.join(':')}]`, port });
  }
  return out;
}

function parsePeerList(res) {
  const peers = [];
  if (Buffer.isBuffer(res.peers)) {
    peers.push(...parseCompact(res.peers));
  } else if (Array.isArray(res.peers)) {
    for (const p of res.peers) {
      if (!p || !Buffer.isBuffer(p.ip)) continue;
      const port = Number(p.port);
      if (port > 0) peers.push({ host: p.ip.toString('utf8'), port });
    }
  }
  peers.push(...parseCompact6(res.peers6));
  return peers;
}

function announceQuery({ infoHash, peerId, port, uploaded, downloaded, left, numwant, event, key }) {
  const parts = [
    `info_hash=${escapeBytes(infoHash)}`,
    `peer_id=${escapeBytes(peerId)}`,
    `port=${port}`,
    `uploaded=${uploaded}`,
    `downloaded=${downloaded}`,
    `left=${left}`,
    'compact=1',
    `numwant=${numwant}`,
    `key=${key.toString('hex').slice(0, 8)}`,
  ];
  if (event) parts.push(`event=${event}`);
  return parts.join('&');
}

/** Anúncio em tracker HTTP/HTTPS. */
export async function announceHttp(url, opts, timeoutMs = 15000) {
  const glue = url.includes('?') ? '&' : '?';
  const full = url + glue + announceQuery(opts);
  const res = await fetch(full, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'user-agent': 'FastTorrent/1.0', accept: '*/*' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const body = decode(buf).value;
  if (body['failure reason']) {
    throw new Error(body['failure reason'].toString('utf8'));
  }
  return {
    peers: parsePeerList(body),
    interval: Number(body.interval) || 1800,
    complete: Number(body.complete) || 0,
    incomplete: Number(body.incomplete) || 0,
  };
}

function udpRequest(socket, host, port, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    let done = false;
    const onMessage = (msg, rinfo) => {
      if (done) return;
      if (rinfo.port !== port) return;
      done = true;
      cleanup();
      resolve(msg);
    };
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      cleanup();
      reject(new Error('timeout UDP'));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('message', onMessage);
    };
    socket.on('message', onMessage);
    socket.send(payload, port, host, (err) => {
      if (err && !done) {
        done = true;
        cleanup();
        reject(err);
      }
    });
  });
}

/** Anúncio em tracker UDP (BEP 15). */
export async function announceUdp(url, opts, timeoutMs = 8000) {
  const u = new URL(url);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const port = Number(u.port || 80);
  const socket = dgram.createSocket('udp4');
  socket.on('error', () => {});

  try {
    // 1) connect
    const connectTx = randomBytes(4).readUInt32BE(0);
    const connectReq = Buffer.alloc(16);
    connectReq.writeBigUInt64BE(UDP_PROTOCOL_ID, 0);
    connectReq.writeUInt32BE(UDP_ACTIONS.CONNECT, 8);
    connectReq.writeUInt32BE(connectTx, 12);

    const connectRes = await udpRequest(socket, host, port, connectReq, timeoutMs);
    if (connectRes.length < 16) throw new Error('resposta UDP curta');
    const action = connectRes.readUInt32BE(0);
    const tx = connectRes.readUInt32BE(4);
    if (action === UDP_ACTIONS.ERROR) {
      throw new Error(connectRes.toString('utf8', 8));
    }
    if (action !== UDP_ACTIONS.CONNECT || tx !== connectTx) throw new Error('connect UDP inválido');
    const connectionId = connectRes.readBigUInt64BE(8);

    // 2) announce
    const announceTx = randomBytes(4).readUInt32BE(0);
    const req = Buffer.alloc(98);
    req.writeBigUInt64BE(connectionId, 0);
    req.writeUInt32BE(UDP_ACTIONS.ANNOUNCE, 8);
    req.writeUInt32BE(announceTx, 12);
    opts.infoHash.copy(req, 16);
    opts.peerId.copy(req, 36);
    req.writeBigUInt64BE(BigInt(opts.downloaded), 56);
    req.writeBigUInt64BE(BigInt(opts.left), 64);
    req.writeBigUInt64BE(BigInt(opts.uploaded), 72);
    const eventMap = { started: 2, stopped: 3, completed: 1 };
    req.writeUInt32BE(eventMap[opts.event] || 0, 80);
    req.writeUInt32BE(0, 84); // IP (0 = automático)
    const key = Buffer.from(opts.key.toString('hex').slice(0, 8), 'hex');
    key.copy(req, 88, 0, 4);
    req.writeInt32BE(opts.numwant ?? -1, 92);
    req.writeUInt16BE(opts.port, 96);

    const res = await udpRequest(socket, host, port, req, timeoutMs);
    if (res.length < 8) throw new Error('resposta UDP curta');
    const raction = res.readUInt32BE(0);
    const rtx = res.readUInt32BE(4);
    if (raction === UDP_ACTIONS.ERROR) throw new Error(res.toString('utf8', 8));
    if (raction !== UDP_ACTIONS.ANNOUNCE || rtx !== announceTx) throw new Error('announce UDP inválido');

    return {
      peers: parseCompact(res.subarray(20)),
      interval: res.length >= 12 ? res.readUInt32BE(8) : 1800,
      complete: res.length >= 16 ? res.readUInt32BE(12) : 0,
      incomplete: res.length >= 20 ? res.readUInt32BE(16) : 0,
    };
  } finally {
    try {
      socket.close();
    } catch {}
  }
}

export function isUdpTracker(url) {
  return /^udp:/i.test(url);
}

export function isHttpTracker(url) {
  return /^https?:/i.test(url);
}
