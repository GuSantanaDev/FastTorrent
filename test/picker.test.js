import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { Picker } from '../src/picker.js';

const BLOCK = 16384;

function fakePeer(pieceCount, piecesToOwn = () => true) {
  const pieces = new Uint8Array(pieceCount);
  for (let i = 0; i < pieceCount; i++) pieces[i] = piecesToOwn(i) ? 1 : 0;
  const peer = {
    pieces,
    pending: new Map(),
    closed: false,
    requests: [],
    request(index, begin, length) {
      this.requests.push({ index, begin, length });
      // já registrado em pending pelo picker
    },
    cancel() {},
    setPiece(index, value) {
      this.pieces[index] = value ? 1 : 0;
    },
  };
  return peer;
}

function makeTorrent(pieceCount, pieceLength = 1, totalLength = BLOCK) {
  // cada "peça" tem `pieceLength` blocos de 16 KiB totalizando 16 KiB cada
  const total = pieceCount * BLOCK;
  const data = randomBytes(total);
  const pieces = Buffer.concat(
    Array.from({ length: pieceCount }, (_, i) =>
      createHash('sha1').update(data.subarray(i * BLOCK, (i + 1) * BLOCK)).digest()
    )
  );
  return { data, pieces, total, pieceLength: BLOCK };
}

test('picker: baixa todas as peças de um peer e valida os hashes', () => {
  const pieceCount = 12;
  const { data, pieces } = makeTorrent(pieceCount);
  const picker = new Picker({
    pieceCount,
    pieceLength: BLOCK,
    totalLength: pieceCount * BLOCK,
    has: new Uint8Array(pieceCount),
  });

  const peer = fakePeer(pieceCount);
  picker.addPeer(peer);

  const completed = new Map();
  let guard = 0;
  while (picker.remaining > 0 && guard++ < 500) {
    const picked = picker.pick(peer, 8);
    if (picked === 0 && peer.pending.size === 0) break;
    for (const [key, req] of [...peer.pending]) {
      const start = req.index * BLOCK + req.begin;
      const block = Buffer.from(data.subarray(start, start + req.length));
      const res = picker.onBlock(peer, req.index, req.block, block);
      if (res) {
        const expected = pieces.subarray(req.index * 20, req.index * 20 + 20);
        assert.deepEqual(createHash('sha1').update(res.buf).digest(), expected);
        completed.set(req.index, res.buf);
        assert.equal(res.contributors.length, 1);
        picker.markComplete(req.index);
      }
    }
  }

  assert.equal(picker.remaining, 0);
  assert.equal(completed.size, pieceCount);
  for (const [i, buf] of completed) {
    assert.deepEqual(buf, data.subarray(i * BLOCK, (i + 1) * BLOCK));
  }
});

test('picker: rarest-first prefere peças menos disponíveis', () => {
  const pieceCount = 6;
  const picker = new Picker({
    pieceCount,
    pieceLength: BLOCK,
    totalLength: pieceCount * BLOCK,
    has: new Uint8Array(pieceCount),
  });
  const a = fakePeer(pieceCount);
  const b = fakePeer(pieceCount, (i) => i !== 2);
  picker.addPeer(a);
  picker.addPeer(b);

  // peça 2 só existe no peer `a` → deve ser a primeira escolhida para `a`
  picker.pick(a, 1);
  const first = a.pending.values().next().value;
  assert.equal(first.index, 2);
});

test('picker: removePeer libera blocos pendentes', () => {
  const pieceCount = 4;
  const picker = new Picker({
    pieceCount,
    pieceLength: BLOCK,
    totalLength: pieceCount * BLOCK,
    has: new Uint8Array(pieceCount),
  });
  const peer = fakePeer(pieceCount);
  picker.addPeer(peer);
  picker.pick(peer, 8);
  assert.ok(peer.pending.size > 0);
  picker.removePeer(peer);
  assert.equal(peer.pending.size, 0);
  assert.equal(picker.inflightBlocks, 0);
});

test('picker: endgame duplica o bloco restante de uma peça parcial', () => {
  const data = randomBytes(2 * BLOCK);
  const picker = new Picker({
    pieceCount: 1,
    pieceLength: BLOCK,
    totalLength: 2 * BLOCK,
    has: new Uint8Array(1),
  });
  const a = fakePeer(1);
  const b = fakePeer(1);
  picker.addPeer(a);
  picker.addPeer(b);

  picker.pick(a, 64);
  assert.equal(a.pending.size, 2);
  // bloco 0 chega de A; bloco 1 continua pendente com A
  assert.equal(picker.onBlock(a, 0, 0, data.subarray(0, BLOCK)), null);
  picker.pick(b, 64);
  assert.equal(b.pending.size, 1);
  assert.equal(b.pending.values().next().value.block, 1);

  // bloco 1 chega de B (duplicata vence) → peça completa
  const res = picker.onBlock(b, 0, 1, data.subarray(BLOCK));
  assert.ok(res);
  assert.deepEqual(res.buf, data);
  assert.equal(a.pending.size, 0);
  picker.markComplete(0);
  assert.equal(picker.remaining, 0);
});

test('picker: releasePending devolve blocos quando o peer dá choke', () => {
  const picker = new Picker({
    pieceCount: 4,
    pieceLength: BLOCK,
    totalLength: 4 * BLOCK,
    has: new Uint8Array(4),
  });
  const peer = fakePeer(4);
  picker.addPeer(peer);
  picker.pick(peer, 8);
  assert.equal(picker.inflightBlocks, 4);
  picker.releasePending(peer);
  assert.equal(peer.pending.size, 0);
  assert.equal(picker.inflightBlocks, 0);
});

test('picker: endgame duplica requisições quando só resta uma peça', () => {
  const pieceCount = 1;
  const { data } = makeTorrent(pieceCount);
  const picker = new Picker({
    pieceCount,
    pieceLength: BLOCK,
    totalLength: BLOCK,
    has: new Uint8Array(pieceCount),
  });
  const a = fakePeer(pieceCount);
  const b = fakePeer(pieceCount);
  picker.addPeer(a);
  picker.addPeer(b);

  picker.pick(a, 64); // a pede todos os blocos da peça 0
  assert.equal(a.pending.size, 1); // 16 KiB = 1 bloco
  picker.pick(b, 64); // endgame: b duplica o mesmo bloco
  assert.equal(b.pending.size, 1);

  const res = picker.onBlock(b, 0, 0, data);
  assert.ok(res);
  picker.markComplete(0);
  assert.equal(picker.remaining, 0);
  // a peça completa veio do peer b
  assert.deepEqual(res.buf, data);
});
