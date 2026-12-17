import { createCanvas, GlobalFonts, loadImage } from '@napi-rs/canvas';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..', '..');
const ASSETS = path.join(ROOT, 'assets', 'cards');
const PUBLIC_CARDS = path.join(ROOT, 'src', 'web', 'public', 'cards');

mkdirSync(PUBLIC_CARDS, { recursive: true });

const BRAND = '#4641d9';
const BRAND_DEEP = '#2a2470';
const LOGO = 'logo.png';

let fontsDone = false;
function registerFonts() {
  if (fontsDone) return;
  const dir = '/usr/share/fonts/truetype/dejavu';
  for (const [file, alias] of [
    ['DejaVuSans.ttf', 'Voicey'],
    ['DejaVuSans-Bold.ttf', 'VoiceyBold'],
  ]) {
    try {
      GlobalFonts.registerFromPath(path.join(dir, file), alias);
    } catch (err) {
      console.warn('[Voicey] Voice XP: could not register font', file, err?.message ?? err);
    }
  }
  fontsDone = true;
}

async function tryImage(file) {
  try {
    return await loadImage(path.join(ASSETS, file));
  } catch {
    return null;
  }
}

/**
 * Writes the PNG under a name that carries a short content hash, and removes the
 * previous file for the same key. Fluxer and Cloudflare cache these images, so a
 * reused name can keep showing an old card for hours.
 */
let lastPruneAt = 0;

function publish(key, buffer) {
  const hash = createHash('sha1').update(buffer).digest('hex').slice(0, 10);
  const fileName = `${key}-${hash}.png`;
  const full = path.join(PUBLIC_CARDS, fileName);
  writeFileSync(full, buffer);

  // Old cards are NOT deleted when a new one is rendered: a card already posted
  // in a channel keeps pointing at its own file name, and removing it would
  // leave a broken image in that message. Prune by age instead, at most hourly.
  const now = Date.now();
  if (now - lastPruneAt > 3_600_000) {
    lastPruneAt = now;
    const cutoff = now - 7 * 24 * 3_600_000;
    for (const file of readdirSync(PUBLIC_CARDS)) {
      if (!file.endsWith('.png')) continue;
      const target = path.join(PUBLIC_CARDS, file);
      try {
        if (statSync(target).mtimeMs < cutoff) unlinkSync(target);
      } catch {
        /* a file we cannot remove is not worth failing the card over */
      }
    }
  }

  return { fileName, path: full, buffer };
}

function fitText(ctx, text, maxWidth, startSize, weight, minSize = 18) {
  let size = startSize;
  let out = String(text ?? '');
  ctx.font = `${size}px ${weight}`;
  while (ctx.measureText(out).width > maxWidth && size > minSize) {
    size -= 2;
    ctx.font = `${size}px ${weight}`;
  }
  while (ctx.measureText(out).width > maxWidth && out.length > 3) {
    out = `${out.slice(0, -2).trimEnd()}…`;
    ctx.font = `${size}px ${weight}`;
  }
  return { text: out, size };
}

async function tryImagePath(file) {
  if (!file) return null;
  try {
    return await loadImage(file);
  } catch {
    return null;
  }
}

/**
 * Circular avatar with the same ring as the rest of the card, falling back to
 * the member's initial when there is no picture to draw.
 */
function drawAvatar(ctx, cx, cy, r, image, initial, ringWidth = 3) {
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.closePath();
  ctx.fillStyle = 'rgba(255,255,255,0.16)';
  ctx.fill();

  if (image) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, r - 2, 0, Math.PI * 2);
    ctx.closePath();
    ctx.clip();
    ctx.drawImage(image, cx - r + 2, cy - r + 2, (r - 2) * 2, (r - 2) * 2);
    ctx.restore();
  } else {
    ctx.fillStyle = '#ffffff';
    ctx.font = `${Math.round(r * 0.95)}px VoiceyBold`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(initial ?? '?').slice(0, 1).toUpperCase(), cx, cy + 2);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
  }

  ctx.lineWidth = ringWidth;
  ctx.strokeStyle = 'rgba(255,255,255,0.55)';
  ctx.stroke();
  ctx.restore();
}

