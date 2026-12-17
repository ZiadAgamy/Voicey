import {
  ChannelType,
  OverwriteType,
  PermissionFlags,
  EmbedBuilder,
} from '@fluxerjs/core';

import {
  getGuildSettings,
  createTempChannel,
  getTempChannel,
  getTempChannelByOwner,
  deleteTempChannel,
  setChannelOwner,
  setGuildCategory,
  setTempChannelEmptySince,
  tempChannelsForGuild,
  hasVoiceXpSessionInChannel,
} from '../db/index.js';

import { t } from '../i18n/index.js';
import { Emojis } from '../config/emojis.js';
import { postDashboard } from './dashboard.js';

import {
  getUserVoiceChannelId,
  getUserConnectionId,
  countMembersInChannel,
  hasGuildState,
} from './voiceState.js';

export const NEW_CHANNEL_GRACE_MS = 60_000;

const MAX_CHANNEL_NAME_LENGTH = 32;

function formatChannelName(template, displayName, memberCount = 1) {
  const safeName = String(displayName || 'user').trim() || 'user';
  const rendered = String(template || '🔊 {user}\'s Channel')
    .replaceAll('{user}', safeName)
    .replaceAll('{username}', safeName)
    .replaceAll('{count}', String(memberCount));
  return Array.from(rendered).slice(0, MAX_CHANNEL_NAME_LENGTH).join('') || `🔊 ${safeName}'s Channel`;
}

const creating = new Set();

export function describeError(err) {
  const parts = [
    err?.code,
    err?.statusCode,
    err?.message,
  ].filter(Boolean);

  const detail = Array.isArray(err?.errors)
    ? err.errors
        .map(
          (e) =>
            `${e.path ?? '?'}: ${e.message ?? e.code}`,
        )
        .join('; ')
    : '';

  return (
    parts.join(' | ') +
    (detail ? ` [${detail}]` : '')
  );
}

// ---------------- move diagnostics ----------------
//
// A move into a room can be refused for three reasons that the guild-level
// Move Members permission cannot see: the room's own overwrites, the member's
// highest role sitting at or above Voicey's, or the member being an
// administrator. Work out which one it is before trying, so the log and the
// "join manually" notice say something useful instead of a repeated 403.

function topRoleOf(member) {
  const roles = member?.roles?.cache;

  if (!roles || typeof roles.values !== 'function') return null;

  let top = null;

  for (const role of roles.values()) {
    const position = Number(role?.position);

    if (!Number.isFinite(position)) continue;

    if (!top || position > top.position) {
      top = { position, name: role?.name ?? null };
    }
  }

  return top;
}

/**
 * Which of the three move conditions blocks this move, as one plain line.
 * Cache-only. Returns null when nothing in the cache blocks it.
 */
export function describeMoveBlock(guild, userId, channelId) {
  if (!channelId) return null;

  const member = guild.members.get(userId) ?? null;
  const bot = guild.members.me ?? null;

  if (member?.permissions?.has?.(PermissionFlags.Administrator)) {
    return 'that member is an administrator, and Fluxer does not let a bot move an administrator.';
  }

  const memberTop = topRoleOf(member);
  const botTop = topRoleOf(bot);

  if (memberTop && memberTop.position > 0 && (!botTop || memberTop.position >= botTop.position)) {
    const memberRole = memberTop.name ? ` (${memberTop.name})` : '';
    const botRole = botTop?.name ? ` (${botTop.name})` : '';

    return `that member's highest role${memberRole} is not below Voicey's highest role${botRole}, so the server's role order blocks the move.`;
  }

  const channel =
    guild.channels?.get?.(channelId) ??
    guild.client?.channels?.get?.(channelId) ??
    null;

  if (bot && channel && typeof bot.permissionsIn === 'function') {
    let permissions = null;

    try {
      permissions = bot.permissionsIn(channel);
    } catch {
      permissions = null;
    }

    if (permissions) {
      const missing = [];

      if (permissions.has(PermissionFlags.ViewChannel) !== true) missing.push('View Channel');
      if (permissions.has(PermissionFlags.Connect) !== true) missing.push('Connect');

      if (missing.length) {
        const name = channel.toString?.() ?? `<#${channelId}>`;

        return `Voicey is missing ${missing.join(' and ')} in ${name}, so that room's permissions block the move.`;
      }
    }
  }

  return null;
}

