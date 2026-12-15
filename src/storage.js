import { open, mkdir, stat } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';

function isInside(root, target) {
  const r = resolve(root);
  const t = resolve(target);
  return t === r || t.startsWith(r + sep);
}

/**
 * Armazenamento em disco com escrita posicionada (sparse files no NTFS/ext4).
 * Mantém um handle por arquivo e faz leitura/escrita atravessando arquivos.
 */
export class Storage {
  constructor({ outDir, files, pieceLength }) {
    this.outDir = resolve(outDir);
    this.files = files.map((f) => ({ ...f }));
    this.pieceLength = pieceLength;
    this.handles = new Map(); // path -> { promise }
    this.info = new Map(); // path -> { exists, size }
    this.writable = this.files.filter((f) => f.length > 0);
    this.bytesFromDisk = 0;
    this.bytesToDisk = 0;
    for (const f of this.files) {
      const full = this.fullPath(f.path);
      if (!isInside(this.outDir, full)) throw new Error(`caminho inseguro no torrent: ${f.path}`);
    }
  }

  fullPath(relPath) {
    return resolve(this.outDir, relPath);
  }

  async prepare() {
    await mkdir(this.outDir, { recursive: true });
    for (const f of this.files) {
      const full = this.fullPath(f.path);
      await mkdir(dirname(full), { recursive: true });
      let exists = false;
      let size = 0;
      try {
        const s = await stat(full);
        exists = s.isFile();
        size = s.size;
      } catch {
        exists = false;
      }
      this.info.set(f.path, { exists, size });
      if (!exists) {
        // cria o arquivo vazio imediatamente (estrutura visível para o usuário)
        try {
          const fh = await open(full, 'a');
          await fh.close();
        } catch {}
      }
    }
  }

  async openFile(file) {
    const cached = this.handles.get(file.path);
    if (cached) return cached.promise;
    const promise = (async () => {
      const full = this.fullPath(file.path);
      await mkdir(dirname(full), { recursive: true });
      try {
        return await open(full, 'r+');
      } catch (err) {
        if (err.code === 'ENOENT') return open(full, 'w+');
        throw err;
      }
    })();
    this.handles.set(file.path, { promise });
    try {
      return await promise;
    } catch (err) {
      this.handles.delete(file.path);
      throw err;
    }
  }

  findFile(offset) {
    let lo = 0;
    let hi = this.writable.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const f = this.writable[mid];
      if (offset < f.offset) hi = mid - 1;
      else if (offset >= f.offset + f.length) lo = mid + 1;
      else return f;
    }
    return null;
  }

  async writeRange(offset, buf) {
    let written = 0;
    let pos = offset;
    while (written < buf.length) {
      const file = this.findFile(pos);
      if (!file) throw new Error(`escrita fora dos limites (offset ${pos})`);
      const local = pos - file.offset;
      const len = Math.min(buf.length - written, file.length - local);
      if (len <= 0) throw new Error('escrita inválida');
      const fh = await this.openFile(file);
      await fh.write(buf, written, len, local);
      written += len;
      pos += len;
      this.bytesToDisk += len;
    }
  }

  async readRange(offset, length) {
    const out = Buffer.allocUnsafe(length);
    let filled = 0;
    let pos = offset;
    while (filled < length) {
      const file = this.findFile(pos);
      if (!file) {
        out.fill(0, filled);
        break;
      }
      const local = pos - file.offset;
      const len = Math.min(length - filled, file.length - local);
      const fh = await this.openFile(file);
      try {
        const { bytesRead } = await fh.read(out, filled, len, local);
        if (bytesRead < len) out.fill(0, filled + bytesRead, filled + len);
      } catch {
        out.fill(0, filled, filled + len);
      }
      filled += len;
      pos += len;
      this.bytesFromDisk += len;
    }
    return out;
  }

  writePiece(index, buf) {
    return this.writeRange(index * this.pieceLength, buf);
  }

  readPiece(index, length) {
    return this.readRange(index * this.pieceLength, length);
  }

  /** Mapa de bytes já existentes em disco (para retomada de downloads). */
  availableRanges() {
    const ranges = [];
    for (const f of this.files) {
      if (f.length <= 0) continue;
      const info = this.info.get(f.path);
      if (!info || !info.exists || info.size <= 0) continue;
      const end = f.offset + Math.min(f.length, info.size);
      const last = ranges[ranges.length - 1];
      if (last && last[1] === f.offset) last[1] = end;
      else ranges.push([f.offset, end]);
    }
    return ranges;
  }

  hasFullData() {
    return this.availableRanges().length > 0;
  }

  async close() {
    for (const [, entry] of this.handles) {
      try {
        const fh = await entry.promise;
        await fh.close();
      } catch {}
    }
    this.handles.clear();
  }
}
