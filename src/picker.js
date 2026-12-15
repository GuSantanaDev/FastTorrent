import { BLOCK_SIZE } from './constants.js';

/**
 * Seletor de peças: rarest-first + limite de peças ativas + modo endgame.
 * Mantém estado por bloco (recebido / requisitado) para não pedir duas vezes
 * (exceto no endgame, onde duplicamos requisições para fechar as últimas peças).
 */
export class Picker {
  constructor({ pieceCount, pieceLength, totalLength, has, blockSize = BLOCK_SIZE }) {
    this.pieceCount = pieceCount;
    this.pieceLength = pieceLength;
    this.totalLength = totalLength;
    this.blockSize = blockSize;
    this.has = has;
    this.remaining = 0;
    for (let i = 0; i < pieceCount; i++) if (!has[i]) this.remaining++;

    this.availability = new Uint16Array(pieceCount);
    this.states = new Map();
    this.activePieces = 0;
    this.activeLimit = 96;

    this.candidates = [];
    this.candidatesDirty = true;
    this.lastRebuild = 0;

    this.dupes = new Map(); // key -> Peer[] (endgame)
    this.hashFailures = 0;
  }

  pieceSize(index) {
    if (index === this.pieceCount - 1) return this.totalLength - index * this.pieceLength;
    return this.pieceLength;
  }

  blocksIn(index) {
    return Math.ceil(this.pieceSize(index) / this.blockSize);
  }

  blockLen(index, block) {
    return Math.min(this.blockSize, this.pieceSize(index) - block * this.blockSize);
  }

  _state(index) {
    let st = this.states.get(index);
    if (!st) {
      const blocks = this.blocksIn(index);
      st = {
        blocks,
        have: new Uint8Array(blocks),
        req: new Array(blocks).fill(null),
        requestedAt: new Array(blocks).fill(0),
        assigned: 0,
        got: 0,
        buf: null,
        contributors: new Set(),
      };
      this.states.set(index, st);
      this.activePieces++;
    }
    return st;
  }

  addPeer(peer) {
    if (!peer.pieces) return;
    const counted = peer.pickerCounted || new Uint8Array(this.pieceCount);
    peer.pickerCounted = counted;
    for (let i = 0; i < this.pieceCount; i++) {
      if (peer.pieces[i] && !this.has[i] && !counted[i]) {
        counted[i] = 1;
        this.availability[i]++;
      }
    }
    this.candidatesDirty = true;
  }

  startCountingPiece(peer, index) {
    if (!peer.pickerCounted) peer.pickerCounted = new Uint8Array(this.pieceCount);
    if (index < 0 || index >= this.pieceCount) return;
    if (this.has[index] || peer.pickerCounted[index]) return;
    peer.pickerCounted[index] = 1;
    this.availability[index]++;
    this.candidatesDirty = true;
  }

  removePeer(peer) {
    const counted = peer.pickerCounted;
    if (counted) {
      for (let i = 0; i < this.pieceCount; i++) {
        if (counted[i]) {
          counted[i] = 0;
          this.availability[i] = Math.max(0, this.availability[i] - 1);
        }
      }
    }
    this.releasePending(peer);
    this.candidatesDirty = true;
  }

  /** Devolve à fila todos os blocos que este peer estava baixando. */
  releasePending(peer) {
    if (peer.pending.size === 0) return;
    for (const [key, req] of peer.pending) {
      const st = this.states.get(req.index);
      if (st && st.req[req.block] === peer) {
        st.req[req.block] = null;
        st.requestedAt[req.block] = 0;
        st.assigned = Math.max(0, st.assigned - 1);
      }
      const dup = this.dupes.get(key);
      if (dup) {
        const idx = dup.indexOf(peer);
        if (idx >= 0) dup.splice(idx, 1);
        if (dup.length === 0) this.dupes.delete(key);
      }
    }
    peer.pending.clear();
    this.candidatesDirty = true;
  }

  addHave(peer, index) {
    peer.setPiece(index, true);
    this.startCountingPiece(peer, index);
  }

  _rebuild() {
    const arr = [];
    for (let i = 0; i < this.pieceCount; i++) {
      if (this.has[i]) continue;
      const st = this.states.get(i);
      // peça com todos os blocos restantes já requisitados não entra na fila
      if (st && st.assigned >= st.blocks - st.got) continue;
      arr.push(i);
    }
    arr.sort((a, b) => this.availability[a] - this.availability[b] || a - b);
    this.candidates = arr;
    this.candidatesDirty = false;
    this.lastRebuild = Date.now();
  }

