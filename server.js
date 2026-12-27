const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PORT = process.env.PORT || 8765;
const DIR = __dirname;

function getLocalIp() {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }
  return 'localhost';
}

const mime = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

let globalQueue = [];
let nextQueueId = 1;
let lastHostPing = 0;
let activeHostSessionId = null;

function isHostActive() {
  return (Date.now() - lastHostPing < 8000);
}

let tournamentState = {
  active: false,
  mode: 'solo',
  totalRounds: 3,
  currentRound: 1,
  currentPlayerIdx: 0,
  players: [],
  setupPlayers: []
};

let recentReactions = [];
// Resumo de reações por cantor (27/12/2026): conta as reações durante a
// música atual, sem mexer na nota do canto.
const REACTION_EMOJIS = ['❤️','🔥','👏','😭','😴','👑'];
let currentPerformance = null; // { artist, track, url, singer, reactions:{emoji:n}, startedAt }
function emptyReactions() { const r={}; REACTION_EMOJIS.forEach(e=>r[e]=0); return r; }
function cleanReactions(v) {
  const r = emptyReactions();
  if (v && typeof v === 'object') for (const e of REACTION_EMOJIS) r[e] = Math.max(0, Math.min(9999, Math.round(Number(v[e]) || 0)));
  return r;
}
function reactionsTotal(r) { return REACTION_EMOJIS.reduce((a,e)=>a+((r&&r[e])||0),0); }

// Connected phones (cantores) + shared history/score (27/12/2026)
let connectedUsers = {}; // deviceId -> { name, lastSeen }
let globalHistory = [];  // { artist, track, url, singer, score, ts }
let lastScore = null;    // { singer, score, byName, ts }
function pruneConnected() {
  const now = Date.now();
  for (const id of Object.keys(connectedUsers)) {
    if (now - connectedUsers[id].lastSeen > 15000) delete connectedUsers[id];
  }
  return Object.entries(connectedUsers).map(([deviceId, u]) => ({ deviceId, name: u.name }));
}
function cleanName(v) { return String(v || '').trim().slice(0, 40); }

function readBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', chunk => body += chunk.toString());
    req.on('end', () => {
      try { resolve(JSON.parse(body)); } catch(e) { resolve({}); }
    });
  });
}

