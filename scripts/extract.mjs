// Ouvre la page embed dans Chromium headless, capture le M3U8, le teste depuis le runner,
// puis écrit results/<rid>.json :  { m3u8, all, check, referer, at }  ou  { error, at }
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

// Quoi qu'il arrive, un fichier résultat est écrit
process.on('unhandledRejection', (e) => { console.error(e); fail(e?.message || e); process.exit(0); });
process.on('uncaughtException', (e) => { console.error(e); fail(e?.message || e); process.exit(0); });

if (!/^https?:\/\//i.test(embed)) { fail('URL invalide'); process.exit(0); }

const embedOrigin = new URL(embed).origin + '/';
const vid = (embed.match(/(?:embed-|\/embed\/|\/e\/|\/w\/|\/v\/)([a-z0-9]{8,16})/i) || [])[1] || null;

const TOTAL_MS = 100_000;
const GRACE_MS = 5_000;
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
const score = (u) =>
  (vid && u.includes(vid) ? 100 : 0) + (/master\.m3u8/i.test(u) ? 20 : 0) + (/urlset/i.test(u) ? 10 : 0) + (/[?&]t=/.test(u) ? 5 : 0);

const browser = await chromium.launch({
  headless: true,
  args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio', '--disable-blink-features=AutomationControlled', '--no-sandbox'],
});

let ctx, page;

// Teste un lien depuis le runner : "200 ok" = playlist lisible
async function probe(url, referer) {
  try {
    const r = await ctx.request.get(url, {
      headers: { Referer: referer, Origin: referer.replace(/\/$/, '') },
      timeout: 15_000,
    });
    const body = (await r.text()).slice(0, 7);
    return r.status() + (body.startsWith('#EXTM3U') ? ' ok' : '');
  } catch (e) { return 'erreur'; }
}

try {
  ctx = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    viewport: { width: 1280, height: 720 },
    locale: 'fr-FR',
    timezoneId: 'Europe/Paris',
  });
  await ctx.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    Object.defineProperty(navigator, 'languages', { get: () => ['fr-FR', 'fr', 'en-US', 'en'] });
    Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
    window.chrome = window.chrome || { runtime: {} };
  });
  ctx.on('request', (r) => note(r.url(), 'req'));
  ctx.on('response', (r) => note(r.url(), 'res'));

  page = await ctx.newPage();
  ctx.on('page', (p) => { if (p !== page) p.close().catch(() => {}); });

  let navStatus = '?';
  const navRes = await page.goto(embed, { waitUntil: 'domcontentloaded', timeout: 45_000 })
    .catch((e) => { console.log('goto:', e.message); navStatus = 'échec ' + e.message.slice(0, 40); return null; });
  if (navRes) navStatus = String(navRes.status());

  const t0 = Date.now();
  let tries = 0;
  while (Date.now() - t0 < TOTAL_MS) {
    if (goodAt && Date.now() - goodAt > GRACE_MS) break;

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

  if (good.size) {
    const list = [...good].sort((a, b) => score(b) - score(a));
    const best = list[0];
    // Test depuis l'IP du runner, avec le Referer de l'embed puis celui du serveur de flux
    const check = {
      refEmbed: await probe(best, embedOrigin),
      refStream: await probe(best, new URL(best).origin + '/'),
    };
    console.log('contrôle runner :', check);
    finish({ m3u8: best, all: list, check, referer: embedOrigin });
  } else if (decoys.size) {
    fail('Seul un flux leurre a été vu (' + [...decoys][0].slice(0, 90) + ') : l\'hébergeur détecte le navigateur');
  } else {
    let title = '', text = '';
    try { title = await page.title(); } catch {}
    try { text = (await page.evaluate(() => document.body?.innerText || '')).replace(/\s+/g, ' ').slice(0, 100); } catch {}
    fail(`Aucun M3U8 capturé [HTTP ${navStatus}] [titre: ${title.slice(0, 50)}] [texte: ${text}] [requêtes: ${log.length}]`);
  }
} catch (e) {
  try { await page?.screenshot({ path: 'debug/page.png' }); } catch {}
  fail(e.message || e);
} finally {
  await browser.close().catch(() => {});
}
