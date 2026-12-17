import { EmbedBuilder } from '@fluxerjs/core';
import { getVoiceXpSettings } from '../db/index.js';
import { getVoiceXpLeaderboard, formatDuration } from '../services/voiceXp.js';
import { renderLeaderboardCard } from '../services/voiceCard.js';
import { avatarSource, avatarFileFor } from '../services/avatars.js';
import { t } from '../i18n/index.js';
import { RTL_LOCALES, cardLabels } from './rank.js';

const MEDALS = ['🥇', '🥈', '🥉'];

export default {
  name: 'leaderboard',
  aliases: ['lb', 'top', 'vtop'],
  description: 'Voice XP leaderboard',
  async execute({ client, message, prefix, locale = 'en' }) {
    const guildId = message.guildId ?? null;

    if (!guildId) {
      await message.reply(t(locale, 'xp.guild_only')).catch(() => {});
      return;
    }

    const settings = getVoiceXpSettings(guildId);

    if (!settings.enabled) {
      await message.reply(t(locale, 'xp.off', { prefix })).catch(() => {});
      return;
    }

    const rows = await Promise.all(
      getVoiceXpLeaderboard(guildId, 10).map(async (row) => {
        const member = client?.users?.get?.(row.user_id) ?? client?.users?.cache?.get?.(row.user_id) ?? null;
        return {
          ...row,
          username: member?.username ?? null,
          avatarPath: await avatarFileFor(avatarSource(member)),
        };
      }),
    );

    const base = (process.env.DASHBOARD_URL ?? '').replace(/\/+$/, '');
    if (!base) {
      // No public URL to serve the card from: fall back to a text list rather
      // than sending a link nobody can open.
      const lines = rows.map(
        (row, i) =>
          `${MEDALS[i] ?? `**${i + 1}.**`} <@${row.user_id}> — ${t(locale, 'xp.lb_card_level', { level: row.level })} · ${t(locale, 'xp.lb_card_xp', { xp: row.xp })} · ${formatDuration(row.seconds, locale)}`,
      );
      await message
        .reply(lines.length ? lines.join('\n') : t(locale, 'xp.lb_none'))
        .catch(() => {});
      return;
    }

    const card = await renderLeaderboardCard({
      guildId,
      rows,
      labels: cardLabels(locale),
      rtl: RTL_LOCALES.has(locale),
      formatTime: (seconds) => formatDuration(seconds, locale),
    });

    const embed = new EmbedBuilder()
      .setTitle(t(locale, 'xp.lb_title'))
      .setDescription(
        rows.length
          ? t(locale, 'xp.lb_body', { count: rows.length, prefix })
          : t(locale, 'xp.lb_empty'),
      )
      .setColor(0x4641d9)
      .setImage(`${base}/cards/${card.fileName}?v=${Date.now()}`);

    await message.reply({ embeds: [embed] }).catch((err) => {
      console.error('[Voicey] leaderboard reply failed:', err?.message ?? err);
    });
  },
};
