import { EmbedBuilder } from '@fluxerjs/core';
import { getVoiceXpSettings } from '../db/index.js';
import { getVoiceXpProfile, formatDuration } from '../services/voiceXp.js';
import { renderRankCard } from '../services/voiceCard.js';
import { avatarSource, avatarFileFor } from '../services/avatars.js';
import { t } from '../i18n/index.js';

export const RTL_LOCALES = new Set(['ar', 'he', 'fa', 'ur']);

export function cardLabels(locale) {
  return {
    level: t(locale, 'xp.card_level'),
    rank: t(locale, 'xp.card_rank'),
    progress: t(locale, 'xp.card_progress'),
    total: t(locale, 'xp.card_total'),
    voice: t(locale, 'xp.card_voice'),
    brand: t(locale, 'xp.card_brand'),
    cardTitle: t(locale, 'xp.lb_card_title'),
    cardSubtitle: t(locale, 'xp.lb_card_subtitle'),
    cardEmpty: t(locale, 'xp.lb_card_empty'),
    rowLevel: t(locale, 'xp.lb_card_level'),
    rowXp: t(locale, 'xp.lb_card_xp'),
  };
}

export default {
  name: 'rank',
  aliases: ['level'],
  description: 'Your voice rank card',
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

    const user = message.author ?? {};
    const username = user.username ?? user.displayName ?? 'Member';
    const profile = getVoiceXpProfile(guildId, user.id);
    const member = client?.users?.get?.(user.id) ?? client?.users?.cache?.get?.(user.id) ?? user;
    const avatarPath = await avatarFileFor(avatarSource(member));

    const card = await renderRankCard({
      guildId,
      userId: user.id,
      username,
      level: profile.level,
      xp: profile.xp,
      rank: profile.rank,
      seconds: profile.seconds,
      xpIntoLevel: profile.xpIntoLevel,
      xpForNext: profile.xpForNext,
      avatarPath,
      labels: cardLabels(locale),
      rtl: RTL_LOCALES.has(locale),
      formatTime: (seconds) => formatDuration(seconds, locale),
    });

    const base = (process.env.DASHBOARD_URL ?? '').replace(/\/+$/, '');
    const embed = new EmbedBuilder()
      .setTitle(t(locale, 'xp.rank_title'))
      .setDescription(
        t(locale, 'xp.rank_body', {
          username,
          level: profile.level,
          rank: profile.rank,
          xp: profile.xp,
          time: formatDuration(profile.seconds, locale),
        }),
      )
      .setColor(0x4641d9);

    if (base) embed.setImage(`${base}/cards/${card.fileName}?v=${Date.now()}`);

    await message.reply({ embeds: [embed] }).catch(async (err) => {
      console.error('[Voicey] rank reply failed:', err);
    });
  },
};