http.createServer((req, res) => {
  const urlObj = new URL(req.url, `http://${req.headers.host}`);
  
  // API Route: Server info
  if (urlObj.pathname === '/api/server-info' && req.method === 'GET') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.writeHead(200);
    res.end(JSON.stringify({ localIp: getLocalIp(), port: PORT }));
    return;
  }

  // API Route: Host locking
  if (urlObj.pathname === '/api/host' && req.method === 'POST') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Access-Control-Allow-Origin', '*');
    readBody(req).then(data => {
      const active = isHostActive();
      if (data.action === 'claim') {
        if (!active || activeHostSessionId === data.sessionId) {
          lastHostPing = Date.now();
          activeHostSessionId = data.sessionId || 'default';
          res.writeHead(200); res.end(JSON.stringify({ success: true }));
        } else {
          res.writeHead(403); res.end(JSON.stringify({ error: 'Já existe um Telão ativo.' }));
        }
      } else if (data.action === 'ping') {
        if (data.sessionId === activeHostSessionId) {
          lastHostPing = Date.now();
          res.writeHead(200); res.end(JSON.stringify({ success: true }));
        } else {
          res.writeHead(403); res.end(JSON.stringify({ error: 'Session ID inválido.' }));
        }
      } else if (data.action === 'release') {
        if (data.sessionId === activeHostSessionId || !active) {
          lastHostPing = 0;
          activeHostSessionId = null;
          res.writeHead(200); res.end(JSON.stringify({ success: true }));
        } else {
          res.writeHead(403); res.end(JSON.stringify({ error: 'Apenas o telão ativo pode liberar.' }));
        }
      } else {
        res.writeHead(400); res.end();
      }
    });
    return;
  }

  // API Route: Queue operations
  if (urlObj.pathname.startsWith('/api/queue')) {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

    if (urlObj.pathname === '/api/queue/pop' && req.method === 'POST') {
      readBody(req).then(data => {
        // Só o telão ativo pode avançar a fila (cantor não para/troca a música)
        if (isHostActive() && data.sessionId !== activeHostSessionId) {
          res.writeHead(403); res.end(JSON.stringify({ error: 'Só o telão pode iniciar/avançar a fila.' }));
          return;
        }
        const popped = globalQueue.shift() || null;
        res.writeHead(200); res.end(JSON.stringify(popped));
      });
      return;
    }

    if (urlObj.pathname === '/api/queue') {
      if (req.method === 'GET') {
        res.writeHead(200); res.end(JSON.stringify({
          queue: globalQueue,
          hostActive: isHostActive(),
          activeHostSessionId: activeHostSessionId,
          tournament: tournamentState,
          connected: pruneConnected(),
          history: globalHistory,
          lastScore: lastScore,
          nowPlaying: currentPerformance
        }));
        return;
      }
      if (req.method === 'POST') {
        readBody(req).then(data => {
          if (data.url) {
            globalQueue.push({ id: nextQueueId++, artist: data.artist||'?', track: data.track||'?', url: data.url, singer: cleanName(data.singer), rounds: data.rounds||'1', ownerId: String(data.ownerId||'').slice(0,64), ownerName: cleanName(data.ownerName) });
          }
          res.writeHead(200); res.end(JSON.stringify({ success: true }));
        });
        return;
      }
      if (req.method === 'DELETE') {
        const id = parseInt(urlObj.searchParams.get('id'), 10);
        const deviceId = urlObj.searchParams.get('deviceId') || '';
        const sessionId = urlObj.searchParams.get('sessionId') || '';
        const item = globalQueue.find(q => q.id === id);
        const isHost = isHostActive() && sessionId === activeHostSessionId;
        const isOwner = item && item.ownerId && item.ownerId === deviceId;
        if (item && !isHost && !isOwner) {
          res.writeHead(403); res.end(JSON.stringify({ error: 'Só quem pediu a música ou o telão pode removê-la.' }));
          return;
        }
        globalQueue = globalQueue.filter(q => q.id !== id);
        res.writeHead(200); res.end(JSON.stringify({ success: true }));
        return;
      }
    }
  }

  // API Route: Presence (nome do cantor ao conectar + lista de conectados)
  if (urlObj.pathname === '/api/presence' && req.method === 'POST') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Access-Control-Allow-Origin', '*');
    readBody(req).then(data => {
      const deviceId = String(data.deviceId || '').slice(0, 64);
      const name = cleanName(data.name);
      if (deviceId && name) connectedUsers[deviceId] = { name, lastSeen: Date.now() };
      res.writeHead(200); res.end(JSON.stringify({ success: true, connected: pruneConnected() }));
    });
    return;
  }

  // API Route: Shared history + score from a connected phone's microphone
  if ((urlObj.pathname === '/api/history' || urlObj.pathname === '/api/score') && req.method === 'POST') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Access-Control-Allow-Origin', '*');
    readBody(req).then(data => {
      const entry = {
        artist: String(data.artist || '?').slice(0, 80),
        track: String(data.track || '?').slice(0, 80),
        url: String(data.url || '').slice(0, 300),
        singer: cleanName(data.singer) || 'Anônimo',
        score: (data.score === null || data.score === undefined) ? null : Math.max(0, Math.min(100, Math.round(Number(data.score) || 0))),
        reactions: (data.reactions !== undefined) ? cleanReactions(data.reactions) : null,
        ts: Date.now()
      };
      // Nota pelo celular durante a música: anexa as reações até aqui
      if (entry.reactions === null && currentPerformance && currentPerformance.url === entry.url && currentPerformance.singer === entry.singer) {
        entry.reactions = { ...currentPerformance.reactions };
      }
      // Atualiza a entrada mais recente da mesma música/cantor em vez de duplicar
      const idx = globalHistory.findIndex(e => e.url === entry.url && e.singer === entry.singer);
      if (idx >= 0) {
        if (entry.score !== null) globalHistory[idx].score = entry.score;
        if (entry.reactions !== null && (reactionsTotal(entry.reactions) > 0 || entry.score !== null)) globalHistory[idx].reactions = entry.reactions;
        globalHistory[idx].ts = entry.ts;
      } else {
        if (entry.reactions === null) entry.reactions = emptyReactions();
        globalHistory.unshift(entry); globalHistory = globalHistory.slice(0, 60);
      }
      if (urlObj.pathname === '/api/score' && entry.score !== null) {
        lastScore = { singer: entry.singer, score: entry.score, byName: cleanName(data.byName), reactions: entry.reactions, ts: entry.ts };
      }
      res.writeHead(200); res.end(JSON.stringify({ success: true, history: globalHistory, lastScore }));
    });
    return;
  }

  // API Route: Música atual (para atribuir as reações ao cantor)
  if (urlObj.pathname === '/api/now-playing' && req.method === 'POST') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Access-Control-Allow-Origin', '*');
    readBody(req).then(data => {
      if (isHostActive() && data.sessionId !== activeHostSessionId) {
        res.writeHead(403); res.end(JSON.stringify({ error: 'Só o telão marca a música atual.' }));
        return;
      }
      if (data.action === 'start') {
        currentPerformance = {
          artist: String(data.artist || '?').slice(0, 80),
          track: String(data.track || '?').slice(0, 80),
          url: String(data.url || '').slice(0, 300),
          singer: cleanName(data.singer) || 'Anônimo',
          reactions: emptyReactions(),
          startedAt: Date.now()
        };
        res.writeHead(200); res.end(JSON.stringify({ success: true, nowPlaying: currentPerformance }));
      } else if (data.action === 'end') {
        const finished = currentPerformance;
        currentPerformance = null;
        res.writeHead(200); res.end(JSON.stringify({ success: true, performance: finished }));
      } else { res.writeHead(400); res.end(JSON.stringify({ error: 'action start|end' })); }
    });
    return;
  }

  // API Route: Live Audience Reactions
  if (urlObj.pathname.startsWith('/api/reaction')) {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

    if (req.method === 'POST') {
      readBody(req).then(data => {
        let counted = false;
        if (REACTION_EMOJIS.includes(data.emoji)) {
          recentReactions.push({ emoji: data.emoji, ts: Date.now() });
          // Só conta para o cantor se houver música tocando; fora disso é só animação
          if (currentPerformance) { currentPerformance.reactions[data.emoji]++; counted = true; }
        }
        res.writeHead(200); res.end(JSON.stringify({ success: true, counted, singer: currentPerformance ? currentPerformance.singer : null, reactions: currentPerformance ? currentPerformance.reactions : null }));
      });
      return;
    }

    if (req.method === 'GET') {
      const now = Date.now();
      const newReactions = recentReactions.filter(r => now - r.ts < 5000);
      recentReactions = []; // drain
      res.writeHead(200); res.end(JSON.stringify({ reactions: newReactions, nowPlaying: currentPerformance }));
      return;
    }
  }
  
  // API Route: Tournament Operations
  if (urlObj.pathname.startsWith('/api/tournament')) {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

    if (urlObj.pathname === '/api/tournament/setup' && req.method === 'POST') {
      readBody(req).then(data => {
        if (data.mode !== undefined) tournamentState.mode = data.mode;
        if (data.totalRounds !== undefined) tournamentState.totalRounds = parseInt(data.totalRounds, 10);
        if (data.setupPlayers !== undefined) tournamentState.setupPlayers = data.setupPlayers;
        res.writeHead(200); res.end(JSON.stringify({ success: true, tournament: tournamentState }));
      });
      return;
    }

    if (urlObj.pathname === '/api/tournament/start' && req.method === 'POST') {
      readBody(req).then(data => {
        tournamentState.active = true;
        tournamentState.mode = data.mode || tournamentState.mode || 'solo';
        tournamentState.totalRounds = parseInt(data.totalRounds, 10) || tournamentState.totalRounds || 3;
        tournamentState.currentRound = 1;
        tournamentState.currentPlayerIdx = 0;
        
        const playersArray = data.players || tournamentState.setupPlayers || [];
        tournamentState.players = playersArray.map(p => ({
          name: p.name || p,
          scores: [],
          totalScore: 0,
          songs: Array(tournamentState.totalRounds).fill(null)
        }));
        
        res.writeHead(200); res.end(JSON.stringify({ success: true, tournament: tournamentState }));
      });
      return;
    }

    if (urlObj.pathname === '/api/tournament/song' && req.method === 'POST') {
      readBody(req).then(data => {
        const { playerIdx, roundIdx, song } = data;
        if (tournamentState.active && tournamentState.players[playerIdx]) {
          tournamentState.players[playerIdx].songs[roundIdx] = {
            artist: song.artist || '?',
            track: song.track || '?',
            url: song.url
          };
          res.writeHead(200); res.end(JSON.stringify({ success: true, tournament: tournamentState }));
        } else {
          res.writeHead(400); res.end(JSON.stringify({ error: 'Nenhum torneio ativo ou jogador inválido.' }));
        }
      });
      return;
    }

    if (urlObj.pathname === '/api/tournament/state' && req.method === 'POST') {
      readBody(req).then(data => {
        if (tournamentState.active) {
          if (data.currentRound !== undefined) tournamentState.currentRound = data.currentRound;
          if (data.currentPlayerIdx !== undefined) tournamentState.currentPlayerIdx = data.currentPlayerIdx;
          if (data.players !== undefined) {
            data.players.forEach((p, idx) => {
              if (tournamentState.players[idx]) {
                tournamentState.players[idx].scores = p.scores || [];
                tournamentState.players[idx].totalScore = p.totalScore || 0;
              }
            });
          }
          res.writeHead(200); res.end(JSON.stringify({ success: true, tournament: tournamentState }));
        } else {
          res.writeHead(400); res.end(JSON.stringify({ error: 'Nenhum torneio ativo.' }));
        }
      });
      return;
    }

    if (urlObj.pathname === '/api/tournament/stop' && req.method === 'POST') {
      tournamentState = {
        active: false,
        mode: 'solo',
        totalRounds: 3,
        currentRound: 1,
        currentPlayerIdx: 0,
        players: []
      };
      res.writeHead(200); res.end(JSON.stringify({ success: true }));
      return;
    }
  }

  // API Route: YouTube search
  if (urlObj.pathname === '/api/search-yt') {
    const q = urlObj.searchParams.get('q');
    if (!q) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Query parameter q is required' }));
      return;
    }
    
    // Auto append "karaoke" to guarantee relevant videos
    const searchQuery = `${q} karaoke`;
    const ytUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(searchQuery)}`;
    
    fetch(ytUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/115.0.0.0 Safari/537.36',
        'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8'
      }
    })
    .then(r => r.text())
    .then(html => {
      let videos = [];
      
      // Try to parse ytInitialData JSON embedded block in HTML
      const match = html.match(/var ytInitialData\s*=\s*({.*?});<\/script>/s) || 
                    html.match(/window\["ytInitialData"\]\s*=\s*({.*?});<\/script>/s);
      
      if (match) {
        try {
          const json = JSON.parse(match[1]);
          const items = json.contents.twoColumnSearchResultRenderer.primaryContents.sectionListRenderer.contents[0].itemSectionRenderer.contents;
          
          for (let item of items) {
            if (item.videoRenderer) {
              const vr = item.videoRenderer;
              const videoId = vr.videoId;
              const title = vr.title?.runs?.[0]?.text || '';
              const channel = vr.ownerText?.runs?.[0]?.text || '';
              const duration = vr.lengthText?.simpleText || '';
              const thumb = vr.thumbnail?.thumbnails?.[0]?.url || '';
              
              if (videoId && title) {
                videos.push({ videoId, title, channel, duration, thumb });
              }
            }
            if (videos.length >= 15) break;
          }
        } catch (e) {
          console.error("JSON parsing error:", e);
        }
      }
      
      // Regex fallback if JSON block match failed or empty
      if (videos.length === 0) {
        const regex = /"videoRenderer":\s*\{\s*"videoId":\s*"([a-zA-Z0-9_-]{11})".*?"title":\s*\{\s*"runs":\s*\[\s*\{\s*"text":\s*"([^"]+)"/g;
        let m;
        while ((m = regex.exec(html)) !== null && videos.length < 15) {
          const videoId = m[1];
          const title = m[2].replace(/\\u0026/g, '&');
          if (videoId && title && !videos.some(v => v.videoId === videoId)) {
            videos.push({
              videoId,
              title,
              channel: 'YouTube',
              duration: '',
              thumb: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`
            });
          }
        }
      }
      
      // Filter out non-embeddable videos by checking YouTube's oembed endpoint
      Promise.all(videos.map(async (v) => {
        try {
          const r = await fetch(`https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${v.videoId}&format=json`);
          if (r.status === 200) return v;
          return null;
        } catch (e) {
          return v; // assume valid if network error
        }
      }))
      .then(results => {
        let validVideos = results.filter(v => v !== null).slice(0, 5); // Take top 5 valid
        
        // Fallback: if all failed validation (rare), just return original top 5
        if (validVideos.length === 0 && videos.length > 0) {
          validVideos = videos.slice(0, 5);
        }

        res.writeHead(200, { 
          'Content-Type': 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*'
        });
        res.end(JSON.stringify({ videos: validVideos }));
      });
    })
    .catch(err => {
      console.error(err);
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err.message }));
    });
    return;
  }

  // Serve static files
  let pathname = urlObj.pathname === '/' ? 'index.html' : urlObj.pathname;
  let filePath = path.join(DIR, pathname);
  const ext = path.extname(filePath);
  
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': mime[ext] || 'text/plain' });
    res.end(data);
  });
}).listen(PORT, () => {
  const localIp = getLocalIp();
  console.log(`\n🎤 KaraokêApp rodando localmente em: http://localhost:${PORT}`);
  console.log(`🎤 Na sua rede local (para o celular): http://${localIp}:${PORT}\n`);
  console.log('Pressione Ctrl+C para parar.\n');
});
