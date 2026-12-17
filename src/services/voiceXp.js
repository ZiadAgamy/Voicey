import {
  getGuildSettings,
  getVoiceXpSettings,
  voiceXpAddSeconds,
  voiceXpGet,
  voiceXpTop,
  voiceXpRankOf,
  voiceXpSessionUpsert,
  voiceXpSessionSetTick,
  voiceXpSessionDelete,
  voiceXpSessions,
  getTempChannel,
  voiceXpExcludedRoles,
} from '../db/index.js';
import { getUserVoiceChannelId, voiceStateSnapshot } from './voiceState.js';
import { t } from '../i18n/index.js';

const TICK_MS = 60_000;
// A tick never credits more than this, so a process that was frozen or a clock
// jump can never hand out a huge block of XP.
const MAX_TICK_SECONDS = 300;
// A session survives this many ticks in which the voice cache does not confirm
// the member is still in the room. One tick of slack absorbs a stale cache or a
// VoiceStatesSync that has not landed yet; a real leave closes the session
// without crediting the unconfirmed gap.
const MISSES_BEFORE_SETTLE = 2;

const misses = new Map();

export function levelForXp(xp) {
  return Math.floor(Math.sqrt(Math.max(0, xp) / 50));
}

export function xpForLevel(level) {
  return 50 * Math.max(0, level) * Math.max(0, level);
}

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

function isTempChannel(channelId) {
  if (!channelId) return false;
  try {
    return Boolean(getTempChannel(channelId));
  } catch {
    return false;
  }
}

// The "join to create" room is a lobby, never a place to earn time. Excluding it
// by id means a stale temp-channel row for that room can never leak XP.
function isTriggerChannel(guildId, channelId) {
  if (!channelId) return false;
  try {
    const settings = getGuildSettings(guildId);
    return Boolean(settings?.join_channel_id) && String(settings.join_channel_id) === String(channelId);
  } catch {
    return false;
  }
}

export function isCountableChannel(guildId, channelId) {
  if (!channelId) return false;
  if (isTriggerChannel(guildId, channelId)) return false;
  return isTempChannel(channelId);
}

// Role ids a member currently holds, read from the event payload first and the
// client cache second. Returns null when neither can be read, so an unreadable
// member is never wrongly excluded.
function memberRoleIds(client, guildId, userId, data) {
  const fromEvent = data?.member?.roles ?? data?.roles ?? null;
  if (Array.isArray(fromEvent)) return fromEvent.map(String);

  const member =
    client?.guilds?.get?.(guildId)?.members?.cache?.get?.(userId) ??
    client?.guilds?.get?.(guildId)?.members?.get?.(userId) ??
    null;

  const roles = member?.roles;
  if (!roles) return null;
  if (Array.isArray(roles)) return roles.map((r) => String(r?.id ?? r));
  if (typeof roles.keys === 'function') return [...roles.keys()].map(String);
  if (typeof roles.cache?.keys === 'function') return [...roles.cache.keys()].map(String);
  return null;
}

/**
 * True when the member holds any role the server excluded from voice XP. The
 * exclusion list is checked on every event and every tick, so adding the role
 * stops the counting immediately and removing it starts it again.
 */
export function isVoiceXpExcluded(client, guildId, userId, data) {
  const excluded = voiceXpExcludedRoles(guildId);
  if (!excluded.length) return false;

  const held = memberRoleIds(client, guildId, userId, data);
  if (!held) return false;

  return held.some((roleId) => excluded.includes(String(roleId)));
}

// Role ids straight from the API, cached for two minutes. The member cache can
// lag behind a role change, and acting on a stale list would either pay an
// excluded member or stop paying an eligible one.
const roleFetchCache = new Map();
const ROLE_FETCH_TTL_MS = 120_000;

async function apiMemberInfo(guildId, userId) {
  const key = `${guildId}:${userId}`;
  const hit = roleFetchCache.get(key);
  if (hit && Date.now() - hit.at < ROLE_FETCH_TTL_MS) return hit;

  const token = process.env.FLUXER_BOT_TOKEN;
  const base = (process.env.FLUXER_API_BASE ?? 'https://fluxer.com/api').replace(/\/+$/, '');
  if (!token) return null;

  try {
    const res = await fetch(`${base}/v1/guilds/${guildId}/members/${userId}`, {
      headers: { Authorization: `Bot ${token}` },
    });
    if (!res.ok) return null;
    const body = await res.json();
    const roles = Array.isArray(body?.roles) ? body.roles.map(String) : null;
    const bot = Boolean(body?.user?.bot);
    if (roles) roleFetchCache.set(key, { roles, bot, at: Date.now() });
    return { roles, bot };
  } catch {
    return null;
  }
}

/**
 * Same check, but confirms with Fluxer before acting on an exclusion. The member
 * cache can lag behind a role change, so a cached "excluded" is verified with a
 * fresh member fetch; a cached "not excluded" needs no fetch.
 */
