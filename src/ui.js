import { humanBytes, humanRate, humanTime } from './util.js';

const COLOR = !process.env.NO_COLOR;

const C = {
  reset: COLOR ? '\x1b[0m' : '',
  bold: COLOR ? '\x1b[1m' : '',
  dim: COLOR ? '\x1b[2m' : '',
  red: COLOR ? '\x1b[31m' : '',
  green: COLOR ? '\x1b[32m' : '',
  yellow: COLOR ? '\x1b[33m' : '',
  blue: COLOR ? '\x1b[34m' : '',
  magenta: COLOR ? '\x1b[35m' : '',
  cyan: COLOR ? '\x1b[36m' : '',
  gray: COLOR ? '\x1b[90m' : '',
};

const SPARK = '▁▂▃▄▅▆▇█';

function bar(progress, width) {
  const p = Math.max(0, Math.min(1, progress));
  const filled = Math.round(p * width);
  const color = p >= 1 ? C.green : p > 0.5 ? C.cyan : C.yellow;
  return `${color}${'█'.repeat(filled)}${C.gray}${'░'.repeat(Math.max(0, width - filled))}${C.reset}`;
}

function sparkline(values, width) {
  if (!values || values.length === 0) return '';
  const slice = values.slice(-width);
  const max = Math.max(1, ...slice);
  return slice
    .map((v) => {
      const idx = Math.min(SPARK.length - 1, Math.floor((v / max) * (SPARK.length - 1)));
      return SPARK[Math.max(0, idx)];
    })
    .join('');
}

