// Ouvre la page embed dans Chromium headless, capture le flux (m3u8 de préférence, sinon mp4), le teste,
// puis écrit results/<rid>.json :  { m3u8, type, all, check, referer, at }  ou  { error, at }
// Traces dans debug/ : page.png, page.html, requests.txt, console.txt
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';

const embed = (process.env.EMBED_URL || '').trim();
const rid = (process.env.RID || '').trim();

if (!/^[A-Za-z0-9_-]{1,80}$/.test(rid)) { console.error('rid invalide'); process.exit(1); }
mkdirSync('results', { recursive: true });
mkdirSync('debug', { recursive: true });
const out = `results/${rid}.json`;

let written = false;
const finish = (obj) => {
  if (written) return; written = true;
  writeFileSync(out, JSON.stringify({ ...obj, at: Date.now() }));
  console.log('→', out, JSON.stringify(obj).slice(0, 600));
};
const fail = (m) => finish({ error: String(m || 'erreur').replace(/\s+/g, ' ').slice(0, 300) });

process.on('unhandledRejection', (e) => { console.error(e); fail(e?.message || e); process.exit(0); });
process.on('uncaughtException', (e) => { console.error(e); fail(e?.message || e); process.exit(0); });

if (!/^https?:\/\//i.test(embed)) { fail('URL invalide'); process.exit(0); }

const embedOrigin = new URL(embed).origin + '/';
const vid = (embed.match(/(?:embed-|\/embed\/|\/e\/|\/w\/|\/v\/)([a-z0-9]{8,16})/i) || [])[1] || null;

const GRACE_MS = 5_000;                       // attente après un bon flux (pour voir un éventuel master)
const ATTEMPT_MS = 50_000;                    // durée max par tentative
const REFERERS = [undefined, process.env.REF_URL || 'https://www.google.com/'];   // tentative 1 : direct, 2 : avec Referer

const isDecoy = (u) => /\/(promo|taunt|ads?|pub|trailer)\//i.test(u);
const isHls = (u) => /\.m3u8(\?|$|#)/i.test(u);
const isMp4 = (u) => /\.mp4(\?|$|#)/i.test(u);

const good = new Set(), decoys = new Set(), allReq = [], cons = [];
let goodAt = 0;
const note = (u, src) => {
  if (!isHls(u) && !isMp4(u)) return;
  if (isDecoy(u)) { if (!decoys.has(u)) { decoys.add(u); console.log('leurre ignoré :', u); } return; }
  if (!good.has(u)) { good.add(u); if (!goodAt) goodAt = Date.now(); console.log('flux (' + src + ') :', u); }
};
const score = (u) =>
  (isHls(u) ? 50 : 0) + (vid && u.includes(vid) ? 100 : 0) + (/master\.m3u8/i.test(u) ? 20 : 0) + (/urlset/i.test(u) ? 10 : 0) + (/[?&]t=/.test(u) ? 5 : 0);

const browser = await chromium.launch({
  headless: process.env.HEADED !== '1',
  args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio', '--disable-blink-features=AutomationControlled', '--no-sandbox'],
});

let ctx, page;
let creating = false;   // vrai pendant qu'on crée NOTRE page (sinon le filtre anti-popups la fermerait)
const DEAD = /cannot be played|102630|has been (deleted|removed)|file (was )?(deleted|removed|not found)|video not found/i;

async function probe(url, referer) {
  try {
    const r = await ctx.request.get(url, {
      headers: { Referer: referer, Origin: referer.replace(/\/$/, ''), Range: 'bytes=0-1023' },
      timeout: 15_000,
    });
    const body = (await r.text()).slice(0, 7);
    return r.status() + (body.startsWith('#EXTM3U') ? ' ok' : '');
  } catch (e) { return 'erreur'; }
}

async function pageText(p) {
  try { return (await p.evaluate(() => document.body?.innerText || '')).replace(/\s+/g, ' ').trim(); } catch { return ''; }
}

// Une tentative : ouvre l'embed, clique sur lecture, cherche un flux. Renvoie l'état final de la page.
async function attempt(referer) {
  if (page) await page.close().catch(() => {});
  creating = true;
  try { page = await ctx.newPage(); } finally { creating = false; }
  const cur = page;
  try {
    const cdp = await ctx.newCDPSession(cur);
    await cdp.send('Network.enable');
    cdp.on('Network.requestWillBeSent', (e) => { if (allReq.length < 1500) allReq.push('REQ ' + e.request.url); note(e.request.url, 'cdp'); });
    cdp.on('Network.responseReceived', (e) => {
      const mt = e.response.mimeType || '', u = e.response.url;
      if (allReq.length < 1500) allReq.push(`RES ${e.response.status} ${mt} ${u}`);
      if (/mpegurl|video\/mp4/i.test(mt)) note(u + (isHls(u) || isMp4(u) ? '' : '#.' + (/mpegurl/i.test(mt) ? 'm3u8' : 'mp4')), 'mime');
    });
  } catch (e) { console.log('CDP:', e.message); }
  cur.on('console', (m) => cons.push(`[${m.type()}] ${m.text()}`.slice(0, 300)));
  cur.on('pageerror', (e) => cons.push('[pageerror] ' + String(e.message || e).slice(0, 300)));

  let navStatus = '?';
  const res = await cur.goto(embed, { waitUntil: 'domcontentloaded', timeout: 45_000, ...(referer ? { referer } : {}) })
    .catch((e) => { console.log('goto:', e.message); navStatus = 'échec ' + e.message.slice(0, 40); return null; });
  if (res) navStatus = String(res.status());

  const t0 = Date.now();
  let tries = 0, dead = false;
  while (Date.now() - t0 < ATTEMPT_MS) {
    if (goodAt && Date.now() - goodAt > GRACE_MS) break;

    if (!goodAt) {
      tries++;
      for (const f of cur.frames()) {
        try {
          await f.evaluate(() => {
            const v = document.querySelector('video'); if (v) { v.muted = true; v.play().catch(() => {}); }
            for (const s of ['.jw-icon-display', '.jw-display-icon-container', '.vjs-big-play-button', '.plyr__control--overlaid', 'button[aria-label*=play i]', '[class*=play i]', '#player', 'video']) {
              const el = document.querySelector(s); if (el) { el.click(); break; }
            }
          });
        } catch {}
        if (tries % 3 === 1) {
          try {
            const html = (await f.content()).replace(/\\\//g, '/').replace(/&amp;/g, '&');
            for (const m of html.matchAll(/https?:\/\/[^\s"'<>\\]+?\.(?:m3u8|mp4)[^\s"'<>\\]*/gi)) note(m[0], 'html');
          } catch {}
        }
        try { const src = await f.evaluate(() => { const v = document.querySelector('video'); return v ? (v.currentSrc || v.src || '') : ''; }); if (src) note(src, 'video'); } catch {}
      }
      try { await cur.mouse.click(640, 360); } catch {}

      // Lecteur en erreur et aucun flux vu après ~6 s : inutile d'attendre davantage
      if (tries >= 4 && DEAD.test(await pageText(cur))) { dead = true; break; }
    }
    await cur.waitForTimeout(1500);
  }
  return { navStatus, dead };
}

try {
  ctx = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    viewport: { width: 1280, height: 720 },
    locale: 'fr-FR',
    timezoneId: 'Europe/Paris',
    recordHar: { path: 'debug/network.har', content: 'omit' },
  });
  await ctx.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    Object.defineProperty(navigator, 'languages', { get: () => ['fr-FR', 'fr', 'en-US', 'en'] });
    Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
    window.chrome = window.chrome || { runtime: {} };
  });
  ctx.on('request', (r) => { if (allReq.length < 400) allReq.push(r.method() + ' ' + r.url()); note(r.url(), 'req'); });
  ctx.on('response', (r) => { note(r.url(), 'res'); const ct = r.headers()['content-type'] || ''; if (/mpegurl|video\/mp4/i.test(ct)) note(r.url() + (isHls(r.url()) || isMp4(r.url()) ? '' : '#.' + (/mpegurl/i.test(ct) ? 'm3u8' : 'mp4')), 'type'); });
  ctx.on('page', (p) => { if (!creating && p !== page) p.close().catch(() => {}); });

  let last = { navStatus: '?', dead: false };
  for (let i = 0; i < REFERERS.length && !good.size; i++) {
    console.log(`tentative ${i + 1}/${REFERERS.length}` + (REFERERS[i] ? ' (Referer ' + REFERERS[i] + ')' : ''));
    last = await attempt(REFERERS[i]);
  }

  // Traces de debug
  await page.screenshot({ path: 'debug/page.png' }).catch(() => {});
  try { writeFileSync('debug/page.html', await page.content()); } catch {}
  writeFileSync('debug/requests.txt', allReq.join('\n') + '\n');
  writeFileSync('debug/console.txt', cons.join('\n') + '\n');

  // Résumé réseau dans le log du run (ce que dit Uqload, sans ouvrir l'artifact)
  try {
    const host = new URL(embed).hostname.split('.').slice(-2).join('.');
    const mine = allReq.filter((l) => l.includes(host));
    console.log(`--- requêtes vers ${host} (${mine.length}) ---`);
    mine.slice(0, 80).forEach((l) => console.log(l.slice(0, 220)));
    const errs = allReq.filter((l) => /^RES [45]\d\d /.test(l) && !l.includes(host));
    console.log(`--- autres réponses en erreur (${errs.length}) ---`);
    errs.slice(0, 15).forEach((l) => console.log(l.slice(0, 160)));
    console.log('--- console de la page ---');
    cons.slice(-15).forEach((l) => console.log(l));
  } catch {}

  if (good.size) {
    const list = [...good].map((u) => u.replace(/#\.(m3u8|mp4)$/, '')).sort((a, b) => score(b) - score(a));
    const best = list[0];
    const check = {
      refEmbed: await probe(best, embedOrigin),
      refStream: await probe(best, new URL(best).origin + '/'),
    };
    console.log('contrôle runner :', check);
    finish({ m3u8: best, type: isHls(best) ? 'hls' : 'mp4', all: list, check, referer: embedOrigin });
  } else if (decoys.size) {
    fail('Seul un flux leurre a été vu (' + [...decoys][0].slice(0, 90) + ') : l\'hébergeur détecte le navigateur');
  } else {
    let title = ''; try { title = await page.title(); } catch {}
    const text = (await pageText(page)).slice(0, 110);
    const cause = last.dead ? 'lecteur en erreur' : 'aucun flux';
    fail(`${cause} [HTTP ${last.navStatus}] [titre: ${title.slice(0, 50)}] [texte: ${text}] [requêtes: ${allReq.length}]`);
  }
} catch (e) {
  try { await page?.screenshot({ path: 'debug/page.png' }); } catch {}
  fail(e.message || e);
} finally {
  await ctx?.close().catch(() => {});
  await browser.close().catch(() => {});
}