export async function moveMember(guild, userId, channelId) {
  if (guild.ownerId === userId) return false;

  const target = channelId ? ` to ${channelId}` : '';
  const block = describeMoveBlock(guild, userId, channelId);

  if (block) {
    console.warn(`[Voicey] Did not move ${userId}${target}: ${block}`);

    return false;
  }

  const connectionId = getUserConnectionId(guild.id, userId);
  const attempts = connectionId
    ? [undefined, connectionId]
    : [undefined];

  let lastError = null;

  for (const connection of attempts) {
    const member =
      guild.members.get(userId) ??
      (await guild.fetchMember(userId).catch(() => null));

    if (!member) return false;

    try {
      await member.move(channelId, connection);

      if (!channelId) return true;

      for (let attempt = 0; attempt < 5; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        if (getUserVoiceChannelId(guild.id, userId) === channelId) {
          return true;
        }
      }

      return true;
    } catch (err) {
      lastError = err;
    }
  }

  // One line per failed move, not one per attempt.
  if (lastError) {
    console.warn(
      `[Voicey] Failed to move ${userId}${target}:`,
      describeError(lastError),
    );
  }

  return false;
}

export async function handleVoiceStateUpdate(client, data) {
  const guildId = data?.guild_id;

  if (!guildId) return;

  const settings = getGuildSettings(guildId);

  if (!settings?.join_channel_id) return;

  const guild =
    client.guilds.get(guildId) ??
    (await client.guilds
      .fetch(guildId)
      .catch(() => null));

  if (!guild) return;

  const userId = data.user_id;
  const newChannelId = data.channel_id ?? null;
  const isBot = Boolean(data.member?.user?.bot ?? data.user?.bot);

  if (newChannelId === settings.join_channel_id && !isBot) {
    const key = `${guildId}:${userId}`;

    if (!creating.has(key)) {
      creating.add(key);

      try {
        await createChannelForUser(
          client,
          guild,
          settings,
          userId,
        );
      } finally {
        creating.delete(key);
      }
    }
  }

  await sweepEmptyChannels(client, guild);
}

async function resolveParentId(client, guild, settings) {
  if (!settings.category_id) {
    return undefined;
  }

  const category =
    client.channels.get(settings.category_id) ??
    (await client.channels
      .fetch(settings.category_id)
      .catch(() => null));

  if (category) {
    return settings.category_id;
  }

  setGuildCategory(guild.id, null);

  return undefined;
}

async function createVoiceChannel(guild, options, parentId) {
  try {
    return await guild.createChannel({
      ...options,
      parentId,
    });
  } catch (err) {
    const code = String(err?.code ?? '');
    const message = String(err?.message ?? '').toLowerCase();
    const invalidParent =
      code === 'INVALID_FORM_BODY' ||
      code === 'INVALID_CHANNEL_TYPE' ||
      (message.includes('parent') && message.includes('invalid'));

    if (parentId && invalidParent) {
      return guild.createChannel({
        ...options,
        parentId: undefined,
      });
    }

    throw err;
  }
}