  /**
   * Pede blocos para um peer. Retorna a quantidade requisitada.
   */
  pick(peer, max) {
    if (this.remaining <= 0 || !peer.pieces) return 0;
    if (peer.pending.size >= max) return 0;

    const now = Date.now();
    if (this.candidatesDirty || now - this.lastRebuild > 300) this._rebuild();

    const before = peer.pending.size;

    // 1) finalizar peças que já têm dados baixados
    for (const [i, st] of this.states) {
      if (peer.pending.size >= max) break;
      if (this.has[i] || st.got === 0 || !peer.pieces[i]) continue;
      this._take(i, st, peer, max, false);
    }

    // 2) peças novas, rarest-first
    if (this.activePieces < this.activeLimit) {
      for (const i of this.candidates) {
        if (peer.pending.size >= max) break;
        if (!peer.pieces[i] || this.has[i]) continue;
        if (this.activePieces >= this.activeLimit) break;
        const st = this._state(i);
        if (st.assigned >= st.blocks - st.got) continue;
        this._take(i, st, peer, max, false);
      }
    }

    // 3) endgame — repete requisições para não travar no fim
    if (peer.pending.size < max && this.remaining > 0) {
      for (const [i, st] of this.states) {
        if (peer.pending.size >= max) break;
        if (this.has[i] || !peer.pieces[i]) continue;
        const missing = st.blocks - st.got;
        if (missing <= 0 || st.assigned < missing) continue;
        this._take(i, st, peer, max, true);
      }
    }

    return peer.pending.size - before;
  }

  _take(index, st, peer, max, endgame) {
    for (let b = 0; b < st.blocks && peer.pending.size < max; b++) {
      if (st.have[b]) continue;
      const holder = st.req[b];
      if (holder === peer) continue;
      if (holder && !endgame) continue;

      const key = index * 65536 + b;
      const begin = b * this.blockSize;
      const length = this.blockLen(index, b);

      if (holder) {
        let arr = this.dupes.get(key);
        if (!arr) this.dupes.set(key, (arr = []));
        if (!arr.includes(holder)) arr.push(holder);
      } else {
        st.assigned++;
      }

      st.req[b] = peer;
      if (st.requestedAt) st.requestedAt[b] = Date.now();
      peer.pending.set(key, { index, block: b, begin, length });
      peer.request(index, begin, length);
    }
  }

  /**
   * Registra um bloco recebido. Retorna o Buffer da peça se ela ficou completa.
   */
  onBlock(peer, index, block, data) {
    const key = index * 65536 + block;
    peer.pending.delete(key);
    const st = this.states.get(index);
    if (!st || block < 0 || block >= st.blocks) return null;
    const len = this.blockLen(index, block);

    // cancela duplicatas (endgame)
    const dup = this.dupes.get(key);
    if (dup) {
      this.dupes.delete(key);
      for (const other of dup) {
        if (other !== peer && !other.closed) {
          try {
            other.cancel(index, block * this.blockSize, len);
          } catch {}
          other.pending.delete(key);
        }
      }
    }

    if (st.have[block]) return null; // bloco duplicado já recebido

    const holder = st.req[block];
    if (holder) {
      if (holder !== peer) holder.pending.delete(key);
      st.req[block] = null;
      st.assigned = Math.max(0, st.assigned - 1);
    }
    if (!st.buf) st.buf = Buffer.allocUnsafe(this.pieceSize(index));
    st.have[block] = 1;
    st.got++;
    st.contributors.add(peer);
    if (data.length >= len) data.copy(st.buf, block * this.blockSize, 0, len);
    else data.copy(st.buf, block * this.blockSize);

    if (st.got >= st.blocks) {
      const buf = st.buf;
      const contributors = [...st.contributors];
      this.states.delete(index);
      this.activePieces = Math.max(0, this.activePieces - 1);
      this.candidatesDirty = true;
      return { buf, contributors };
    }
    return null;
  }

  /** Peça corrompida: descarta estado e devolve quem contribuiu. */
  failPiece(index) {
    const st = this.states.get(index);
    this.hashFailures++;
    this.states.delete(index);
    this.activePieces = Math.max(0, this.activePieces - 1);
    this.candidatesDirty = true;
    if (!st) return [];
    const contributors = new Set(st.contributors);
    for (let b = 0; b < st.blocks; b++) {
      const p = st.req[b];
      if (p) {
        p.pending.delete(index * 65536 + b);
        contributors.add(p);
      }
      st.req[b] = null;
      st.requestedAt[b] = 0;
    }
    return [...contributors];
  }

  /**
   * Libera requisições que ficaram sem resposta (peers lentos/travados).
   * Sem isso, blocos ficam "presos" e o download estaciona.
   */
  expire(maxAgeMs = 15_000) {
    const now = Date.now();
    let released = 0;
    for (const [index, st] of this.states) {
      for (let b = 0; b < st.blocks; b++) {
        const holder = st.req[b];
        if (!holder || st.have[b]) continue;
        const at = st.requestedAt?.[b];
        if (!at || now - at < maxAgeMs) continue;
        st.req[b] = null;
        st.requestedAt[b] = 0;
        st.assigned = Math.max(0, st.assigned - 1);
        holder.pending.delete(index * 65536 + b);
        released++;
      }
    }
    if (released > 0) this.candidatesDirty = true;
    return released;
  }

  markComplete(index) {
    if (this.has[index]) return;
    this.has[index] = 1;
    this.remaining--;
    this.candidatesDirty = true;
    for (const [key] of this.dupes) {
      if (Math.floor(key / 65536) === index) this.dupes.delete(key);
    }
  }

  undoComplete(index) {
    if (!this.has[index]) return;
    this.has[index] = 0;
    this.remaining++;
    this.candidatesDirty = true;
  }

  get complete() {
    return this.remaining === 0;
  }

  get active() {
    return this.activePieces;
  }

  get inflightBlocks() {
    let n = 0;
    for (const st of this.states.values()) n += st.assigned;
    return n;
  }
}
