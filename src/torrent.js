import { createHash } from 'node:crypto';
import { decode } from './bencode.js';

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** Sanitiza um segmento de caminho vindo do torrent (evita path traversal). */
export function sanitizeSegment(seg) {
  let s = String(seg)
    .replace(/[\u0000-\u001f<>:"|?*]/g, '_') // caracteres proibidos no Windows
    .replace(/[\\/]+/g, '_')
    .replace(/^\.+$/, '_')
    .replace(/[. ]+$/g, '') // Windows não aceita ponto/espaço no fim
    .trim();
  if (!s) s = '_';
  if (WINDOWS_RESERVED.test(s)) s = `_${s}`;
  return s.slice(0, 160);
}

/** Sanitiza um caminho relativo completo (segmentos unidos por "/"). */
export function sanitizePath(pathStr) {
  return String(pathStr)
    .split(/[\\/]+/)
    .filter((p) => p && p !== '.' && p !== '..')
    .map(sanitizeSegment)
    .join('/');
}

/** Localiza no buffer original os bytes exatos do dicionário "info" (para o info_hash). */
export function findInfoSpan(buf) {
  if (buf[0] !== 0x64) throw new Error('arquivo .torrent inválido (raiz não é dicionário)');
  let i = 1;
  while (i < buf.length) {
    if (buf[i] === 0x65) break;
    const key = decode(buf, i);
    const valueStart = key.end;
    const value = decode(buf, valueStart);
    if (key.value.toString('utf8') === 'info') {
      return { start: valueStart, end: value.end };
    }
    i = value.end;
  }
  throw new Error('arquivo .torrent inválido (sem "info")');
}

function readName(info) {
  const utf8 = info['name.utf-8'];
  const raw = Buffer.isBuffer(utf8) ? utf8 : info.name;
  if (!Buffer.isBuffer(raw)) return '';
  return raw.toString('utf8');
}

function asList(v) {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

/** Monta a estrutura interna do torrent a partir do dicionário info (decodificado). */
export function buildFromInfo(infoBuf, infoHash, root = null) {
  const info = (root && root.info) || decode(infoBuf).value;
  if (!Buffer.isBuffer(info.pieces)) throw new Error('torrent inválido: campo "pieces" ausente');

  const pieceLength = Number(info['piece length']);
  if (!Number.isFinite(pieceLength) || pieceLength <= 0) throw new Error('torrent inválido: "piece length"');
  if (info.pieces.length % 20 !== 0) throw new Error('torrent inválido: hashes de peça corrompidos');

  let name = readName(info);
  if (!name) name = infoHash.toString('hex').slice(0, 16);
  name = sanitizePath(name) || infoHash.toString('hex').slice(0, 16);

  const files = [];
  let totalLength = 0;

  if (Array.isArray(info.files) && info.files.length > 0) {
    for (const f of info.files) {
      const rawPath = Buffer.isBuffer(f['path.utf-8']) || Array.isArray(f['path.utf-8']) ? f['path.utf-8'] : f.path;
      const segments = asList(rawPath).map((s) => (Buffer.isBuffer(s) ? s.toString('utf8') : String(s)));
      const rel = sanitizePath(segments.join('/'));
      const length = Number(f.length);
      if (!Number.isFinite(length) || length < 0) throw new Error('torrent inválido: tamanho de arquivo');
      files.push({ path: `${name}/${rel || '_'}`, length, offset: totalLength });
      totalLength += length;
    }
  } else {
    const length = Number(info.length);
    if (!Number.isFinite(length) || length < 0) throw new Error('torrent inválido: campo "length"');
    files.push({ path: name, length, offset: 0 });
    totalLength = length;
  }

  // Remove colisões de caminho (torrents malformados) mantendo offsets coerentes
  const seen = new Map();
  for (const f of files) {
    if (seen.has(f.path)) {
      const n = seen.get(f.path) + 1;
      seen.set(f.path, n);
      const dot = f.path.lastIndexOf('.');
      f.path = dot > 0 ? `${f.path.slice(0, dot)} (${n})${f.path.slice(dot)}` : `${f.path} (${n})`;
    } else {
      seen.set(f.path, 0);
    }
  }

  const pieceCount = info.pieces.length / 20;
  const expectedCount = Math.ceil(totalLength / pieceLength);
  // Alguns torrents trazem hashes extras; usa o menor valor consistente
  const usablePieces = Math.min(pieceCount, Math.max(expectedCount, 1));

  const announceList = [];
  if (Array.isArray(root?.['announce-list'])) {
    for (const tier of root['announce-list']) {
      for (const u of asList(tier)) announceList.push(u.toString('utf8'));
    }
  }

  return {
    infoHash: Buffer.from(infoHash),
    infoBuf: Buffer.from(infoBuf),
    infoSize: infoBuf.length,
    name,
    pieceLength,
    pieceCount: usablePieces,
    pieces: Buffer.from(info.pieces.subarray(0, usablePieces * 20)),
    totalLength,
    files,
    private: Boolean(info.private),
    announce: [...new Set([...asList(root?.announce).map((u) => u.toString('utf8')), ...announceList].filter(Boolean))],
    urlList: asList(root?.['url-list']).map((u) => u.toString('utf8')).filter(Boolean),
    comment: Buffer.isBuffer(root?.comment) ? root.comment.toString('utf8') : '',
    createdBy: Buffer.isBuffer(root?.['created by']) ? root['created by'].toString('utf8') : '',
    source: 'torrent',
  };
}

/** Lê um arquivo .torrent completo (Buffer). */
export function parseTorrent(buf) {
  const span = findInfoSpan(buf);
  const infoHash = createHash('sha1').update(buf.subarray(span.start, span.end)).digest();
  const root = decode(buf).value;
  return buildFromInfo(buf.subarray(span.start, span.end), infoHash, root);
}

/** Monta o torrent a partir do metadata obtido via ut_metadata (magnet). */
export function torrentFromMetadata(metaBuf, infoHash, trackers = []) {
  // O metadata do BEP 9 é exatamente o dicionário "info" (sem o dicionário raiz)
  const realHash = createHash('sha1').update(metaBuf).digest();
  if (!realHash.equals(infoHash)) throw new Error('metadata não corresponde ao info_hash');
  const torrent = buildFromInfo(metaBuf, infoHash);
  torrent.announce = [...new Set([...(torrent.announce || []), ...trackers])];
  torrent.source = 'magnet';
  return torrent;
}
