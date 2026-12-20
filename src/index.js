import 'dotenv/config';
import { Client, Events } from '@fluxerjs/core';

import { loadLocales } from './i18n/index.js';
import { loadCommands, attachCommandHandler } from './handlers/commandHandler.js';
import { initVoiceState, clearGuildVoiceState } from './services/voiceState.js';
import { handleVoiceStateUpdate, sweepEmptyChannels } from './services/tempVoiceManager.js';
import { sendGuildWelcome } from './services/welcome.js';
import { clearWelcomeSent } from './db/index.js';
import { startPresence, updatePresence } from './services/presence.js';
import { startFluxerListSync } from './services/fluxerlist.js';
import { startFblSync } from './services/fblSync.js';
import { initLogger } from './services/logger.js';
import { startWebDashboard } from './web/server.js';;
import { initVoiceXp, handleVoiceXpUpdate } from './services/voiceXp.js';

const token = process.env.FLUXER_BOT_TOKEN;

if (!token) {
  console.error(
    '[Voicey] Missing FLUXER_BOT_TOKEN. Copy .env.example to .env and fill in your bot token from the Fluxer developer portal.',
  );
  process.exit(1);
}

loadLocales();

// --- gateway supervision ---------------------------------------------------
// The gateway library reconnects ordinary drops on its own (1s -> 45s backoff).
// It gives up for good on fatal close codes (4002-4009) and on a socket that
// reopens without ever reaching Ready again. This watchdog covers those cases:
// if nothing has reached Ready/Resumed for two minutes, the client is destroyed
// and rebuilt from scratch, with its own growing backoff.
const GATEWAY_STALL_MS = 90_000;
const WATCHDOG_INTERVAL_MS = 30_000;
const REBUILD_BACKOFF_MS = [30_000, 60_000, 120_000, 300_000];

let client = null;
let lastGatewayAt = Date.now();
let disconnectedAt = null;
let rebuildAttempt = 0;
let rebuilding = false;
let dashboardStarted = false;

async function boot() {
  const next = new Client();

  initVoiceState(next);

  let booted = false;

  next.on(Events.Ready, async () => {
    lastGatewayAt = Date.now();
    disconnectedAt = null;
    rebuildAttempt = 0;

    if (booted) {
      updatePresence(next);
      return;
    }
    booted = true;

    initLogger();

    console.log(
      `[Voicey] Logged in as ${next.user?.username ?? 'Voicey'}.`,
    );

    const commands = await loadCommands();
    attachCommandHandler(next, commands);

    startPresence(next);

    // Optional: keep the server count on the FluxerList listing accurate.
    startFluxerListSync(next);

    // Optional: the same for the FBL listing.
    startFblSync(next);

    // Optional web dashboard (enabled when DASHBOARD_ENABLED=true).
    // Only started once: rebuilding the client must not open a second listener.
    if (!dashboardStarted) {
      dashboardStarted = true;
      startWebDashboard(next);
    }

    // Clean up temp channels that went empty while Voicey was offline.
    setTimeout(() => {
      for (const guild of next.guilds.values()) {
        sweepEmptyChannels(next, guild).catch(() => {});
      }
    }, 5_000).unref?.();

    // Voice XP: reconcile sessions left open by a restart, then tick every minute.
    initVoiceXp(next);
  });

  next.on(Events.GuildCreate, (guild) => {
    updatePresence(next);

    sendGuildWelcome(guild).catch((err) => {
      console.error(
        `[Voicey] Failed to send join welcome in ${guild?.id}:`,
        err,
      );
    });
  });

  next.on(Events.GuildDelete, (guild) => {
    clearGuildVoiceState(guild.id);
    updatePresence(next);

    // If Voicey is invited back later, it should send the join instructions again.
    clearWelcomeSent(guild.id);
  });

  next.on(Events.VoiceStateUpdate, (data) => {
    handleVoiceStateUpdate(next, data).catch((err) => {
      console.error('[Voicey] Error handling VoiceStateUpdate:', err);
    });
  });

  next.on(Events.VoiceStateUpdate, (data) => {
    // handleVoiceXpUpdate is synchronous; Promise.resolve keeps a thrown error
    // from taking down the gateway handler either way.
    try {
      Promise.resolve(handleVoiceXpUpdate(next, data)).catch((err) => {
        console.error('[Voicey] Error handling Voice XP update:', err);
      });
    } catch (err) {
      console.error('[Voicey] Error handling Voice XP update:', err);
    }
  });

  next.on(Events.Error, (err) => {
    console.error('[Voicey] Client error:', err);
  });

  // Allows the bot to auto reconnect without a restart
  next.on(Events.Resumed, () => {
    lastGatewayAt = Date.now();
    disconnectedAt = null;
    rebuildAttempt = 0;
    console.log('[Voicey] Reconnected to the hosting');
  });

  // Gateway liveness comes from the shard's own connect/disconnect events.
  // Ready only fires once per client, so it cannot be used as a heartbeat.
  next.on(Events.ShardReady, () => {
    lastGatewayAt = Date.now();
    disconnectedAt = null;
    rebuildAttempt = 0;
  });

  next.on(Events.ShardResumed, () => {
    lastGatewayAt = Date.now();
    disconnectedAt = null;
    rebuildAttempt = 0;
  });

  next.on(Events.ShardDisconnect, () => {
    if (disconnectedAt === null) {
      disconnectedAt = Date.now();
      console.error('[Voicey] Gateway disconnected; watching for a recovery.');
    }
  });

  // The shard is still trying on its own here; the watchdog only steps in if
  // that keeps failing past the stall threshold.
  next.on(Events.ShardReconnecting, () => {
    if (disconnectedAt === null) disconnectedAt = Date.now();
  });

  await next.login(token);

  return next;
}

process.on('unhandledRejection', (err) => {
  console.error('[Voicey] Unhandled rejection:', err);
});

async function rebuildClient() {
  if (rebuilding) return;
  rebuilding = true;

  const delay = REBUILD_BACKOFF_MS[Math.min(rebuildAttempt, REBUILD_BACKOFF_MS.length - 1)];
  rebuildAttempt += 1;

  console.error(
    `[Voicey] Gateway down for ${Math.round((Date.now() - (disconnectedAt ?? lastGatewayAt)) / 1000)}s. Rebuilding the client in ${Math.round(delay / 1000)}s (attempt ${rebuildAttempt}).`,
  );

  const old = client;
  client = null;
  try {
    old?.destroy?.();
  } catch (err) {
    console.error('[Voicey] Failed to destroy the old client:', err);
  }

  setTimeout(async () => {
    try {
      lastGatewayAt = Date.now();
      client = await boot();
      console.log('[Voicey] Client rebuilt.');
    } catch (err) {
      console.error('[Voicey] Rebuild failed:', err);
    } finally {
      rebuilding = false;
    }
  }, delay);
}

const watchdog = setInterval(() => {
  if (rebuilding || client === null || disconnectedAt === null) return;
  if (Date.now() - disconnectedAt > GATEWAY_STALL_MS) {
    void rebuildClient();
  }
}, WATCHDOG_INTERVAL_MS);
watchdog.unref?.();

client = await boot();
