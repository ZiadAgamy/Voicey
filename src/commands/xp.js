import { EmbedBuilder } from '@fluxerjs/core';
import { getVoiceXpSettings, setVoiceXpSettings, voiceXpExcludedRoles, setVoiceXpExcludedRoles } from '../db/index.js';
import { t } from '../i18n/index.js';

function canManage(message) {
  const member = message.member;
  const perms = member?.permissions;
  if (perms?.has) {
    for (const name of ['ManageGuild', 'ManageServer', 'Administrator', 'Admin']) {
      try {
        if (perms.has(name)) return true;
      } catch {
        /* permission name not present in this build */
      }
    }
    return false;
  }
  const guild = message.guild;
  if (guild?.ownerId) return String(guild.ownerId) === String(message.author?.id);
  // No permission information available in this client build: fall through to
  // the dashboard, which is the authoritative place for this setting.
  return null;
}

const LEVELUP_VARIABLES = '{user} {username} {level} {xp} {rank} {time}';

export default {
  name: 'xp',
  description: 'Voice XP settings for this server (managers)',
  async execute({ message, args, prefix, locale = 'en' }) {
    const guildId = message.guildId ?? null;
    if (!guildId) {
      await message.reply('Voice XP settings only work inside a server.').catch(() => {});
      return;
    }

    const action = (args[0] ?? '').toLowerCase();
    const sub = (args[1] ?? '').toLowerCase();
    const current = getVoiceXpSettings(guildId);
    const defaultText = t(locale, 'xp.levelup_default');
    const levelUpText = String(current.levelup_message ?? '').trim() || defaultText;

    if (!action) {
      const embed = new EmbedBuilder()
        .setTitle('🎙️ Voice XP settings')
        .setDescription(
          `Status: **${current.enabled ? 'on' : 'off'}**\n` +
            `XP per minute: **${current.xp_per_minute}**\n` +
            `Level-up messages: **${current.levelup_enabled ? 'on' : 'off'}**\n` +
            `Level-up text: ${levelUpText}${String(current.levelup_message ?? '').trim() ? '' : ' _(default)_'}\n` +
            `Roles that earn nothing: **${voiceXpExcludedRoles(guildId).length}**\n\n` +
            `\`${prefix}xp on\` · \`${prefix}xp off\` · \`${prefix}xp rate 1.5\`\n` +
            `\`${prefix}xp levelup on\` · \`${prefix}xp levelup off\`\n` +
            `\`${prefix}xp levelup message <text>\` · \`${prefix}xp levelup message reset\`\n` +
            `\`${prefix}xp exclude @role\` · \`${prefix}xp exclude none\``,
        )
        .setColor(0x4641d9);
      await message.reply({ embeds: [embed] }).catch(() => {});
      return;
    }

    const allowed = canManage(message);
    if (allowed === false) {
      await message.reply('You need Manage Server to change Voice XP settings.').catch(() => {});
      return;
    }
    if (allowed === null) {
      await message
        .reply('This build cannot check your permissions here. Change Voice XP from the dashboard instead.')
        .catch(() => {});
      return;
    }

    if (action === 'on' || action === 'enable') {
      setVoiceXpSettings(guildId, { enabled: true });
      await message.reply('Voice XP is now **on**. Only time in Voicey’s temporary rooms counts.').catch(() => {});
      return;
    }
    if (action === 'off' || action === 'disable') {
      setVoiceXpSettings(guildId, { enabled: false });
      await message.reply('Voice XP is now **off**. Totals are kept, nothing is deleted.').catch(() => {});
      return;
    }
    if (action === 'rate') {
      const rate = Number(args[1]);
      if (!Number.isFinite(rate) || rate < 0 || rate > 10) {
        await message.reply(`Usage: \`${prefix}xp rate 1.5\` (0 to 10 XP per minute).`).catch(() => {});
        return;
      }
      setVoiceXpSettings(guildId, { xpPerMinute: rate });
      await message.reply(`XP rate set to **${rate}** per minute.`).catch(() => {});
      return;
    }

    if (action === 'exclude' || action === 'excluded') {
      const mention = (message.mentions?.roles?.first?.() ?? message.mentions?.roles?.at?.(0) ?? null);
      const roleId = mention?.id ?? (args[1] ?? '').replace(/[<@&>]/g, '').trim();
      const current = voiceXpExcludedRoles(guildId);

      if (!sub && !roleId) {
        await message
          .reply(
            current.length
              ? `Roles that earn no voice XP:\n${current.map((id) => `• <@&${id}>`).join('\n')}\n\nUse \`${prefix}xp exclude @role\` to add one, \`${prefix}xp exclude none\` to clear.`
              : `No roles are excluded. Every member in a temporary room earns voice XP.\n\nUse \`${prefix}xp exclude @role\` to add one.`,
          )
          .catch(() => {});
        return;
      }

      if (sub === 'none' || sub === 'clear' || sub === 'reset') {
        setVoiceXpExcludedRoles(guildId, []);
        await message.reply('Excluded roles cleared. Every member in a temporary room earns voice XP again.').catch(() => {});
        return;
      }

      const target = sub && sub !== 'add' && sub !== 'remove' ? sub.replace(/[<@&>]/g, '') : roleId;
      const removing = sub === 'remove' || sub === 'delete';

      if (!target) {
        await message.reply(`Usage: \`${prefix}xp exclude @role\`, \`${prefix}xp exclude remove @role\` or \`${prefix}xp exclude none\`.`).catch(() => {});
        return;
      }

      if (removing) {
        setVoiceXpExcludedRoles(guildId, current.filter((id) => String(id) !== String(target)));
        await message.reply(`<@&${target}> earns voice XP again.`).catch(() => {});
        return;
      }

      setVoiceXpExcludedRoles(guildId, [...current, String(target)]);
      await message
        .reply(`<@&${target}> is now excluded: members holding it earn no voice XP while they have it.`)
        .catch(() => {});
      return;
    }

    if (action === 'levelup' || action === 'level-up') {
      if (sub === 'on' || sub === 'off') {
        setVoiceXpSettings(guildId, { levelupEnabled: sub === 'on' });
        await message
          .reply(
            sub === 'on'
              ? 'Level-up messages are **on**. Voicey posts one message in the room when a member reaches a new level.'
              : 'Level-up messages are **off**. Levels still count, nothing is posted.',
          )
          .catch(() => {});
        return;
      }

      if (sub === 'message' || sub === 'text') {
        const rest = args.slice(2).join(' ').trim();

        if (!rest) {
          await message
            .reply(
              `Current level-up text${String(current.levelup_message ?? '').trim() ? '' : ' (default)'}:\n${levelUpText}\n\n` +
                `Change it with \`${prefix}xp levelup message <text>\`, or \`${prefix}xp levelup message reset\` for the default.\n` +
                `Variables: ${LEVELUP_VARIABLES}`,
            )
            .catch(() => {});
          return;
        }

        if (rest.toLowerCase() === 'reset' || rest.toLowerCase() === 'default') {
          setVoiceXpSettings(guildId, { levelupMessage: null });
          await message.reply(`Level-up text reset to the default:\n${defaultText}`).catch(() => {});
          return;
        }

        if (rest.length > 300) {
          await message.reply('That text is too long. Keep it under 300 characters.').catch(() => {});
          return;
        }

        setVoiceXpSettings(guildId, { levelupMessage: rest });
        await message
          .reply(`Level-up text saved. It will read:\n${rest}\n\nVariables: ${LEVELUP_VARIABLES}`)
          .catch(() => {});
        return;
      }

      await message
        .reply(
          `Level-up messages are **${current.levelup_enabled ? 'on' : 'off'}**.\n` +
            `Use \`${prefix}xp levelup on\`, \`${prefix}xp levelup off\`, \`${prefix}xp levelup message <text>\` or \`${prefix}xp levelup message reset\`.`,
        )
        .catch(() => {});
      return;
    }

    await message
      .reply(
        `Unknown option. Use \`${prefix}xp\`, \`${prefix}xp on\`, \`${prefix}xp off\`, \`${prefix}xp rate 1.5\` or \`${prefix}xp levelup\`.`,
      )
      .catch(() => {});
  },
};
