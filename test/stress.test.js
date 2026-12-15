import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { Picker } from '../src/picker.js';

const BLOCK = 16384;

// RNG determinístico para o teste ser reproduzível
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makePeer(pieceCount, owns) {
  const pieces = new Uint8Array(pieceCount);
  for (let i = 0; i < pieceCount; i++) pieces[i] = owns(i) ? 1 : 0;
  return {
    pieces,
    pending: new Map(),
    closed: false,
    request() {},
    cancel() {},
    setPiece(i, v) {
      pieces[i] = v ? 1 : 0;
    },
  };
}

test('stress: 20 peças, 6 peers com cobertura parcial e endgame — dados sempre íntegros', () => {
  const pieceCount = 20;
  const pieceLength = 4 * BLOCK; // 4 blocos por peça
  const total = pieceCount * pieceLength;
  const data = randomBytes(total);
  const hashes = Buffer.concat(
    Array.from({ length: pieceCount }, (_, i) =>
      createHash('sha1').update(data.subarray(i * pieceLength, (i + 1) * pieceLength)).digest()
    )
  );

  const rng = mulberry32(1337);
  const picker = new Picker({
    pieceCount,
    pieceLength,
    totalLength: total,
    has: new Uint8Array(pieceCount),
  });

  const peers = Array.from({ length: 6 }, () =>
    makePeer(pieceCount, () => rng() < 0.7)
  );
  for (const p of peers) {
    if (p.pieces.some((v) => v)) picker.addPeer(p);
  }

  const done = new Map();
  let guard = 0;

  while (picker.remaining > 0 && guard++ < 20000) {
    let progressed = false;
    // às vezes remove um peer no meio do caminho
    if (rng() < 0.01) {
      const victim = peers[Math.floor(rng() * peers.length)];
      if (picker.removePeer) picker.removePeer(victim);
      victim.closed = true;
    }

    for (const peer of peers) {
      if (victimClosed(peer)) continue;
      picker.pick(peer, 16);
      for (const [key, req] of [...peer.pending]) {
        // simula perda de 10% das requisições (peer travado)
        if (rng() < 0.1) {
          peer.pending.delete(key);
          continue;
        }
        const start = req.index * pieceLength + req.begin;
        const block = Buffer.from(data.subarray(start, start + req.length));
        const res = picker.onBlock(peer, req.index, req.block, block);
        progressed = true;
        if (res) {
          const expected = hashes.subarray(req.index * 20, req.index * 20 + 20);
          assert.deepEqual(createHash('sha1').update(res.buf).digest(), expected, `peça ${req.index} corrompida`);
          done.set(req.index, res.buf);
          picker.markComplete(req.index);
        }
      }
    }
    picker.expire(0);
    if (!progressed) break;
  }

  assert.equal(picker.remaining, 0, 'deveria concluir todas as peças');
  assert.equal(done.size, pieceCount);
  for (const [i, buf] of done) {
    assert.deepEqual(buf, data.subarray(i * pieceLength, (i + 1) * pieceLength));
  }
});

function victimClosed(peer) {
  return peer.closed === true;
}
