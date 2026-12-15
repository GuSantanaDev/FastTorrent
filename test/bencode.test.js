import test from 'node:test';
import assert from 'node:assert/strict';
import { encode, decode } from '../src/bencode.js';
import { parseTorrent } from '../src/torrent.js';
import { parseMagnet, base32Decode } from '../src/magnet.js';
import { createHash } from 'node:crypto';

test('bencode: ida e volta de estruturas', () => {
  const value = {
    announce: 'http://tracker.example/announce',
    info: {
      name: 'arquivo.bin',
      'piece length': 16384,
      pieces: Buffer.from('abcdefghijklmnopqrst'),
      length: 12345,
      private: 1,
      list: ['a', 1, [2, 'b']],
    },
  };
  const encoded = encode(value);
  const decoded = decode(encoded).value;
  assert.equal(decoded.info.name.toString(), 'arquivo.bin');
  assert.equal(decoded.info.length, 12345);
  assert.equal(decoded.info.list[2][1].toString(), 'b');
  assert.deepEqual(decoded.info.pieces, value.info.pieces);
});

test('bencode: inteiros negativos e vazios', () => {
  assert.equal(decode(Buffer.from('i-42e')).value, -42);
  assert.deepEqual(decode(Buffer.from('le')).value, []);
  assert.deepEqual(Object.keys(decode(Buffer.from('de')).value), []);
});

test('torrent: info_hash e arquivos', () => {
  const payload = Buffer.alloc(40000, 7);
  const pieces = Buffer.concat([
    createHash('sha1').update(payload.subarray(0, 20000)).digest(),
    createHash('sha1').update(payload.subarray(20000)).digest(),
  ]);
  const info = {
    name: 'pasta',
    'piece length': 20000,
    pieces,
    files: [
      { length: 25000, path: ['a.bin'] },
      { length: 15000, path: ['sub', 'b.bin'] },
    ],
  };
  const raw = encode({ announce: 'udp://tracker.example:80', info });
  const torrent = parseTorrent(raw);

  assert.equal(torrent.pieceCount, 2);
  assert.equal(torrent.totalLength, 40000);
  assert.equal(torrent.files.length, 2);
  assert.equal(torrent.files[0].path, 'pasta/a.bin');
  assert.equal(torrent.files[1].path, 'pasta/sub/b.bin');
  assert.equal(torrent.files[1].offset, 25000);
  assert.equal(torrent.announce[0], 'udp://tracker.example:80');

  const expectedHash = createHash('sha1').update(encode(info)).digest();
  assert.deepEqual(torrent.infoHash, expectedHash);
});

test('torrent: caminhos maliciosos são sanitizados', () => {
  const info = {
    name: '../../etc',
    'piece length': 16384,
    pieces: createHash('sha1').update('x').digest(),
    files: [{ length: 10, path: ['..', '..', 'evil.txt'] }],
  };
  const torrent = parseTorrent(encode({ info }));
  assert.ok(!torrent.files[0].path.includes('..'));
  assert.ok(!torrent.name.includes('..'));
});

test('magnet: hex e base32', () => {
  const hex = 'c12fe1c06bba254a9dc9f519b335aa7c1367a88a';
  const m1 = parseMagnet(`magnet:?xt=urn:btih:${hex}&dn=Teste&tr=udp://t.example:80`);
  assert.equal(m1.infoHash.toString('hex'), hex);
  assert.equal(m1.name, 'Teste');
  assert.equal(m1.trackers.length, 1);

  const base32 = 'YEX6DQDLXISUVHOJ6UM3GNNKPQJWPKEK';
  const m2 = parseMagnet(`magnet:?xt=urn:btih:${base32}`);
  assert.equal(m2.infoHash.length, 20);
  assert.deepEqual(base32Decode(base32), m2.infoHash);
});

test('magnet: rejeita entradas inválidas', () => {
  assert.throws(() => parseMagnet('http://example.com'));
  assert.throws(() => parseMagnet('magnet:?dn=sem-hash'));
});
