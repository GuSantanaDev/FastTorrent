// Parser de links magnet (BEP 9 / BEP 53)

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Decode(str) {
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of str.toUpperCase().replace(/=+$/, '')) {
    const idx = BASE32.indexOf(ch);
    if (idx === -1) throw new Error('base32 inválido');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >>> bits) & 0xff);
    }
  }
  return Buffer.from(out);
}

export function parseMagnet(link) {
  if (typeof link !== 'string' || !/^magnet:\?/i.test(link.trim())) {
    throw new Error('link magnet inválido');
  }
  const query = link.trim().slice(link.indexOf('?') + 1);
  const params = new URLSearchParams(query);

  let infoHash = null;
  for (const xt of params.getAll('xt')) {
    const m = /^urn:btih:([a-z0-9]+)$/i.exec(xt);
    if (!m) continue;
    const raw = m[1];
    if (/^[a-f0-9]{40}$/i.test(raw)) {
      infoHash = Buffer.from(raw, 'hex');
    } else if (/^[a-z2-7]{32}$/i.test(raw)) {
      infoHash = base32Decode(raw);
    }
    if (infoHash) break;
  }

  if (!infoHash || infoHash.length !== 20) {
    const v2 = params.getAll('xt').find((x) => x.startsWith('urn:btmh:'));
    if (v2) throw new Error('torrents BitTorrent v2 (btmh) ainda não são suportados');
    throw new Error('magnet sem info_hash (urn:btih) válido');
  }

  const trackers = [...new Set(params.getAll('tr').map((t) => t.trim()).filter(Boolean))];
  const name = params.get('dn') || '';

  if (infoHash.length !== 20) throw new Error('info_hash inválido');

  return { infoHash, trackers, name, raw: link };
}