function drawBadge(ctx, x, y, size, radius, image, initial) {
  ctx.save();
  ctx.shadowColor = 'rgba(18,14,60,0.45)';
  ctx.shadowBlur = 28;
  ctx.shadowOffsetY = 10;
  roundRect(ctx, x, y, size, size, radius);
  ctx.fillStyle = BRAND;
  ctx.fill();
  ctx.restore();

  ctx.save();
  roundRect(ctx, x, y, size, size, radius);
  ctx.clip();
  if (image) {
    ctx.drawImage(image, x, y, size, size);
  } else {
    ctx.fillStyle = 'rgba(255,255,255,0.16)';
    ctx.fillRect(x, y, size, size);
    ctx.fillStyle = '#ffffff';
    ctx.font = `${Math.round(size * 0.42)}px VoiceyBold`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(initial ?? '?').slice(0, 1).toUpperCase(), x + size / 2, y + size / 2 + 4);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
  }
  ctx.restore();

  ctx.save();
  roundRect(ctx, x + 1.5, y + 1.5, size - 3, size - 3, radius - 1);
  ctx.strokeStyle = 'rgba(255,255,255,0.22)';
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.restore();
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function fill(tpl, vars) {
  return String(tpl ?? '').replace(/\{(\w+)\}/g, (m, key) => (key in (vars ?? {}) ? String(vars[key]) : m));
}

const DEFAULT_LABELS = {
  level: 'Level {level}',
  rank: '#{rank}',
  progress: '{into} / {next} XP',
  total: 'Total {xp} XP',
  voice: 'Voice {time}',
  brand: 'voicey.bot',
  cardTitle: 'Voice XP leaderboard',
  cardSubtitle: 'Time counted only inside the temporary rooms Voicey creates',
  cardEmpty: 'No voice XP yet.',
  rowLevel: 'Level {level}',
  rowXp: '{xp} XP',
};

function defaultTime(seconds) {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}

/**
 * Renders a rank card in the bot's own blue-violet style: banner wash, mascot on
 * the right, name / level / XP bar / rank on the left. In a right-to-left
 * language the whole layout mirrors, so the name starts at the right edge and
 * the mascot sits on the left. Returns the public file name so the embed can
 * point at it through the dashboard domain.
 */