async function isExcludedFresh(client, guildId, userId) {
  const excluded = voiceXpExcludedRoles(guildId);
  if (!excluded.length) return false;

  const info = await apiMemberInfo(guildId, userId);

  // Bots never earn XP, whatever roles they hold.
  if (info?.bot) return true;

  const held = info?.roles ?? memberRoleIds(client, guildId, userId, null);
  if (!held) return isVoiceXpExcluded(client, guildId, userId, null);

  return held.some((roleId) => excluded.includes(String(roleId)));
}

function sessionOf(guildId, userId) {
  return voiceXpSessions().find(
    (s) => String(s.guild_id) === String(guildId) && String(s.user_id) === String(userId),
  );
}

function credit(session, now, settings) {
  const delta = Math.min(MAX_TICK_SECONDS, Math.max(0, now - Number(session.last_tick_at)));
  if (delta <= 0) return { delta: 0, levelBefore: null, levelAfter: null };

  // The stored level is derived from the stored XP, so comparing it around the
  // credit is what makes a level-up fire exactly once: the next credit starts
  // from the new level.
  const before = voiceXpGet(session.guild_id, session.user_id);
  const levelBefore = levelForXp(xpForSeconds(before.seconds, settings.xp_per_minute));
  const row = voiceXpAddSeconds(session.guild_id, session.user_id, delta, settings.xp_per_minute);

  return { delta, levelBefore, levelAfter: row.level };
}

/**
 * Level-up message: one line in the room the member is sitting in. The server
 * can replace the text; an empty template falls back to the language default.
 * Variables: {user} mention, {username}, {level}, {xp}, {rank}, {time}.
 */
async function announceLevelUp(client, session, settings, level) {
  if (!settings.levelup_enabled) return;

  const locale = getGuildSettings(session.guild_id)?.language ?? 'en';
  const profile = getVoiceXpProfile(session.guild_id, session.user_id);
  const member = client?.users?.get?.(session.user_id) ?? null;
  const template = String(settings.levelup_message ?? '').trim() || t(locale, 'xp.levelup_default');

  const text = template
    .replaceAll('{user}', `<@${session.user_id}>`)
    .replaceAll('{username}', member?.username ?? String(session.user_id))
    .replaceAll('{level}', String(level))
    .replaceAll('{xp}', String(profile.xp))
    .replaceAll('{rank}', String(profile.rank))
    .replaceAll('{time}', formatDuration(profile.seconds, locale))
    .slice(0, 1900);

  try {
    const channel =
      client?.channels?.get?.(session.channel_id) ??
      (await client?.channels?.fetch?.(session.channel_id).catch(() => null));

    if (!channel?.send) return;

    await channel.send(text);
  } catch (err) {
    console.warn('[Voicey] Voice XP: could not post the level-up message:', err?.message ?? err);
  }
}

function settleSession(client, session, now, settings) {
  const { delta, levelBefore, levelAfter } = credit(session, now, settings);
  voiceXpSessionDelete(session.guild_id, session.user_id);
  misses.delete(`${session.guild_id}:${session.user_id}`);
  if (delta > 0) {
    console.log(
      `[Voicey] Voice XP: ${session.user_id} left ${session.channel_id}, credited ${delta}s`,
    );
  }
  if (levelBefore !== null && levelAfter > levelBefore) {
    void announceLevelUp(client, session, settings, levelAfter);
  }
  return delta;
}

/**
 * Start tracking. Sessions left open by a previous run are resumed, not thrown
 * away: the room is still countable, so the member keeps earning from now on,
 * while the time the bot was offline is never credited.
 */
export function initVoiceXp(client) {
  const now = nowSeconds();
  let resumed = 0;
  let dropped = 0;

  for (const session of voiceXpSessions()) {
    if (isCountableChannel(session.guild_id, session.channel_id)) {
      voiceXpSessionSetTick(session.guild_id, session.user_id, now);
      resumed += 1;
    } else {
      voiceXpSessionDelete(session.guild_id, session.user_id);
      dropped += 1;
    }
  }

  if (resumed || dropped) {
    console.log(
      `[Voicey] Voice XP: resumed ${resumed} open session(s) (offline time not credited), dropped ${dropped} stale session(s).`,
    );
  }

  const timer = setInterval(() => { tick(client).catch(() => {}); }, TICK_MS);
  timer.unref?.();
  return timer;
}

/**
 * One voice-state event. The cache in voiceState.js is updated by its own
 * listener before this runs, so the cache is the freshest truth about where the
 * member is; the event payload is only the fallback. Reading the cache first
 * means a state-only update (mute, deafen, stream) can never be mistaken for
 * leaving the room.
 */
