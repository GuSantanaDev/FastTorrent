# ⚡ FastTorrent

Cliente **BitTorrent completo escrito do zero em Node.js**, sem nenhuma dependência externa.
Baixa por **link magnet** ou arquivo **.torrent**, com motor próprio: DHT, trackers HTTP/UDP,
troca de metadados (magnet), PEX, pipeline paralelo agressivo, rarest-first, endgame e um
painel ao vivo no terminal (e opcionalmente no navegador).

> **Honestidade em primeiro lugar:** nenhum programa consegue baixar "em segundos" algo que
> os seeds não podem entregar. A velocidade final depende de quantos seeds/peers têm o arquivo,
> da sua conexão e da rota até eles. O que o FastTorrent faz é **extrair o máximo do enxame**:
> conecta em muitos peers ao mesmo tempo, mantém centenas de KB em voo por conexão, descarta
> peers lentos, busca peças raras primeiro e fecha as últimas peças em modo endgame.
> Em enxames bem servidos, ele satura a conexão (dezenas de MB/s).

---

## Como usar

Requisito: **Node.js 18+** (nenhum `npm install` necessário).

### No Windows (mais fácil)

Dê dois cliques em **`FastTorrent.bat`**, cole o link magnet (ou arraste um arquivo `.torrent`)
e pressione Enter. Os arquivos vão para a pasta `downloads\`.

### Pela linha de comando

```powershell
# magnet
node bin/fasttorrent.js "magnet:?xt=urn:btih:..." 

# arquivo .torrent
node bin/fasttorrent.js "C:\caminho\arquivo.torrent"

# escolhendo pasta e acelerando mais
node bin/fasttorrent.js "magnet:?xt=urn:btih:..." -o D:\Filmes --peers 120 --pipeline 64

# com painel no navegador (http://127.0.0.1:8777)
node bin/fasttorrent.js "magnet:?xt=urn:btih:..." --web