export async function renderRankCard({
  userId,
  username,
  level,
  xp,
  rank,
  seconds,
  xpIntoLevel,
  xpForNext,
  guildId,
  avatarPath,
  labels = {},
  rtl = false,
  formatTime = defaultTime,
}) {
  registerFonts();

  const L = { ...DEFAULT_LABELS, ...labels };
  const width = 1000;
  const height = 360;
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');

  const bg = ctx.createLinearGradient(0, 0, width, height);
  bg.addColorStop(0, BRAND);
  bg.addColorStop(1, BRAND_DEEP);
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, width, height);

  // soft vignette so text stays readable over the banner wash
  const vig = ctx.createLinearGradient(rtl ? width : 0, 0, rtl ? width * 0.28 : width * 0.72, 0);
  vig.addColorStop(0, 'rgba(35,30,120,0.55)');
  vig.addColorStop(1, 'rgba(35,30,120,0)');
  ctx.fillStyle = vig;
  ctx.fillRect(0, 0, width, height);

  const mx = (x) => (rtl ? width - x : x);
  const edge = rtl ? 'right' : 'left';

  // Bot logo in the circle the member's picture used to hold.
  const logoImage = await tryImage(LOGO);
  drawAvatar(ctx, mx(92), 108, 46, logoImage, (username || '?').slice(0, 1));

  // Member's profile picture in the badge slot.
  const avatarImage = await tryImagePath(avatarPath);
  const badgeSize = 210;
  drawBadge(
    ctx,
    rtl ? 62 : width - badgeSize - 62,
    (height - badgeSize) / 2,
    badgeSize,
    46,
    avatarImage,
    (username || '?').slice(0, 1),
  );

  ctx.direction = rtl ? 'rtl' : 'ltr';
  ctx.textAlign = edge;
  ctx.textBaseline = 'alphabetic';

  ctx.fillStyle = '#ffffff';
  // The name has to stop before the rank pill, so shrink it first and only then
  // ellipsize. Long Fluxer display names are common.
  let nameSize = 40;
  let name = username.length > 24 ? `${username.slice(0, 23)}…` : username;
  const maxNameWidth = 468 - 164 - 20;
  ctx.font = `${nameSize}px VoiceyBold`;
  while (ctx.measureText(name).width > maxNameWidth && nameSize > 24) {
    nameSize -= 2;
    ctx.font = `${nameSize}px VoiceyBold`;
  }
  while (ctx.measureText(name).width > maxNameWidth && name.length > 3) {
    name = `${name.slice(0, -2).trimEnd()}…`;
    ctx.font = `${nameSize}px VoiceyBold`;
  }
  ctx.fillText(name, mx(164), 100);

  ctx.fillStyle = 'rgba(255,255,255,0.78)';
  ctx.font = '22px Voicey';
  ctx.fillText(fill(L.level, { level }), mx(164), 138);

  // rank pill on the far side of the header
  const pillX = rtl ? width - 468 - 144 : 468;
  ctx.save();
  ctx.fillStyle = 'rgba(255,255,255,0.16)';
  roundRect(ctx, pillX, 60, 144, 44, 22);
  ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.font = '24px VoiceyBold';
  ctx.textAlign = 'center';
  ctx.direction = 'ltr';
  ctx.fillText(fill(L.rank, { rank }), pillX + 72, 89);
  ctx.restore();
  ctx.direction = rtl ? 'rtl' : 'ltr';
  ctx.textAlign = edge;

  // XP bar
  const barW = 520;
  const barH = 26;
  const barY = 196;
  const barX = rtl ? width - 92 - barW : 92;
  const pct = Math.max(0, Math.min(1, xpForNext > 0 ? xpIntoLevel / xpForNext : 0));

  ctx.save();
  ctx.fillStyle = 'rgba(255,255,255,0.18)';
  roundRect(ctx, barX, barY, barW, barH, barH / 2);
  ctx.fill();

  if (pct > 0) {
    const fillW = Math.max(barH, barW * pct);
    ctx.fillStyle = '#ffffff';
    roundRect(ctx, rtl ? barX + barW - fillW : barX, barY, fillW, barH, barH / 2);
    ctx.fill();
  }
  ctx.restore();

  // The three labels are laid out from the reading edge with a measured gap, so
  // a longer translation can never run into its neighbour.
  const labelY = barY + barH + 34;
  const labelRow = [
    { text: fill(L.progress, { into: xpIntoLevel, next: xpForNext }), colour: '#ffffff' },
    { text: fill(L.total, { xp }), colour: 'rgba(255,255,255,0.82)' },
    { text: fill(L.voice, { time: formatTime(seconds) }), colour: 'rgba(255,255,255,0.82)' },
  ];
  let cursor = mx(92);
  ctx.font = '22px Voicey';
  for (const item of labelRow) {
    const w = ctx.measureText(item.text).width;
    ctx.fillStyle = item.colour;
    if (rtl) {
      ctx.fillText(item.text, cursor, labelY);
      cursor -= w + 44;
    } else {
      ctx.fillText(item.text, cursor, labelY);
      cursor += w + 44;
    }
  }

  ctx.fillStyle = 'rgba(255,255,255,0.6)';
  ctx.font = '18px Voicey';
  ctx.direction = 'ltr';
  ctx.fillText(L.brand, mx(92), 320);

  return publish(`rank-${String(guildId ?? 'dm')}-${String(userId)}`, canvas.toBuffer('image/png'));
}

/**
 * Leaderboard card: same gradient, logo badge and row rhythm as the rank card so
 * the two read as one family. Mirrored for right-to-left languages.
 */
