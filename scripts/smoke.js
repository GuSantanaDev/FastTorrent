// Script de fumaça: baixa por N segundos e mostra o progresso em texto puro.
// Uso: node scripts/smoke.js <torrent|magnet> [segundos] [pasta]
import { Engine } from '../src/engine.js';

const target = process.argv[2];
const seconds = Number(process.argv[3] || 60);
const outDir = process.argv[4] || `${process.env.TEMP || '.'}/fasttorrent-smoke`;

if (!target) {
  console.error('uso: node scripts/smoke.js <torrent|magnet> [segundos] [pasta]');
  process.exit(1);
}

const engine = new Engine({ outDir, maxPeers: 100, pipeline: 48 });
engine.on('log', (l) => console.log('LOG', l));
engine.on('tracker', (t) => console.log('TRACKER', t.url, 'peers:', t.peers));
engine.on('ready', (t) => console.log('READY', t.name, t.totalLength, 'peças:', t.pieceCount));
engine.on('complete', (c) => console.log('COMPLETE', c));
engine.on('peer', (p) => console.log('PEER-READY', p.address, p.client, p.incoming ? 'in' : 'out'));
let closes = 0;
engine.on('peerClose', (p, r) => {
  closes++;
  if (closes <= 15) console.log('PEER-CLOSE', p.address, '->', r);
});

await engine.add(target);
await engine.start();

const started = Date.now();
const timer = setInterval(() => {
  const s = engine.snapshot();
  console.log(
    `t=${((Date.now() - started) / 1000).toFixed(0)}s phase=${s.phase} ${(s.progress * 100).toFixed(1)}% ` +
      `down=${(s.rateDown / 1048576).toFixed(2)}MB/s up=${(s.rateUp / 1048576).toFixed(2)}MB/s ` +
      `peers=${s.peersConnected}/${s.peersKnown} dht=${s.dhtNodes} peças=${s.piecesDone}/${s.pieceCount} ` +
      `pend=${s.pendingBlocks} ativas=${s.activePieces} fails=${s.hashFails}`
  );
  if (s.peers.length) {
    console.log(
      '   top:',
      s.peers.slice(0, 4).map((p) => `${p.address} ${(p.rate / 1024).toFixed(0)}KB/s ${(p.progress * 100).toFixed(0)}% ${p.choked ? 'choke' : 'ok'}`).join(' | ')
    );
  }
}, 4000);

setTimeout(async () => {
  clearInterval(timer);
  const s = engine.snapshot();
  console.log(`FINAL ${(s.progress * 100).toFixed(1)}% ${(s.downloaded / 1048576).toFixed(1)}MB média=${(s.downloaded / ((Date.now() - started) / 1000) / 1048576).toFixed(2)}MB/s`);
  await engine.stop();
  process.exit(0);
}, seconds * 1000);