# baixar, semear por 1 minuto e sair
node bin/fasttorrent.js "magnet:?xt=urn:btih:..." --seed-time 60
```

Sem argumentos, o programa pergunta o link:

```powershell
node bin/fasttorrent.js
```

### Opções

| Opção | Descrição |
| --- | --- |
| `-o, --out <pasta>` | pasta de destino (padrão: `./downloads`) |
| `--peers <n>` | máximo de conexões simultâneas (padrão: `80`) |
| `--pipeline <n>` | blocos de 16 KB em voo por peer (padrão: `40` = 640 KB) |
| `--port <n>` | porta TCP de escuta (padrão: tenta 6881..6884 e depois aleatória) |
| `--seed` | continua semeando depois de concluir |
| `--seed-time <s>` | semeia por N segundos e encerra |
| `--no-dht` | desativa a DHT |
| `--no-trackers` | ignora trackers (somente DHT/PEX) |
| `--no-verify` | não confere dados já existentes no disco |
| `--web` / `--web-port <n>` | painel ao vivo no navegador (padrão: porta 8777) |
| `--json` | emite o progresso como JSON (uma linha por segundo) |
| `-h, --help` | ajuda |

O download é **retomável**: se você interromper e rodar de novo, o FastTorrent verifica os
arquivos já presentes no disco (SHA-1 por peça) e baixa só o que falta.

---

## O que tem dentro (o "sistema")

```
bin/fasttorrent.js     CLI: argumentos, prompt, ciclo de vida, resumo final
src/engine.js          Orquestrador: peers, trackers, DHT, PEX, metadata, pipelining, raking
src/peer.js            Protocolo de fio (BEP 3) + extensões (BEP 10), ut_metadata (BEP 9), ut_pex (BEP 11)
src/picker.js          Seletor de peças: rarest-first, limite de peças ativas, endgame, timeout de requisições
src/storage.js         Escrita/leitura posicionada em disco (sparse), multi-arquivo, verificação
src/dht.js             Nó DHT/Kademlia (BEP 5): bootstrap, lookup iterativo, announce_peer, respostas
src/trackers.js        Trackers HTTP/HTTPS e UDP (BEP 15), peers compactos IPv4/IPv6
src/torrent.js         Parser de .torrent, info_hash exato, sanitização de caminhos, metadata do magnet
src/magnet.js          Parser de links magnet (base16 e base32)
src/bencode.js         Codificador/decodificador bencode
src/ui.js              Painel ao vivo no terminal (barras, sparkline, tabela de peers)
src/web.js             Painel web opcional (SSE + HTML inline, sem dependências)
scripts/smoke.js       Teste de fumaça: baixa por N segundos e imprime métricas
test/                  Testes unitários (node --test)
```

### O que o motor faz para ser rápido

1. **Muitas conexões ao mesmo tempo** — até `--peers` conexões TCP, aceitando também conexões
   de entrada (servidor na porta 6881+). Peers vêm de **três fontes em paralelo**: todos os
   trackers (HTTP e UDP), DHT e PEX (peer exchange).
2. **Pipeline profundo por peer** — até `--pipeline` blocos de 16 KiB requisitados sem esperar
   resposta (padrão: 640 KB em voo por conexão). É isso que permite saturar links rápidos
   mesmo com latência alta.
3. **Rarest-first** — peças disponíveis em menos peers são baixadas primeiro, evitando que
   fiquem para o final sem ninguém para servir.
4. **Peças ativas limitadas** — várias conexões trabalham nas mesmas peças, fechando-as
   rápido e mantendo a memória sob controle (~96 MiB).
5. **Endgame** — quando falta pouco, requisições duplicadas vão para peers diferentes e as
   perdedoras são canceladas assim que o bloco chega. Nada de travar em uma peça lenta.
6. **Raking de peers** — com o enxame cheio, o peer mais lento é substituído por um candidato
   novo; peers sem resposta têm requisições expiradas e redistribuídas.
7. **Verificação e escrita por peça** — cada peça é conferida por SHA-1 e gravada de uma vez
   (atravessando arquivos quando necessário). Peça corrompida é descartada e baixada de novo,
   com penalidade para quem a enviou.
8. **Magnet rápido** — os blocos de metadata (BEP 9) são pedidos a vários peers ao mesmo
   tempo, com até 3 requisições simultâneas por peer; assim que a metadata chega, o download
   já começa sem reiniciar as conexões.

### Fluxo de um download por magnet

```
magnet → info_hash
   ├─ trackers (HTTP/UDP) ─┐
   ├─ DHT get_peers ───────┼─→ candidatos → handshakes TCP em paralelo
   └─ PEX ─────────────────┘
         ↓
   extended handshake (BEP 10) → ut_metadata (BEP 9) → valida SHA-1 do info_hash
         ↓
   metadata vira .torrent em memória → peças são requisitadas (rarest-first + pipeline)
         ↓
   bloco (16 KiB) → buffer da peça → SHA-1 confere? → grava no disco → HAVE para os peers
```

---

## Testes

```powershell
node --test test/
```

E para ver o motor baixando de verdade, com métricas no terminal:

```powershell
node scripts/smoke.js "caminho\arquivo.torrent" 60 "C:\temp\saida"
node scripts/smoke.js "magnet:?xt=urn:btih:..." 90 "C:\temp\saida"
```

---

## Limitações conhecidas

- **Somente TCP** (sem uTP e sem criptografia MSE/PE). Alguns peers exigem criptografia e
  ficam de fora; a grande maioria aceita TCP puro.
- **BitTorrent v2 (`btmh`) não é suportado** — apenas v1 (`btih`), híbridos funcionam pela parte v1.
- **HTTP seeds (BEP 19) não são usados** — o download vem de peers.
- **IPv6**: trackers e peers IPv6 são parcialmente suportados; a DHT opera em IPv4.
- Não há limite de upload configurável; por padrão o upload é liberado para no máximo 40 peers
  (isso ajuda a manter peers nos unchoking você de volta).
- **Sem interface para pausar/retomar com um clique** — parar é Ctrl+C e rodar de novo
  (a retomada é automática pela verificação em disco).

---

## Aviso legal

FastTorrent é uma ferramenta de rede ponto a ponto. Baixe e compartilhe apenas conteúdo que
você tem direito de usar — obras em domínio público, softwares livres (como imagens de
distribuições Linux) ou arquivos seus. A responsabilidade pelo uso é de quem baixa.
