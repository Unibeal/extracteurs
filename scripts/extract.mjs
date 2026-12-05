// Ouvre la page embed dans Chromium headless, écoute le réseau et note tous les M3U8 vus.
// Écrit results/<rid>.txt : une URL par ligne, ou "ERROR <message>".
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';

const embed = (process.env.EMBED_URL || '').trim();
const rid = (process.env.RID || '').trim();

if (!/^[A-Za-z0-9_-]{1,80}$/.test(rid)) { console.error('rid invalide'); process.exit(1); }
mkdirSync('results', { recursive: true });
const out = `results/${rid}.txt`;
const finish = (txt) => { writeFileSync(out, txt.trim() + '\n'); console.log('→', out, '\n' + txt); };

if (!/^https?:\/\//i.test(embed)) { finish('ERROR URL invalide'); process.exit(0); }

const TOTAL_MS = 90_000;     // durée max d'écoute
const GRACE_MS = 6_000;      // attente après le premier M3U8 pour récupérer le "bon" (master) lien
const found = new Set();
let firstAt = 0;

const isM3u8 = (u) => /\.m3u8(\?|$|#)/i.test(u) || /\/hls[^?]*\/master/i.test(u);
const note = (u) => { if (isM3u8(u) && !found.has(u)) { found.add(u); if (!firstAt) firstAt = Date.now(); console.log('M3U8 :', u); } };

const browser = await chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio'] });
try {
  const ctx = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    viewport: { width: 1280, height: 720 },
    locale: 'fr-FR',
  });
  ctx.on('request', (r) => note(r.url()));
  ctx.on('response', (r) => note(r.url()));

  // Ferme les pop-ups / onglets publicitaires
  ctx.on('page', async (p) => { if (p !== page) { try { await p.close(); } catch {} } });

  const page = await ctx.newPage();
  await page.goto(embed, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch((e) => console.log('goto:', e.message));

  const t0 = Date.now();
  let clicks = 0;
  while (Date.now() - t0 < TOTAL_MS) {
    if (firstAt && Date.now() - firstAt > GRACE_MS) break;

    if (!firstAt && clicks < 12) {
      clicks++;
      // Tente de lancer la lecture : bouton play, vidéo, overlay, dans la page et dans les iframes
      for (const f of page.frames()) {
        try {
          await f.evaluate(() => {
            const v = document.querySelector('video'); if (v) { v.muted = true; v.play().catch(() => {}); }
            const sel = ['.jw-icon-display', '.vjs-big-play-button', '.plyr__control--overlaid', '[class*=play i]', 'button[aria-label*=play i]', '#player', 'video'];
            for (const s of sel) { const el = document.querySelector(s); if (el) { el.click(); break; } }
          });
        } catch {}
      }
      try { await page.mouse.click(640, 360); } catch {}
    }
    await page.waitForTimeout(1500);
  }

  if (!found.size) finish('ERROR Aucun M3U8 capturé');
  else finish([...found].join('\n'));
} catch (e) {
  finish('ERROR ' + String(e.message || e).slice(0, 150).replace(/\s+/g, ' '));
} finally {
  await browser.close();
}
