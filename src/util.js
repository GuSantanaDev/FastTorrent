import { randomBytes } from 'node:crypto';

export function humanBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let v = n;
  let i = -1;
  do {
    v /= 1024;
    i++;
  } while (v >= 1024 && i < units.length - 1);
  const fixed = v >= 100 ? 1 : v >= 10 ? 1 : 2;
  return `${v.toFixed(fixed)} ${units[i]}`;
}

export function humanRate(n) {
  return `${humanBytes(n)}/s`;
}

export function humanTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '--:--';
  if (sec > 99 * 3600) return '99h+';
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  if (h > 0) return `${h}h${String(m).padStart(2, '0')}m`;
  if (m > 0) return `${m}m${String(ss).padStart(2, '0')}s`;
  return `${ss}s`;
}

// Percent-encoding binário (usado para info_hash / peer_id em trackers HTTP)
export function escapeBytes(buf) {
  let out = '';
  for (const b of buf) out += `%${b.toString(16).toUpperCase().padStart(2, '0')}`;
  return out;
}

export function randomPeerId() {
  // -FT0100- + 12 bytes aleatórios = 20 bytes
  return Buffer.concat([Buffer.from('-FT0100-'), randomBytes(12)]);
}

export function randomBytesBuf(n) {
  return randomBytes(n);
}

export function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

export function stripAnsi(str) {
  return str.replace(/\x1b\[[0-9;]*m/g, '');
}

export function padEndVisible(str, width) {
  const len = stripAnsi(str).length;
  return len >= width ? str : str + ' '.repeat(width - len);
}

export function truncateVisible(str, width) {
  const plain = stripAnsi(str);
  if (plain.length <= width) return str;
  return plain.slice(0, Math.max(0, width - 1)) + '…';
}

export function nowIso() {
  return new Date().toISOString();
}