function stripAnsi(s) {
  return s.replace(/\x1b\[[0-9;]*m/g, '');
}

export class UI {
  constructor(engine, opts = {}) {
    this.engine = engine;
    this.json = Boolean(opts.json);
    this.plain = this.json || !process.stdout.isTTY;
    this.lastRender = 0;
    this.firstFrame = true;
    this.summaryShown = false;
  }

  start() {
    if (this.json) {
      this.timer = setInterval(() => this._jsonTick(), 1000);
      return;
    }
    if (this.plain) {
      this.timer = setInterval(() => this._plainTick(), 2000);
      return;
    }
    process.stdout.write('\x1b[?25l'); // esconde cursor
    this.render();
    this.timer = setInterval(() => {
      try {
        this.render();
      } catch {}
    }, 400);
  }

  _jsonTick() {
    const snap = this.engine.snapshot();
    process.stdout.write(`${JSON.stringify(snap)}\n`);
  }

  _plainTick() {
    const s = this.engine.snapshot();
    const time = new Date().toLocaleTimeString('pt-BR');
    if (s.phase === 'verificando' && s.verifying) {
      const pct = ((s.verifying.done / Math.max(1, s.verifying.total)) * 100).toFixed(0);
      process.stdout.write(`[${time}] verificando disco ${pct}%\n`);
      return;
    }
    process.stdout.write(
      `[${time}] ${(s.progress * 100).toFixed(1).padStart(5)}% | ` +
        `${humanRate(s.rateDown).padStart(11)} ↓ | ${humanRate(s.rateUp).padStart(10)} ↑ | ` +
        `peers ${String(s.peersConnected).padStart(3)} | ` +
        `${humanBytes(s.downloaded)}/${humanBytes(s.total)} | ETA ${humanTime(s.eta)}\n`
    );
  }

  render() {
    const s = this.engine.snapshot();
    const cols = Math.max(60, Math.min(process.stdout.columns || 100, 110));
    const inner = cols - 4;
    const lines = [];

    const title = s.name || 'aguardando metadata...';
    const phaseTag =
      s.phase === 'baixando'
        ? `${C.green}●${C.reset}`
        : s.phase === 'semeando'
        ? `${C.blue}▲${C.reset}`
        : s.phase === 'concluído'
        ? `${C.green}✓${C.reset}`
        : `${C.yellow}◐${C.reset}`;

    lines.push('');
    lines.push(
      `  ${C.bold}${C.cyan}⚡ FASTTORRENT${C.reset}  ${C.dim}v1.0${C.reset}` +
        `    ${phaseTag} ${C.bold}${title.slice(0, Math.max(10, inner - 26))}${C.reset}`
    );
    lines.push(`  ${C.gray}${'─'.repeat(Math.min(inner, 92))}${C.reset}`);

    if (s.phase === 'verificando' && s.verifying) {
      const pct = s.verifying.done / Math.max(1, s.verifying.total);
      lines.push('  Verificando os dados já presentes no disco...');
      lines.push(`  ${bar(pct, Math.min(48, inner - 2))} ${C.bold}${(pct * 100).toFixed(1)}%${C.reset}`);
      lines.push(`  ${C.dim}${s.verifying.done}/${s.verifying.total} peças verificadas${C.reset}`);
      lines.push('');
      this._flush(lines);
      return;
    }

    if (!s.total) {
      lines.push('');
      lines.push(`  ${C.yellow}◐ Obtendo metadados dos peers...${C.reset}`);
      if (s.metadata) {
        const p = s.metadata.got / Math.max(1, s.metadata.total);
        lines.push(`  ${bar(p, Math.min(40, inner - 6))} ${C.dim}${s.metadata.got}/${s.metadata.total} blocos${C.reset}`);
      }
      lines.push(`  ${C.dim}Conexões: ${s.peersConnected}  •  Conhecidos: ${s.peersKnown}  •  DHT: ${s.dhtNodes} nós${C.reset}`);
      lines.push('');
      lines.push(`  ${C.dim}Info hash: ${s.infoHash}${C.reset}`);
      lines.push('');
      if (s.logs.length) {
        lines.push(`  ${C.gray}${stripAnsi(s.logs[s.logs.length - 1])}${C.reset}`);
      }
      this._flush(lines);
      return;
    }

    const pct = s.progress;
    lines.push('');
    lines.push(`  ${bar(pct, Math.min(52, inner - 12))}  ${C.bold}${(pct * 100).toFixed(1)}%${C.reset}`);
    lines.push(
      `  ${C.bold}${humanBytes(s.downloaded)}${C.reset} ${C.dim}de${C.reset} ${humanBytes(s.total)}` +
        `   ${C.green}↓ ${humanRate(s.rateDown)}${C.reset}` +
        `   ${C.blue}↑ ${humanRate(s.rateUp)}${C.reset}` +
        (s.complete ? '' : `   ${C.dim}ETA${C.reset} ${C.bold}${humanTime(s.eta)}${C.reset}`)
    );
    lines.push(
      `  ${C.dim}Peers${C.reset} ${s.peersConnected}/${s.peersKnown}` +
        `   ${C.dim}DHT${C.reset} ${s.dhtNodes}` +
        `   ${C.dim}Peças${C.reset} ${s.piecesDone}/${s.pieceCount}` +
        `   ${C.dim}Porta${C.reset} ${s.listenPort}` +
        `   ${C.dim}Tempo${C.reset} ${humanTime(s.elapsed)}`
    );
    if (s.webUrl) lines.push(`  ${C.dim}Painel web: ${C.cyan}${s.webUrl}${C.reset}`);

    const spark = sparkline(s.downSpeedHistory, Math.min(inner, 60));
    if (spark) {
      lines.push('');
      lines.push(`  ${C.gray}Velocidade${C.reset} ${C.cyan}${spark}${C.reset}`);
    }

    const peers = s.peers.slice(0, 7);
    if (peers.length) {
      lines.push('');
      lines.push(`  ${C.bold}${C.gray}PEERS MAIS RÁPIDOS${C.reset}`);
      peers.forEach((p, i) => {
        const flags = `${p.choked ? C.gray + 'choke' : C.green + 'livre'}${C.reset}`;
        const dir = p.incoming ? '←' : '→';
        lines.push(
          `  ${C.dim}${String(i + 1).padStart(2)}${C.reset} ${dir} ${p.address.padEnd(21)}` +
            `${C.green}${humanRate(p.rate).padStart(10)}${C.reset}  ` +
            `${C.dim}${(p.progress * 100).toFixed(0).padStart(3)}%${C.reset}  ${flags}  ` +
            `${C.dim}${(p.client || '').slice(0, 16)}${C.reset}`
        );
      });
    }

    if (s.files.length) {
      lines.push('');
      lines.push(`  ${C.bold}${C.gray}ARQUIVOS (${s.files.length})${C.reset}`);
      for (const f of s.files.slice(0, 6)) {
        const short = f.path.length > Math.max(24, inner - 16) ? '…' + f.path.slice(-Math.max(20, inner - 18)) : f.path;
        lines.push(`  ${C.dim}•${C.reset} ${short.padEnd(Math.max(24, inner - 14))} ${C.dim}${humanBytes(f.length)}${C.reset}`);
      }
      if (s.files.length > 6) lines.push(`  ${C.dim}... e mais ${s.files.length - 6} arquivo(s)${C.reset}`);
    }

    if (s.logs.length) {
      lines.push('');
      const last = stripAnsi(s.logs[s.logs.length - 1]);
      lines.push(`  ${C.gray}${last.slice(0, inner)}${C.reset}`);
    }

    this._flush(lines);
  }

  _flush(lines) {
    if (this.firstFrame) {
      process.stdout.write('\x1b[2J');
      this.firstFrame = false;
    }
    const out = `\x1b[H${lines.map((l) => `${l}\x1b[K`).join('\n')}\x1b[J`;
    try {
      process.stdout.write(out);
    } catch {}
  }

  stop() {
    clearInterval(this.timer);
    if (!this.plain) {
      process.stdout.write('\x1b[?25h');
      process.stdout.write('\x1b[H\x1b[J');
    }
  }

  printSummary(event = {}) {
    if (this.summaryShown) return;
    this.summaryShown = true;
    const s = this.engine.snapshot();
    const elapsed = event.elapsed ?? s.elapsed;
    const avg = event.avgRate ?? (elapsed > 0 ? s.total / elapsed : 0);
    const lines = [];
    lines.push('');
    if (s.total > 0) {
      lines.push(`  ${C.green}${C.bold}✓ DOWNLOAD CONCLUÍDO${C.reset}`);
      lines.push('');
      lines.push(`  ${C.bold}${s.name}${C.reset}`);
      lines.push(`  ${C.dim}Tamanho:${C.reset}  ${humanBytes(s.total)}`);
      lines.push(`  ${C.dim}Tempo:${C.reset}    ${humanTime(elapsed)}`);
      if (avg > 1) lines.push(`  ${C.dim}Média:${C.reset}    ${humanRate(avg)}`);
      lines.push(`  ${C.dim}Pasta:${C.reset}    ${this.engine.opts.outDir}`);
      lines.push('');
      process.stdout.write(lines.join('\n') + '\n');
    }
  }
}