async function createChannelForUser(
  client,
  guild,
  settings,
  userId,
) {

  const existing = getTempChannelByOwner(
    guild.id,
    userId,
  );

  if (existing) {
    const looked = await lookUpChannel(client, existing.channel_id);

    if (looked.transient) {
      // Could not confirm the room is gone: keep its record rather than
      // orphaning a room the member may still be sitting in.
      console.warn(
        `[Voicey] Could not check the existing temp channel ${existing.channel_id} (${describeError(looked.error)}); keeping it.`,
      );

      await moveMember(guild, userId, existing.channel_id);

      return;
    }

    if (looked.channel) {
      await moveMember(
        guild,
        userId,
        existing.channel_id,
      );

      return;
    }

    deleteTempChannel(existing.channel_id);
  }

  const member =
    guild.members.get(userId) ??
    (await guild.fetchMember(userId).catch(() => null));

  const displayName =
    member?.displayName ?? 'user';

  const parentId = await resolveParentId(
    client,
    guild,
    settings,
  );

  const channel = await createVoiceChannel(
    guild,
    {
      type: ChannelType.GuildVoice,
      name: formatChannelName(
        settings.name_template ||
          t(settings.language, 'setup.default_channel_name', { name: displayName }),
        displayName,
        1,
      ),
      userLimit: 0,
    },
    parentId,
  );

  createTempChannel(
    channel.id,
    guild.id,
    userId,
  );

  await channel.permissionOverwrites.edit(userId, {
    type: OverwriteType.Member,
    allow: [PermissionFlags.Connect, PermissionFlags.ViewChannel],
    deny: [],
  }).catch((err) => {
    console.warn(
      `[Voicey] Failed to grant temp-channel owner access for ${userId}:`,
      describeError(err),
    );
  });

  const isGuildOwner = guild.ownerId === userId;

  if (isGuildOwner) {
    const joinNotice = new EmbedBuilder()
      .setTitle(`${Emojis.voicey} Voice channel ready`)
      .setDescription(
        `Your temporary channel ${
          channel.toString?.() ?? `<#${channel.id}>`
        } is ready.\n\n` +
        `Please join it manually because Fluxer does not allow bots to move the server owner.`,
      )
      .setColor(0x4641d9);

    const joinChannel =
      client.channels.get(settings.join_channel_id) ??
      (await client.channels.fetch(settings.join_channel_id).catch(() => null));

    await joinChannel?.send?.({ embeds: [joinNotice] }).catch(() => {});
  } else {
    // Check the three move conditions first: a blocked move is reported once
    // with its cause instead of being retried into three identical warnings.
    const block = describeMoveBlock(guild, userId, channel.id);
    let moved = false;

    if (!block) {
      moved = await moveMember(guild, userId, channel.id);

      if (!moved) {
        await new Promise((resolve) => setTimeout(resolve, 350));
        moved = await moveMember(guild, userId, channel.id);
      }
    }

    if (!moved) {
      const joinNotice = new EmbedBuilder()
        .setTitle(`${Emojis.voicey} Voice channel ready`)
        .setDescription(
          `Your temporary channel ${
            channel.toString?.() ?? `<#${channel.id}>`
          } is ready, but Voicey could not move you automatically.` +
          (block ? `\n\n${block}` : '') +
          `\n\nPlease join it manually.`,
        )
        .setColor(0x4641d9);

      await channel.send({ embeds: [joinNotice] }).catch(() => {});
    }
  }

  await postDashboard(
    client,
    channel,
    settings.language,
    settings.prefix ?? '!',
  ).catch(() => {});

  setTimeout(() => {
    sweepEmptyChannels(
      client,
      guild,
    ).catch(() => {});
  }, NEW_CHANNEL_GRACE_MS + 2_000).unref?.();
}

// Distinguishes "the room is gone" from "the lookup failed", so a transient
// API error never deletes the record of a room that still exists.
async function lookUpChannel(client, channelId) {
  const cached = client.channels.get(channelId);

  if (cached) return { channel: cached, transient: false, error: null };

  try {
    const channel = await client.channels.fetch(channelId);

    return { channel: channel ?? null, transient: false, error: null };
  } catch (err) {
    const code = String(err?.code ?? err?.statusCode ?? err?.status ?? '');
    const message = String(err?.message ?? '').toLowerCase();
    const gone =
      code === '10003' ||
      code === '404' ||
      message.includes('unknown channel') ||
      message.includes('not found');

    return { channel: null, transient: !gone, error: err };
  }
}

export async function sweepEmptyChannels(
  client,
  guild,
) {

  if (!hasGuildState(guild.id)) {
    return;
  }

  const now = Date.now();

  for (const row of tempChannelsForGuild(
    guild.id,
  )) {
    const looked = await lookUpChannel(client, row.channel_id);

    if (looked.transient) {
      // A failed lookup is not proof the room is gone. Deleting the row here
      // would leave a live room untracked, and time spent in it would never be
      // counted. Skip this row and try again on the next sweep.
      console.warn(
        `[Voicey] Could not check temp channel ${row.channel_id} (${describeError(looked.error)}); keeping its record.`,
      );
      continue;
    }

    const channel = looked.channel;

    if (!channel) {
      deleteTempChannel(row.channel_id);
      continue;
    }

    if (
      now - row.created_at * 1000 <
      NEW_CHANNEL_GRACE_MS
    ) {
      continue;
    }

    let memberCount = countMembersInChannel(guild, row.channel_id);

    if (
      memberCount === 0 &&
      getUserVoiceChannelId(guild.id, row.owner_id) === row.channel_id
    ) {
      memberCount = 1;
    }

    if (memberCount === 0 && hasVoiceXpSessionInChannel(row.channel_id)) {
      memberCount = 1;
    }

    if (memberCount !== 0) {
      if (row.empty_since) {
        setTempChannelEmptySince(row.channel_id, null);
      }
      continue;
    }

    const settings = getGuildSettings(guild.id);
    const delaySeconds = Math.max(0, Number(settings?.deletion_delay ?? 60));
    const nowSeconds = Math.floor(Date.now() / 1000);

    if (!row.empty_since) {
      setTempChannelEmptySince(row.channel_id, nowSeconds);

      if (delaySeconds > 0) {
        setTimeout(() => {
          sweepEmptyChannels(client, guild).catch(() => {});
        }, (delaySeconds + 1) * 1000).unref?.();
        continue;
      }
    }

    if (nowSeconds - (row.empty_since ?? nowSeconds) < delaySeconds) {
      continue;
    }

    try {
      await channel.delete();
      deleteTempChannel(row.channel_id);
    } catch {

    }
  }
}

export function resolveOwnedChannel(
  guildId,
  userId,
) {
  return getTempChannelByOwner(
    guildId,
    userId,
  );
}

export function resolveCurrentChannel(
  guild,
  userId,
) {
  const channelId =
    getUserVoiceChannelId(
      guild.id,
      userId,
    );

  return channelId
    ? getTempChannel(channelId)
    : null;
}

export async function transferOwnership(
  client,
  guild,
  tempChannel,
  newOwnerId,
) {
  const previousOwnerId =
    tempChannel.owner_id;

  setChannelOwner(
    tempChannel.channel_id,
    newOwnerId,
  );

  const channel =
    client.channels.get(
      tempChannel.channel_id,
    ) ??
    (await client.channels
      .fetch(tempChannel.channel_id)
      .catch(() => null));

  if (!channel) return;

  if (
    previousOwnerId &&
    previousOwnerId !== newOwnerId
  ) {
    await channel.permissionOverwrites
      .delete(previousOwnerId)
      .catch(() => {});
  }

  if (guild.ownerId !== newOwnerId) {
    await channel.permissionOverwrites
      .edit(newOwnerId, {
        type: OverwriteType.Member,
        allow: [
          PermissionFlags.Connect,
          PermissionFlags.ViewChannel,
        ],
      })
      .catch(() => {});
  }
}

export function buildErrorEmbed(
  locale,
  key,
  vars = {},
) {
  const prefix =
    vars.prefix ??
    process.env.BOT_PREFIX?.trim() ??
    '!';

  return new EmbedBuilder()
    .setDescription(
      `${Emojis.error} ${t(
        locale,
        key,
        {
          ...vars,
          prefix,
        },
      )}`,
    )
    .setColor(0x4641d9);
}

export function buildSuccessEmbed(
  locale,
  key,
  vars = {},
) {
  const prefix =
    vars.prefix ??
    process.env.BOT_PREFIX?.trim() ??
    '!';

  return new EmbedBuilder()
    .setDescription(
      `${Emojis.success} ${t(
        locale,
        key,
        {
          ...vars,
          prefix,
        },
      )}`,
    )
    .setColor(0x4641d9);
}