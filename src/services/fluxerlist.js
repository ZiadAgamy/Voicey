// Keeps the server count on Voicey's FluxerList bot listing current.
//
// FluxerList only shows a number the bot posts itself:
// POST https://fluxerlist.com/api/v1/bots/{id}/stats  body: { "serverCount": 1234 }
// The id may be the Fluxer bot ID, the FluxerList UUID or the listing slug, and
// the bearer key must belong to the listing's owner (or a listed developer).
// Docs: https://docs.fluxerlist.com/sync-server-count

const API_BASE = 'https://fluxerlist.com/api/v1';

// FluxerList allows 12 stats updates an hour and asks bots to post roughly every
// 30 minutes rather than on every join and leave.
const SYNC_INTERVAL_MS = 30 * 60 * 1000;

// The gateway is up a little before the guild cache is complete, so the first
// post waits instead of sending a number that is still filling in.
const FIRST_SYNC_DELAY_MS = 15_000;

const REQUEST_TIMEOUT_MS = 15_000;

const MAX_SERVER_COUNT = 2_000_000;

let currentClient = null;
let timer = null;
let missingKeyLogged = false;
let nextAllowedAt = 0;

function apiKey() {
  return process.env.FLUXERLIST_API_KEY?.trim() || null;
}

function listingId(client) {
  return process.env.FLUXERLIST_BOT_ID?.trim() || client?.user?.id || null;
}

async function postServerCount(id, serverCount) {
  const response = await fetch(
    `${API_BASE}/bots/${encodeURIComponent(id)}/stats`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ serverCount }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
  );

  const data = await response.json().catch(() => null);

  if (!response.ok) {
    // A 429 carries Retry-After in seconds. Honour it rather than firing again
    // on the next tick and burning more of the hourly allowance.
    const retryAfter = Number(response.headers.get('retry-after'));

    if (response.status === 429 && Number.isFinite(retryAfter) && retryAfter > 0) {
      nextAllowedAt = Date.now() + retryAfter * 1000;
    }

    throw new Error(
      `FluxerList stats failed (${response.status}): ${data?.error ?? 'unknown error'}`,
    );
  }

  return data;
}

async function syncOnce() {
  if (!apiKey() || !currentClient) return;
  if (Date.now() < nextAllowedAt) return;

  const id = listingId(currentClient);

  if (!id) return;

  const serverCount = currentClient.guilds?.size ?? 0;

  // A client that has only just logged in reports 0 until the gateway has sent
  // its guilds. Posting that would replace a real number with a wrong one, and
  // FluxerList refuses a first jump of more than ten times the previous count.
  if (serverCount < 1) return;

  try {
    const stored = await postServerCount(id, Math.min(serverCount, MAX_SERVER_COUNT));

    console.log(
      `[Voicey] FluxerList server count updated to ${stored?.serverCount ?? serverCount}.`,
    );
  } catch (err) {
    console.error('[Voicey] FluxerList server count sync failed:', err);
  }
}

export function startFluxerListSync(client) {
  // A rebuilt client replaces the old one, so keep the latest reference.
  currentClient = client;

  if (!apiKey()) {
    if (!missingKeyLogged) {
      missingKeyLogged = true;
      console.log(
        '[Voicey] FLUXERLIST_API_KEY is not set; skipping the FluxerList server count sync.',
      );
    }
    return;
  }

  if (timer) return;

  setTimeout(() => void syncOnce(), FIRST_SYNC_DELAY_MS).unref?.();

  timer = setInterval(() => void syncOnce(), SYNC_INTERVAL_MS);
  timer.unref?.();
}