export async function renderLeaderboardCard({
  guildId,
  rows = [],
  labels = {},
  rtl = false,
  formatTime = defaultTime,
}) {
  registerFonts();

  const L = { ...DEFAULT_LABELS, ...labels };
  const width = 1000;
  const rowH = 52;
  const headerH = 148;
  const footerH = 46;
  const list = rows.slice(0, 10);
  const height = headerH + Math.max(1, list.length) * rowH + footerH;

  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');

  const bg = ctx.createLinearGradient(0, 0, width, height);
  bg.addColorStop(0, BRAND);
  bg.addColorStop(1, BRAND_DEEP);
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, width, height);

  const logo = await tryImage(LOGO);
  if (logo) {
    const size = 92;
    const lx = rtl ? 46 : width - size - 46;
    const ly = 28;
    ctx.save();
    ctx.shadowColor = 'rgba(18,14,60,0.45)';
    ctx.shadowBlur = 20;
    ctx.shadowOffsetY = 6;
    roundRect(ctx, lx, ly, size, size, 22);
    ctx.fillStyle = BRAND;
    ctx.fill();
    ctx.restore();
    ctx.save();
    roundRect(ctx, lx, ly, size, size, 22);
    ctx.clip();
    ctx.drawImage(logo, lx, ly, size, size);
    ctx.restore();
    ctx.save();
    roundRect(ctx, lx + 1.5, ly + 1.5, size - 3, size - 3, 21);
    ctx.strokeStyle = 'rgba(255,255,255,0.22)';
    ctx.lineWidth = 2.5;
    ctx.stroke();
    ctx.restore();
  }

  const mx = (x) => (rtl ? width - x : x);
  const edge = rtl ? 'right' : 'left';

  ctx.direction = rtl ? 'rtl' : 'ltr';
  ctx.textAlign = edge;
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#ffffff';
  ctx.font = '38px VoiceyBold';
  ctx.fillText(L.cardTitle, mx(46), 74);
  ctx.fillStyle = 'rgba(255,255,255,0.72)';
  ctx.font = '20px Voicey';
  ctx.fillText(L.cardSubtitle, mx(46), 106);

  ctx.strokeStyle = 'rgba(255,255,255,0.18)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(46, headerH - 14);
  ctx.lineTo(width - 46, headerH - 14);
  ctx.stroke();

  if (!list.length) {
    ctx.fillStyle = 'rgba(255,255,255,0.8)';
    ctx.font = '24px Voicey';
    ctx.fillText(L.cardEmpty, mx(46), headerH + 40);
  }

  const rowAvatars = await Promise.all(list.map((row) => tryImagePath(row.avatarPath)));

  list.forEach((row, index) => {
    const top = headerH + index * rowH;

    ctx.save();
    ctx.fillStyle = index % 2 === 0 ? 'rgba(255,255,255,0.07)' : 'rgba(255,255,255,0.03)';
    roundRect(ctx, 40, top, width - 80, rowH - 8, 14);
    ctx.fill();
    ctx.restore();

    const midY = top + (rowH - 8) / 2;

    // rank number
    ctx.fillStyle = index < 3 ? '#ffffff' : 'rgba(255,255,255,0.72)';
    ctx.font = `${index < 3 ? '26px VoiceyBold' : '24px VoiceyBold'}`;
    ctx.textAlign = edge;
    ctx.direction = 'ltr';
    ctx.fillText(`${index + 1}`, mx(62), midY + 9);
    ctx.direction = rtl ? 'rtl' : 'ltr';

    // avatar: real picture when cached, initial otherwise
    drawAvatar(ctx, mx(128), midY, 17, rowAvatars[index] ?? null, String(row.username || '?').slice(0, 1), 2);

    // name
    ctx.fillStyle = '#ffffff';
    const name = fitText(ctx, row.username || `Member ${String(row.userId ?? row.user_id ?? '').slice(-6)}`, 300, 26, 'VoiceyBold');
    ctx.font = `${name.size}px VoiceyBold`;
    ctx.textAlign = edge;
    ctx.fillText(name.text, mx(160), midY + 9);

    // level, xp, time
    ctx.font = '22px Voicey';
    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    ctx.fillText(fill(L.rowLevel, { level: row.level }), mx(500), midY + 8);
    ctx.fillStyle = 'rgba(255,255,255,0.7)';
    ctx.fillText(fill(L.rowXp, { xp: row.xp }), mx(640), midY + 8);

    ctx.fillStyle = '#ffffff';
    ctx.font = '22px VoiceyBold';
    ctx.textAlign = rtl ? 'left' : 'right';
    ctx.fillText(formatTime(row.seconds), mx(width - 62), midY + 8);
    ctx.textAlign = edge;
  });

  ctx.fillStyle = 'rgba(255,255,255,0.6)';
  ctx.font = '18px Voicey';
  ctx.direction = 'ltr';
  ctx.textAlign = edge;
  ctx.fillText(L.brand, mx(46), height - 20);

  return publish(`leaderboard-${String(guildId ?? 'dm')}`, canvas.toBuffer('image/png'));
}
