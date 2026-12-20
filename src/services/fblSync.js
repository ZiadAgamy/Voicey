// Keeps the server count on Voicey's FBL listing current.
//
// POST https://fbl.gg/api/v1/bots/{id}/stats  body: { "server_count": 1234 }
// The id may be the bot's Fluxer application id or the FBL listing UUID, and
// the token is sent as-is in the Authorization header, with no "Bearer".
// Docs: https://fbl.gg/docs/api/v1/bots

import { fblRequest } from './fbl.js';

// FBL allows 60 requests a minute on bot endpoints. Half-hourly is plenty for a
// number that only moves when the bot is added to or removed from a server.
const SYNC_INTERVAL_MS = 30 * 60 * 1000;

// The gateway is up a little before the guild cache is complete, so the first
// post waits instead of sending a number that is still filling in.
const FIRST_SYNC_DELAY_MS = 20_000;

let currentClient = null;
let timer = null;
let missingTokenLogged = false;

function token() {
  return process.env.FBL_API_TOKEN?.trim() || null;
}

function listingId(client) {
  return process.env.FBL_BOT_ID?.trim() || client?.user?.id || null;
}

async function syncOnce() {
  if (!token() || !currentClient) return;

  const id = listingId(currentClient);

  if (!id) return;

  const serverCount = currentClient.guilds?.size ?? 0;

  // A client that has only just logged in reports 0 until the gateway has sent
  // its guilds. Posting that would put a wrong number on the listing.
  if (serverCount < 1) return;

  try {
    await fblRequest(`/bots/${encodeURIComponent(id)}/stats`, {
      method: 'POST',
      body: JSON.stringify({ server_count: serverCount }),
    });

    console.log(`[Voicey] FBL server count updated to ${serverCount}.`);
  } catch (err) {
    console.error('[Voicey] FBL server count sync failed:', err);
  }
}

export function startFblSync(client) {
  // A rebuilt client replaces the old one, so keep the latest reference.
  currentClient = client;

  if (!token()) {
    if (!missingTokenLogged) {
      missingTokenLogged = true;
      console.log(
        '[Voicey] FBL_API_TOKEN is not set; skipping the FBL server count sync.',
      );
    }
    return;
  }

  if (timer) return;

  setTimeout(() => void syncOnce(), FIRST_SYNC_DELAY_MS).unref?.();

  timer = setInterval(() => void syncOnce(), SYNC_INTERVAL_MS);
  timer.unref?.();
}
