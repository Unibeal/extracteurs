// Proxy façon « api.cinova.online/proxy » — à héberger sur un serveur dont l'IP est acceptée par l'hébergeur vidéo.
//   GET /proxy/<adresse>        ou   GET /?url=<adresse encodée>   → renvoie la page telle quelle (CORS ouvert)
//   GET /extract?url=<embed>                                        → { status, url, type } : lien M3U8/MP4 trouvé dans la page
//   GET /                                                           → "ok"
// Variables : PORT (défaut 8787), ALLOW (regex des domaines autorisés), ALLOW_PRIVATE=1 (tests seulement)
import http from 'node:http';

const PORT = Number(process.env.PORT) || 8787;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
// Évite d'être un proxy ouvert à tout internet : seuls ces hébergeurs vidéo sont autorisés (ALLOW='.*' pour tout autoriser)
const ALLOW = new RegExp(
  process.env.ALLOW ||
    'uqload|vidmoly|voe|dood|d0o0d|streamtape|filemoon|mixdrop|vidoza|upstream|sibnet|mp4upload|streamwish|vidhide|luluvdo|supervideo|vtube|streamlare|embedrise|fembed',
  'i'
);
const PRIVATE = /^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.|\[)/i;
const MAX_BYTES = 8 * 1024 * 1024;
const BAD = /\/(promo|taunt|ads?|pub|trailer)\//i;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Private-Network': 'true',
};
const send = (res, code, body, type = 'text/plain; charset=utf-8') => {
  res.writeHead(code, { ...CORS, 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
};
const json = (res, code, o) => send(res, code, JSON.stringify(o), 'application/json');

// ── Extraction : décompresse le JS packé (Dean Edwards) puis cherche .m3u8 / .mp4 ──
function unpackAll(html) {
  const out = [];
  const re = /}\('((?:[^'\\]|\\.)*)',\s*(\d+),\s*(\d+),\s*'((?:[^'\\]|\\.)*)'\.split\('\|'\)/g;
  let m;
  while ((m = re.exec(html))) {
    try {
      const p = m[1].replace(/\\'/g, "'").replace(/\\\\/g, '\\');
      const a = +m[2]; let c = +m[3]; const k = m[4].split('|');
      const e = (n) => (n < a ? '' : e(Math.floor(n / a))) + ((n = n % a) > 35 ? String.fromCharCode(n + 29) : n.toString(36));
      const d = {};
      while (c--) d[e(c)] = k[c] || e(c);
      out.push(p.replace(/\b\w+\b/g, (w) => (Object.prototype.hasOwnProperty.call(d, w) ? d[w] : w)));
    } catch { /* ignore */ }
  }
  return out.join('\n');
}
function findSources(text) {
  const t = text.replace(/\\\//g, '/').replace(/&amp;/g, '&').replace(/\\u0026/g, '&');
  const grab = (ext) =>
    [...t.matchAll(new RegExp('https?:\\/\\/[^\\s"\'<>\\\\]+?\\.' + ext + '[^\\s"\'<>\\\\]*', 'gi'))].map((x) => x[0]).filter((u) => !BAD.test(u));
  const score = (u) => (/master\.m3u8/i.test(u) ? 20 : 0) + (/urlset/i.test(u) ? 10 : 0) + (/[?&]t=/.test(u) ? 5 : 0);
  return { m3u8: [...new Set(grab('m3u8'))].sort((a, b) => score(b) - score(a)), mp4: [...new Set(grab('mp4'))] };
}

async function getPage(t) {
  const r = await fetch(t, {
    redirect: 'follow',
    signal: AbortSignal.timeout(20_000),
    headers: {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'fr-FR,fr;q=0.9,en;q=0.7',
      Referer: t.origin + '/',
    },
  });
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > MAX_BYTES) throw new Error('réponse trop grosse');
  return { r, buf };
}

function parseTarget(req) {
  const u = new URL(req.url, 'http://localhost');
  let target = u.searchParams.get('url') || '';
  if (!target && u.pathname.startsWith('/proxy/')) target = decodeURIComponent(req.url.slice('/proxy/'.length));
  return { u, target };
}
function checkTarget(target) {
  let t;
  try { t = new URL(target); } catch { return { err: [400, 'url invalide'] }; }
  if (!/^https?:$/.test(t.protocol)) return { err: [400, 'url invalide'] };
  if (!process.env.ALLOW_PRIVATE && PRIVATE.test(t.hostname)) return { err: [403, 'adresse refusée'] };
  if (!ALLOW.test(t.hostname)) return { err: [403, 'domaine non autorisé (variable ALLOW)'] };
  return { t };
}

http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
  if (req.method !== 'GET') return send(res, 405, 'GET seulement');

  const { u, target } = parseTarget(req);
  if (u.pathname === '/' && !target) return send(res, 200, 'ok');

  const { t, err } = checkTarget(target);
  if (err) return send(res, err[0], err[1]);

  try {
    const { r, buf } = await getPage(t);
    console.log(r.status, u.pathname.startsWith('/extract') ? 'extract' : 'proxy', t.href.slice(0, 100), buf.length + ' octets');

    if (u.pathname.startsWith('/extract')) {
      const html = buf.toString('utf8');
      const { m3u8, mp4 } = findSources(html + '\n' + unpackAll(html));
      const url = m3u8[0] || mp4[0];
      if (!url) {
        const txt = html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 110);
        return json(res, 200, { status: 'miss', reason: `aucune source dans la page [HTTP ${r.status}] ${txt}` });
      }
      return json(res, 200, { status: 'done', url, type: m3u8[0] ? 'hls' : 'mp4' });
    }

    res.writeHead(r.status, { ...CORS, 'Content-Type': r.headers.get('content-type') || 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(buf);
  } catch (e) {
    console.log('ERREUR', t.href.slice(0, 100), e.message);
    send(res, 502, 'erreur : ' + e.message);
  }
}).listen(PORT, '0.0.0.0', () => console.log('Proxy prêt sur le port ' + PORT));
