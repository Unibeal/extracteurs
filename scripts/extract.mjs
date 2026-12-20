// Ouvre la page embed dans Chromium headless, écoute le réseau et note les M3U8 vus.
// Écrit results/<rid>.txt : une URL par ligne (le bon flux en premier), ou "ERROR <message>".
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';

const embed = (process.env.EMBED_URL || '').trim();
const rid = (process.env.RID || '').trim();

if (!/^[A-Za-z0-9_-]{1,80}$/.test(rid)) { console.error('rid invalide'); process.exit(1); }
mkdirSync('results', { recursive: true });
mkdirSync('debug', { recursive: true });
const out = `results/${rid}.txt`;
let written = false;
const finish = (txt) => { if (written) return; written = true; writeFileSync(out, txt.trim() + '\n'); console.log('→', out, '\n' + txt); };

// Quoi qu'il arrive, un fichier résultat est écrit (sinon l'extracteur attend 6 min dans le vide)
process.on('unhandledRejection', (e) => { console.error('unhandledRejection', e); finish('ERROR ' + String(e?.message || e).slice(0, 150)); process.exit(0); });
process.on('uncaughtException', (e) => { console.error('uncaughtException', e); finish('ERROR ' + String(e?.message || e).slice(0, 150)); process.exit(0); });

if (!/^https?:\/\//i.test(embed)) { finish('ERROR URL invalide'); process.exit(0); }

const idMatch = embed.match(/(?:embed-|\/embed\/|\/e\/|\/w\/|\/v\/)([a-z0-9]{8,16})/i);
const vid = idMatch ? idMatch[1] : null;

const TOTAL_MS = 100_000;   // durée max
const GRACE_MS = 5_000;     // attente après un bon flux (pour voir un éventuel master/urlset)
const isDecoy = (u) => /\/(promo|taunt|ads?|pub|trailer)\//i.test(u);
const isM3u8 = (u) => /\.m3u8(\?|$|#)/i.test(u);

const good = new Set(), decoys = new Set(), log = [];
let goodAt = 0;
const note = (u, src) => {
  if (!isM3u8(u)) return;
  log.push(`${src} ${u}`);
  if (isDecoy(u)) { if (!decoys.has(u)) { decoys.add(u); console.log('leurre ignoré :', u); } return; }
  if (!good.has(u)) { good.add(u); if (!goodAt) goodAt = Date.now(); console.log('M3U8 :', u); }
};
const score = (u) => (vid && u.includes(vid) ? 100 : 0) + (/master\.m3u8/i.test(u) ? 20 : 0) + (/urlset/i.test(u) ? 10 : 0) + (/[?&]t=/.test(u) ? 5 : 0);

const browser = await chromium.launch({
  headless: true,
  args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio', '--disable-blink-features=AutomationControlled', '--no-sandbox'],
});
let page;
try {
  const ctx = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    viewport: { width: 1280, height: 720 },
    locale: 'fr-FR',
    timezoneId: 'Europe/Paris',
  });
  // Masque les marqueurs les plus courants de navigateur automatisé
  await ctx.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    Object.defineProperty(navigator, 'languages', { get: () => ['fr-FR', 'fr', 'en-US', 'en'] });
    Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
    window.chrome = window.chrome || { runtime: {} };
  });
  ctx.on('request', (r) => note(r.url(), 'req'));
  ctx.on('response', (r) => note(r.url(), 'res'));

  page = await ctx.newPage();
  // Ferme les pop-ups / onglets publicitaires
  ctx.on('page', (p) => { if (p !== page) p.close().catch(() => {}); });

  // L'embed doit être AFFICHÉ dans une page (iframe), comme sur un vrai site : c'est dans ce contexte que le lecteur charge son flux.
  // La page hôte est servie en local par Playwright sous l'adresse HOST_URL (le Referer de l'embed sera cette adresse).
  const HOST = (process.env.HOST_URL || 'https://marxist-beige-tlqaymgn.edgeone.dev/').trim().replace(/\/?$/, '/');
  const safe = embed.replace(/"/g, '%22').replace(/</g, '%3C');
  await page.route(HOST, (r) => r.fulfill({
    status: 200, contentType: 'text/html; charset=utf-8',
    body: '<!doctype html><html><head><meta charset="utf-8"><title>player</title></head><body style="margin:0;background:#000">' +
          '<iframe src="' + safe + '" allow="autoplay; fullscreen; encrypted-media" allowfullscreen style="position:fixed;inset:0;width:100%;height:100%;border:0"></iframe></body></html>',
  }));
  let navStatus = 'iframe';
  await page.goto(HOST, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch((e) => { console.log('goto:', e.message); navStatus = 'échec ' + e.message.slice(0, 40); });

  const t0 = Date.now();
  let tries = 0, direct = false;
  while (Date.now() - t0 < TOTAL_MS) {
    if (goodAt && Date.now() - goodAt > GRACE_MS) break;
    if (!goodAt && !direct && Date.now() - t0 > 55_000) {
      direct = true; navStatus = 'direct';
      console.log('aucun flux via iframe → ouverture directe de l\'embed');
      await page.goto(embed, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch((e) => console.log('goto direct:', e.message));
    }

    if (!goodAt) {
      tries++;
      for (const f of page.frames()) {
        try {
          await f.evaluate(() => {
            const v = document.querySelector('video'); if (v) { v.muted = true; v.play().catch(() => {}); }
            for (const s of ['.jw-icon-display', '.jw-display-icon-container', '.vjs-big-play-button', '.plyr__control--overlaid', 'button[aria-label*=play i]', '[class*=play i]', '#player', 'video']) {
              const el = document.querySelector(s); if (el) { el.click(); break; }
            }
          });
        } catch {}
        // Lecture directe du HTML de chaque frame (sources JS en clair)
        if (tries % 3 === 1) {
          try {
            const html = await f.content();
            for (const m of html.matchAll(/https?:\\?\/\\?\/[^\s"'<>\\]+?\.m3u8[^\s"'<>]*/gi)) note(m[0].replace(/\\/g, '').replace(/&amp;/g, '&'), 'html');
          } catch {}
        }
        try { const cur = await f.evaluate(() => document.querySelector('video')?.currentSrc || ''); if (cur) note(cur, 'video'); } catch {}
      }
      try { await page.mouse.click(640, 360); } catch {}
    }
    await page.waitForTimeout(1500);
  }

  await page.screenshot({ path: 'debug/page.png' }).catch(() => {});
  writeFileSync('debug/network.txt', log.join('\n') + '\n');

  if (good.size) finish([...good].sort((a, b) => score(b) - score(a)).join('\n'));
  else if (decoys.size) finish('ERROR Seul un flux leurre a été vu (' + [...decoys][0].slice(0, 90) + ') — hébergeur qui détecte le navigateur');
  else {
    let title = '', text = '';
    try { title = await page.title(); } catch {}
    try { text = (await page.evaluate(() => document.body?.innerText || '')).replace(/\s+/g, ' ').slice(0, 100); } catch {}
    finish(`ERROR Aucun M3U8 capturé [HTTP ${navStatus}] [titre: ${title.slice(0, 50)}] [texte: ${text}] [requêtes: ${log.length}]`);
  }
} catch (e) {
  try { await page?.screenshot({ path: 'debug/page.png' }); } catch {}
  finish('ERROR ' + String(e.message || e).slice(0, 150).replace(/\s+/g, ' '));
} finally {
  await browser.close().catch(() => {});
}
