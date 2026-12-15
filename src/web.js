import http from 'node:http';

const PAGE = /* html */ `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>FastTorrent</title>
<style>
  :root {
    --bg: #0b0f17; --panel: #111827; --panel2: #0f1622; --line: #1f2a3a;
    --text: #e6edf7; --dim: #7d8ca3; --cyan: #22d3ee; --green: #34d399;
    --blue: #60a5fa; --yellow: #fbbf24; --red: #f87171;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; background: radial-gradient(1200px 600px at 20% -10%, #10233a 0%, var(--bg) 55%);
    color: var(--text); font: 15px/1.5 "Segoe UI", system-ui, -apple-system, sans-serif;
    min-height: 100vh; padding: 28px 18px 60px;
  }
  .wrap { max-width: 900px; margin: 0 auto; }
  header { display: flex; align-items: baseline; gap: 14px; margin-bottom: 22px; flex-wrap: wrap; }
  .logo { font-weight: 800; font-size: 26px; letter-spacing: .5px; }
  .logo b { color: var(--cyan); }
  .badge { font-size: 12px; color: var(--dim); border: 1px solid var(--line); padding: 2px 8px; border-radius: 999px; }
  .card { background: linear-gradient(180deg, var(--panel), var(--panel2)); border: 1px solid var(--line);
          border-radius: 16px; padding: 20px; margin-bottom: 16px; box-shadow: 0 10px 30px rgba(0,0,0,.25); }
  .name { font-size: 18px; font-weight: 600; margin-bottom: 4px; word-break: break-all; }
  .hash { font-family: ui-monospace, Consolas, monospace; font-size: 11px; color: var(--dim); word-break: break-all; }
  .bar { height: 16px; border-radius: 999px; background: #0a0f18; overflow: hidden; margin: 16px 0 10px; border: 1px solid #1b2534; }
  .bar i { display: block; height: 100%; width: 0%;
           background: linear-gradient(90deg, #0891b2, var(--cyan) 55%, var(--green));
           box-shadow: 0 0 18px rgba(34,211,238,.45); transition: width .35s ease; }
  .row { display: flex; justify-content: space-between; gap: 14px; flex-wrap: wrap; }
  .big { font-size: 30px; font-weight: 700; letter-spacing: .4px; }
  .metric { min-width: 120px; }
  .metric span { display: block; font-size: 11px; text-transform: uppercase; letter-spacing: 1px; color: var(--dim); }
  .green { color: var(--green); } .cyan { color: var(--cyan); } .blue { color: var(--blue); }
  .yellow { color: var(--yellow); } .red { color: var(--red); }
  .dim { color: var(--dim); } .mono { font-family: ui-monospace, Consolas, monospace; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin-top: 12px; }
  .tile { background: #0c1420; border: 1px solid #1a2433; border-radius: 12px; padding: 10px 12px; }
  .tile b { display: block; font-size: 17px; margin-top: 2px; }
  .spark { width: 100%; height: 58px; display: block; margin-top: 12px; }
  h2 { font-size: 12px; text-transform: uppercase; letter-spacing: 1.4px; color: var(--dim); margin: 0 0 12px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th { text-align: left; font-weight: 500; color: var(--dim); font-size: 11px; text-transform: uppercase;
       letter-spacing: .8px; padding-bottom: 8px; }
  td { padding: 6px 0; border-top: 1px solid #16202e; }
  td.num { font-family: ui-monospace, Consolas, monospace; }
  .pill { font-size: 11px; padding: 1px 7px; border-radius: 999px; border: 1px solid #223044; color: var(--dim); }
  .pill.ok { color: var(--green); border-color: #14532d; }
  .files { max-height: 190px; overflow: auto; font-size: 13px; }
  .files div { display: flex; justify-content: space-between; gap: 12px; padding: 4px 0; border-bottom: 1px solid #131d2a; }
  .files span:first-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .foot { text-align: center; color: #48566b; font-size: 12px; margin-top: 20px; }
  .status { display: inline-flex; align-items: center; gap: 8px; font-size: 13px; color: var(--dim); }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--yellow); box-shadow: 0 0 10px currentColor; }
  .dot.live { background: var(--green); } .dot.done { background: var(--cyan); }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div class="logo">⚡ Fast<b>Torrent</b></div>
    <div class="badge">painel ao vivo</div>
    <div class="badge" id="status"><span class="status"><i class="dot"></i><span id="phase">conectando…</span></span></div>
  </header>

  <div class="card">
    <div class="name" id="name">aguardando…</div>
    <div class="hash" id="hash"></div>
    <div class="bar"><i id="fill"></i></div>
    <div class="row">
      <div class="metric"><span>progresso</span><div class="big" id="pct">0%</div></div>
      <div class="metric"><span>baixando</span><div class="big green" id="down">0 B/s</div></div>
      <div class="metric"><span>enviando</span><div class="big blue" id="up">0 B/s</div></div>
      <div class="metric"><span>restante</span><div class="big yellow" id="eta">--</div></div>
    </div>
    <svg class="spark" id="spark" preserveAspectRatio="none"></svg>
    <div class="grid">
      <div class="tile"><span class="dim">Tamanho</span><b id="size">—</b></div>
      <div class="tile"><span class="dim">Baixado</span><b id="got">—</b></div>
      <div class="tile"><span class="dim">Peers</span><b id="peers">0</b></div>
      <div class="tile"><span class="dim">Peças</span><b id="pieces">0</b></div>
      <div class="tile"><span class="dim">DHT</span><b id="dht">0 nós</b></div>
      <div class="tile"><span class="dim">Tempo</span><b id="elapsed">0s</b></div>
    </div>
  </div>

  <div class="card">
    <h2>Peers mais rápidos</h2>
    <table>
      <thead><tr><th>Endereço</th><th>Velocidade</th><th>Progresso</th><th>Estado</th><th>Cliente</th></tr></thead>
      <tbody id="peerRows"><tr><td colspan="5" class="dim">conectando…</td></tr></tbody>
    </table>
  </div>

  <div class="card">
    <h2>Arquivos</h2>
    <div class="files" id="files"><div class="dim">aguardando metadata…</div></div>
  </div>

  <div class="foot">FastTorrent • isso não é mágica: a velocidade depende dos seeds do enxame</div>
</div>
<script>
const $ = (id) => document.getElementById(id);
const units = ['B','KB','MB','GB','TB'];
function human(n) {
  if (!n) return '0 B';
  let i = 0; n = Number(n);
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return (n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2)) + ' ' + units[i];
}
const rate = (n) => human(n) + '/s';
function time(s) {
  if (s == null || !isFinite(s) || s < 0) return '--';
  s = Math.round(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return h ? h + 'h' + String(m).padStart(2,'0') + 'm' : m ? m + 'm' + String(x).padStart(2,'0') + 's' : x + 's';
}
function drawSpark(values) {
  const svg = $('spark'), w = 600, h = 58;
  svg.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
  if (!values || !values.length) { svg.innerHTML = ''; return; }
  const max = Math.max(1, ...values);
  const pts = values.map((v, i) => {
    const x = (i / (values.length - 1 || 1)) * w;
    const y = h - (v / max) * (h - 8) - 4;
    return x.toFixed(1) + ',' + y.toFixed(1);
  });
  svg.innerHTML =
    '<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1">' +
    '<stop offset="0%" stop-color="rgba(34,211,238,.55)"/><stop offset="100%" stop-color="rgba(34,211,238,0)"/>' +
    '</linearGradient></defs>' +
    '<polygon points="0,' + h + ' ' + pts.join(' ') + ' ' + w + ',' + h + '" fill="url(#g)"/>' +
    '<polyline points="' + pts.join(' ') + '" fill="none" stroke="#22d3ee" stroke-width="2" stroke-linejoin="round"/>';
}
function render(s) {
  $('name').textContent = s.name || 'aguardando metadata…';
  $('hash').textContent = s.infoHash || '';
  $('fill').style.width = (s.progress * 100).toFixed(2) + '%';
  $('pct').textContent = (s.progress * 100).toFixed(1) + '%';
  $('down').textContent = rate(s.rateDown);
  $('up').textContent = rate(s.rateUp);
  $('eta').textContent = s.complete ? '100%' : time(s.eta);
  $('size').textContent = human(s.total);
  $('got').textContent = human(s.downloaded);
  $('peers').textContent = s.peersConnected + ' / ' + s.peersKnown;
  $('pieces').textContent = s.piecesDone + ' / ' + s.pieceCount;
  $('dht').textContent = s.dhtNodes + ' nós';
  $('elapsed').textContent = time(s.elapsed);
  $('phase').textContent = s.phase;
  const dot = document.querySelector('.dot');
  dot.className = 'dot' + (s.complete ? ' done' : s.peersConnected ? ' live' : '');
  drawSpark(s.downSpeedHistory || []);

  if (s.peers && s.peers.length) {
    $('peerRows').innerHTML = s.peers.map((p) =>
      '<tr><td class="mono">' + p.address + '</td>' +
      '<td class="num green">' + rate(p.rate) + '</td>' +
      '<td class="num">' + (p.progress * 100).toFixed(0) + '%</td>' +
      '<td><span class="pill ' + (p.choked ? '' : 'ok') + '">' + (p.choked ? 'choke' : 'livre') + '</span></td>' +
      '<td class="dim">' + (p.client || '') + (p.incoming ? ' ←' : '') + '</td></tr>'
    ).join('');
  }

  if (s.files && s.files.length) {
    $('files').innerHTML = s.files.map((f) =>
      '<div><span>' + f.path + '</span><span class="dim mono">' + human(f.length) + '</span></div>'
    ).join('');
  }
}
const es = new EventSource('/events');
es.onmessage = (e) => { try { render(JSON.parse(e.data)); } catch {} };
es.onerror = () => { $('phase').textContent = 'reconectando…'; };
</script>
</body>
</html>`;

export function startWebServer(engine, { port = 8777, host = '127.0.0.1' } = {}) {
  const clients = new Set();
  let timer = null;

  const server = http.createServer((req, res) => {
    if (req.url === '/' || req.url === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(PAGE);
      return;
    }
    if (req.url === '/api/state') {
      const body = JSON.stringify(engine.snapshot());
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(body);
      return;
    }
    if (req.url === '/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'access-control-allow-origin': '*',
      });
      res.write(`data: ${JSON.stringify(engine.snapshot())}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('não encontrado');
  });

  timer = setInterval(() => {
    if (!clients.size) return;
    const payload = `data: ${JSON.stringify(engine.snapshot())}\n\n`;
    for (const res of clients) {
      try {
        res.write(payload);
      } catch {
        clients.delete(res);
      }
    }
  }, 500);
  timer.unref?.();

  const close = () => {
    clearInterval(timer);
    for (const res of clients) {
      try {
        res.end();
      } catch {}
    }
    clients.clear();
    try {
      server.close();
    } catch {}
  };
  engine.once('stopped', close);
  server.on('error', () => {});
  server.listen(port, host);

  return { server, close };
}
