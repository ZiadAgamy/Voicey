import { PermissionFlags } from '@fluxerjs/core';
import { getGuildSettings, getTempChannel, tempChannelsForGuild } from '../db/index.js';
import { hasGuildState } from './voiceState.js';

const CHECKS = [
  ['View Channel', PermissionFlags.ViewChannel],
  ['Send Messages', PermissionFlags.SendMessages],
  ['Embed Links', PermissionFlags.EmbedLinks],
  ['Manage Channels', PermissionFlags.ManageChannels],
  ['Move Members', PermissionFlags.MoveMembers],
  ['Create Invite', PermissionFlags.CreateInstantInvite],
  ['Connect', PermissionFlags.Connect],
  ['Add Reactions', PermissionFlags.AddReactions],
  ['Read Message History', PermissionFlags.ReadMessageHistory],
];

export async function getBotPermissionChecks(guild, channel = null, category = null) {
  const botMember =
    guild.members.me ??
    (await guild.fetchMember?.(guild.client?.user?.id).catch(() => null));

  if (!botMember) {
    return CHECKS.map(([name]) => ({ name, ok: false, reason: 'Bot member unavailable' }));
  }

  const checks = CHECKS.map(([name, flag]) => {
    try {
      const permissions = channel && typeof botMember.permissionsIn === 'function'
        ? botMember.permissionsIn(channel)
        : botMember.permissions;
      return { name, ok: permissions?.has(flag) === true };
    } catch {
      return { name, ok: false };
    }
  });

  // Creating a room needs Manage Channels in the parent category when a parent
  // is sent, and in the guild otherwise. The channel-level checks above can all
  // pass while room creation still fails, so check the place rooms are made.
  let createOk = false;

  try {
    const permissions = category && typeof botMember.permissionsIn === 'function'
      ? botMember.permissionsIn(category)
      : botMember.permissions;
    createOk = permissions?.has(PermissionFlags.ManageChannels) === true;
  } catch {
    createOk = false;
  }

  checks.push({
    name: category ? 'Manage Channels (temp category)' : 'Manage Channels (server)',
    ok: createOk,
  });

  return checks;
}

export async function diagnoseGuild(guild, client) {
  const settings = getGuildSettings(guild.id);
  const joinChannel = settings?.join_channel_id
    ? client.channels.get(settings.join_channel_id) ??
      (await client.channels.fetch(settings.join_channel_id).catch(() => null))
    : null;

  const category = settings?.category_id
    ? client.channels.get(settings.category_id) ??
      (await client.channels.fetch(settings.category_id).catch(() => null))
    : null;

  const permissionChecks = await getBotPermissionChecks(guild, joinChannel, category);
  const configured = Boolean(settings?.join_channel_id && settings?.category_id);
  const channels = tempChannelsForGuild(guild.id);

  const checks = [
    { name: 'Database', ok: Boolean(settings) },
    { name: 'Join-to-Create setup', ok: configured },
    { name: 'Join channel exists', ok: Boolean(joinChannel) },
    { name: 'Category exists', ok: Boolean(category) },
    { name: 'Voice state sync', ok: hasGuildState(guild.id) },
    ...permissionChecks,
    { name: 'Temp channel records', ok: channels.every((row) => Boolean(getTempChannel(row.channel_id))) },
  ];

  const failed = checks.filter((check) => !check.ok);

  return {
    healthy: failed.length === 0,
    checks,
    failed,
    settings,
    tempChannelCount: channels.length,
  };
}