export function handleVoiceXpUpdate(client, data) {
  const guildId = data?.guild_id ?? data?.guildId;
  const userId = data?.user_id ?? data?.userId ?? data?.user?.id;
  if (!guildId || !userId) return;

  const debugGuild = process.env.VOICEY_DEBUG_VOICE;
  if (debugGuild && (debugGuild === '1' || String(debugGuild) === String(guildId))) {
    console.log(`[Voicey] Voice XP debug: ${JSON.stringify(data)}`);
  }

  const payloadChannel = data?.channel_id ?? data?.channelId ?? null;
  const cachedChannel = getUserVoiceChannelId(guildId, userId);
  const channelId = cachedChannel ?? payloadChannel ?? null;

  const settings = getVoiceXpSettings(guildId);
  const now = nowSeconds();

  if (!settings.enabled) {
    const existing = sessionOf(guildId, userId);
    if (existing) settleSession(client, existing, now, settings);
    return;
  }

  const isBotMember = Boolean(data?.member?.user?.bot ?? data?.user?.bot);
  if (isBotMember) return;

  if (isCountableChannel(guildId, channelId) && !isVoiceXpExcluded(client, guildId, userId, data)) {
    const existing = sessionOf(guildId, userId);
    if (existing && String(existing.channel_id) !== String(channelId)) {
      settleSession(client, existing, now, settings);
    }
    voiceXpSessionUpsert(guildId, userId, channelId, now);
    misses.delete(`${guildId}:${userId}`);
    if (!existing || String(existing.channel_id) !== String(channelId)) {
      console.log(`[Voicey] Voice XP: ${userId} started counting in ${channelId}`);
    }
    return;
  }

  const existing = sessionOf(guildId, userId);
  if (existing) settleSession(client, existing, now, settings);
}

async function tick(client) {
  const now = nowSeconds();

  for (const session of voiceXpSessions()) {
    const key = `${session.guild_id}:${session.user_id}`;
    const settings = getVoiceXpSettings(session.guild_id);

    if (!settings.enabled) {
      voiceXpSessionDelete(session.guild_id, session.user_id);
      misses.delete(key);
      continue;
    }

    // A member who now holds an excluded role stops earning at once: the
    // session is settled here, with no grace, so nothing accrues while the role
    // is on.
    if (await isExcludedFresh(client, session.guild_id, session.user_id)) {
      settleSession(client, session, now, settings);
      console.log(
        `[Voicey] Voice XP: ${session.user_id} holds an excluded role, stopped counting in ${session.channel_id}`,
      );
      continue;
    }

    const currentChannel = getUserVoiceChannelId(session.guild_id, session.user_id);
    const stillInside =
      String(currentChannel ?? '') === String(session.channel_id) &&
      isCountableChannel(session.guild_id, session.channel_id);

    if (!stillInside) {
      const count = (misses.get(key) ?? 0) + 1;
      if (count >= MISSES_BEFORE_SETTLE) {
        settleSession(client, session, now, settings);
      } else {
        misses.set(key, count);
      }
      continue;
    }

    misses.delete(key);
    const { levelBefore, levelAfter } = credit(session, now, settings);
    voiceXpSessionSetTick(session.guild_id, session.user_id, now);
    if (levelBefore !== null && levelAfter > levelBefore) {
      await announceLevelUp(client, session, settings, levelAfter);
    }
  }
  // Reconcile: anyone the voice cache shows inside a countable room without a
  // session starts one now. This covers a member who regained eligibility (an
  // excluded role removed) or a join whose event never reached us.
  for (const state of voiceStateSnapshot()) {
    const settings = getVoiceXpSettings(state.guildId);
    if (!settings.enabled) continue;
    if (!isCountableChannel(state.guildId, state.channelId)) continue;
    if (sessionOf(state.guildId, state.userId)) continue;
    if (await isExcludedFresh(client, state.guildId, state.userId)) continue;

    voiceXpSessionUpsert(state.guildId, state.userId, state.channelId, now);
    console.log(`[Voicey] Voice XP: ${state.userId} started counting in ${state.channelId}`);
  }
}

// Exposed so a test harness can drive the same loop the interval runs.
export async function runVoiceXpTick(client) {
  await tick(client);
}

// Time on a card or in an embed, in the guild's language ("5m", "5 د").
export function formatDuration(seconds, locale = 'en') {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${t(locale, 'xp.dur_h', { n: h })} ${t(locale, 'xp.dur_m', { n: m })}`;
  if (m > 0) return t(locale, 'xp.dur_m', { n: m });
  return t(locale, 'xp.dur_s', { n: s });
}

export function xpForSeconds(seconds, xpPerMinute) {
  const rate = Math.max(0, Number(xpPerMinute) || 0);
  return Math.floor((Math.max(0, Number(seconds) || 0) / 60) * rate);
}

export function getVoiceXpProfile(guildId, userId) {
  const row = voiceXpGet(guildId, userId);
  const settings = getVoiceXpSettings(guildId);
  const xp = xpForSeconds(row.seconds, settings.xp_per_minute);
  const level = levelForXp(xp);
  const floorXp = xpForLevel(level);
  const nextXp = xpForLevel(level + 1);
  return {
    ...row,
    xp,
    level,
    rank: voiceXpRankOf(guildId, userId),
    xpIntoLevel: Math.max(0, xp - floorXp),
    xpForNext: Math.max(1, nextXp - floorXp),
  };
}

export function getVoiceXpLeaderboard(guildId, limit = 10) {
  const settings = getVoiceXpSettings(guildId);
  return voiceXpTop(guildId, limit).map((row, index) => {
    const xp = xpForSeconds(row.seconds, settings.xp_per_minute);
    return { ...row, xp, level: levelForXp(xp), position: index + 1 };
  });
}

export { getVoiceXpSettings };
