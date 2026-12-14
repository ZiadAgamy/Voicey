import { EmbedBuilder } from '@fluxerjs/core';
import { performance } from 'node:perf_hooks';

const STATUS_API_URL =
  process.env.STATUS_API_URL || 'https://status.voicey.bot/api/status'; //You API status link should be on the '.env' file.

// The status API is optional and can be slow, so it gets a short budget of its own.
const DASHBOARD_PING_TIMEOUT_MS = 2000;

async function getDashboardPing(timeoutMs = DASHBOARD_PING_TIMEOUT_MS) {
  try {
    const response = await fetch(STATUS_API_URL, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) return null;

    const data = await response.json();
    const ping = data.bot?.ping;

    return typeof ping === 'number' && Number.isFinite(ping)
      ? ping
      : null;
  } catch {
    return null;
  }
}

export default {
  name: 'ping',

  async execute({ message }) {
    const start = performance.now();

    // Kick the dashboard check off first so it runs while the reply is in flight.
    const dashboardPingPromise = getDashboardPing();

    const initialEmbed = new EmbedBuilder()
      .setTitle('🏓 Pong!')
      .setDescription('Checking Voicey latency...')
      .setColor(0x4641d9);

    let pongMessage = null;

    try {
      pongMessage = await message.reply({
        embeds: [initialEmbed],
      });
    } catch (err) {
      // A slow REST call must not turn !ping into "Something went wrong".
      console.warn('[Voicey] !ping could not send its reply:', err?.message ?? err);

      return;
    }

    const responsePing = Math.round(performance.now() - start);

    // getDashboardPing never throws, and the race caps how long a slow or stuck
    // status API can hold the edit. The number is best-effort either way.
    const dashboardPing = await Promise.race([
      dashboardPingPromise,
      new Promise((resolve) => {
        setTimeout(() => resolve(null), DASHBOARD_PING_TIMEOUT_MS);
      }),
    ]);

    const finalEmbed = new EmbedBuilder()
      .setTitle('🏓 Pong!')
      .setDescription(
        [
          '🌐 **Dashboard Ping**',
          dashboardPing !== null ? `${dashboardPing} ms` : 'Unavailable',
          '',
          '📡 **Bot Response**',
          `${responsePing} ms`,
        ].join('\n'),
      )
      .setColor(0x4641d9)
      .setFooter({
        text: 'Voicey • Latency Diagnostics',
      });

    try {
      await pongMessage.edit({
        embeds: [finalEmbed],
      });
    } catch (err) {
      // The reply already went out; a failed edit leaves the initial embed in place.
      console.warn('[Voicey] !ping could not edit its reply:', err?.message ?? err);
    }
  },
};
