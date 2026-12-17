import { mkdirSync, existsSync, writeFileSync, readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { userAvatarUrl } from '../web/fluxerApi.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..', '..');
const CACHE_DIR = path.join(ROOT, 'assets', 'avatars');

mkdirSync(CACHE_DIR, { recursive: true });

const inflight = new Map();

/**
 * Works out where a member's avatar lives, asking the client's own user object
 * first so the library stays the source of truth for CDN paths.
 */
export function avatarSource(user, size = 256) {
  if (!user?.id) return { userId: null, avatarHash: null, url: null };
  const hash = user.avatar ?? null;
  let url = null;

  try {
    if (typeof user.displayAvatarURL === 'function') {
      url = user.displayAvatarURL({ size, extension: String(hash ?? '').startsWith('a_') ? 'gif' : 'png' });
    }
  } catch {
    url = null;
  }
  if (!url && hash) url = userAvatarUrl(user.id, hash, size);

  return { userId: String(user.id), avatarHash: hash, url };
}

/**
 * Downloads an avatar once per avatar hash and keeps it on disk. The hash is in
 * the file name, so a changed picture is a new file and an unchanged one costs
 * no request. Returns null when there is nothing to draw.
 */
export async function avatarFileFor({ userId, avatarHash, url }) {
  if (!userId || !avatarHash || !url) return null;

  const safeHash = String(avatarHash).replace(/[^a-z0-9_]/gi, '');
  const name = `${userId}-${safeHash}.png`;
  const file = path.join(CACHE_DIR, name);
  if (existsSync(file)) return file;
  if (inflight.has(name)) return inflight.get(name);

  const job = (async () => {
    try {
      const res = await fetch(url, { headers: { Accept: 'image/*' } });
      if (!res.ok) return null;
      const buffer = Buffer.from(await res.arrayBuffer());
      if (!buffer.length) return null;
      writeFileSync(file, buffer);
      for (const entry of readdirSync(CACHE_DIR)) {
        if (entry.startsWith(`${userId}-`) && entry !== name) {
          try {
            unlinkSync(path.join(CACHE_DIR, entry));
          } catch {
            /* leftover file is harmless */
          }
        }
      }
      return file;
    } catch (err) {
      console.warn('[Voicey] Voice XP: avatar fetch failed for', userId, err?.message ?? err);
      return null;
    } finally {
      inflight.delete(name);
    }
  })();

  inflight.set(name, job);
  return job;
}
