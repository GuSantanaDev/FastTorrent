#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout, argv, exit } from 'node:process';
import { Engine } from '../src/engine.js';
import { UI } from '../src/ui.js';
import { startWebServer } from '../src/web.js';

const VERSION = '1.0.0';

const HELP = `
⚡ FastTorrent ${VERSION} — cliente BitTorrent de alta velocidade (zero dependências)

USO
  node bin/fasttorrent.js "<link magnet | arquivo .torrent>" [opções]

OPÇÕES
  -o, --out <pasta>      pasta de destino (padrão: ./downloads)
      --peers <n>        máximo de conexões simultâneas (padrão: 80)
      --pipeline <n>     blocos em paralelo por peer (padrão: 40 = 640 KB)
      --port <n>         porta TCP de escuta (padrão: 6881..6884)
      --seed             continua semeando depois de concluir
      --seed-time <s>    semeia por N segundos e sai
      --no-dht           desativa a DHT
      --no-trackers      não usa trackers (só DHT/PEX)
      --no-verify        não confere dados já existentes no disco
      --json             progresso em JSON (uma linha por segundo)
      --web              abre um painel no navegador (http://127.0.0.1:8777)
      --web-port <n>     porta do painel web (padrão: 8777)
  -h, --help             mostra esta ajuda
  -v, --version          mostra a versão

EXEMPLOS
  node bin/fasttorrent.js "magnet:?xt=urn:btih:..." -o D:\\Filmes
  node bin/fasttorrent.js ubuntu.torrent --peers 120 --pipeline 64
  node bin/fasttorrent.js "magnet:?xt=urn:btih:..." --seed-time 60

Autorize apenas downloads de conteúdo que você tem direito de compartilhar.
`;

function fail(msg) {
  console.error(`\n  ${msg}\n`);
  exit(1);
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv.slice(2),
      allowPositionals: true,
      options: {
        out: { type: 'string', short: 'o' },
        peers: { type: 'string' },
        pipeline: { type: 'string' },
        port: { type: 'string' },
        seed: { type: 'boolean' },
        'seed-time': { type: 'string' },
        'no-dht': { type: 'boolean' },
        'no-trackers': { type: 'boolean' },
        'no-verify': { type: 'boolean' },
        json: { type: 'boolean' },
        web: { type: 'boolean' },
        'web-port': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
      },
    });
  } catch (err) {
    fail(`Erro nos argumentos: ${err.message}\nUse --help para ver as opções.`);
  }

  const { values, positionals } = parsed;
  if (values.help) {
    console.log(HELP);
    exit(0);
  }
  if (values.version) {
    console.log(`FastTorrent ${VERSION}`);
    exit(0);
  }

  let target = positionals[0];
  if (!target) {
    const rl = createInterface({ input: stdin, output: stdout });
    try {
      target = await rl.question('\n  Cole o link magnet ou o caminho de um arquivo .torrent:\n  > ');
    } finally {
      rl.close();
    }
  }

  target = String(target || '').trim().replace(/^["']|["']$/g, '');
  if (!target) fail('Nenhum link informado.');

  if (!/^magnet:/i.test(target)) {
    const filePath = resolve(target.replace(/^file:\/\//i, ''));
    if (!existsSync(filePath)) {
      fail(`Arquivo não encontrado: ${filePath}\nInforme um link magnet válido ou o caminho de um .torrent existente.`);
    }
    target = filePath;
  }

  const maxPeers = Math.max(5, Math.min(500, Number(values.peers) || 80));
  const pipeline = Math.max(4, Math.min(512, Number(values.pipeline) || 40));
  const port = Number(values.port) || 0;
  const seedTime = Math.max(0, Number(values['seed-time']) || 0);

  const engine = new Engine({
    outDir: resolve(values.out || './downloads'),
    maxPeers,
    pipeline,
    listenPort: port,
    dht: !values['no-dht'],
    trackers: !values['no-trackers'],
    verify: !values['no-verify'],
    seed: Boolean(values.seed),
    seedTime,
  });

  const ui = new UI(engine, { json: Boolean(values.json) });
  let exiting = false;

  const shutdown = async (code = 0) => {
    if (exiting) return;
    exiting = true;
    ui.stop();
    try {
      await engine.stop();
    } catch {}
    exit(code);
  };

  process.on('SIGINT', () => {
    if (!exiting) {
      stdout.write('\n  Encerrando...\n');
      shutdown(0);
    }
  });
  process.on('SIGTERM', () => shutdown(0));

  try {
    await engine.add(target);
  } catch (err) {
    fail(`Não foi possível carregar o torrent: ${err.message}`);
  }

  if (values.web) {
    const webPort = Number(values['web-port']) || 8777;
    try {
      startWebServer(engine, { port: webPort });
      engine.webUrl = `http://127.0.0.1:${webPort}`;
      if (!process.stdout.isTTY) stdout.write(`\n  Painel web: ${engine.webUrl}\n`);
    } catch (err) {
      stdout.write(`  Não foi possível abrir o painel web: ${err.message}\n`);
    }
  }

  ui.start();

  engine.on('complete', (evt) => {
    if (values.json) {
      ui._jsonTick();
      shutdown(0);
      return;
    }
    if (values.seed || seedTime > 0) return; // continua semeando
    ui.printSummary(evt);
    setTimeout(() => shutdown(0), 400);
  });

  engine.on('stopped', () => {
    if (!exiting) {
      exiting = true;
      ui.stop();
      if (!values.json) ui.printSummary();
      exit(0);
    }
  });

  try {
    await engine.start();
  } catch (err) {
    ui.stop();
    fail(`Falha ao iniciar: ${err.message}`);
  }

  // Aviso amigável se depois de um tempo nada acontecer
  setTimeout(() => {
    const s = engine.snapshot();
    if (s.peersConnected === 0 && !s.complete) {
      engine.log(
        'Nenhum peer conectado ainda. Verifique sua conexão/firewall — o DHT e os trackers podem levar alguns minutos.'
      );
    }
  }, 90_000).unref?.();
}

main().catch((err) => {
  console.error('\n  Erro inesperado:', err?.stack || err);
  exit(1);
});
