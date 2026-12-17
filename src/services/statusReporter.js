import fs from 'node:fs';
import { Events } from '@fluxerjs/core';
import os from 'node:os';

import { allTempChannels } from '../db/index.js';
import { getGuildVoiceStates } from './voiceState.js';

/**
 * Status reporter: every few seconds Voicey sends a small "heartbeat" to the
 * separate status server (status.voicey.bot). The status server uses it to show
 * uptime / ping / active channels and to detect when Voicey goes down.
 *
 * It sends only numbers (no messages, no user data): uptime, gateway ping, how many
 * temporary channels/members exist, and RAM / CPU / network usage of this host.
 *
 * Enable it with STATUS_PUSH_URL + STATUS_PUSH_TOKEN in .env. Without them it does nothing.
 */

const URL_ENV = process.env.STATUS_PUSH_URL?.trim();
const TOKEN_ENV = process.env.STATUS_PUSH_TOKEN?.trim();
const INTERVAL_MS = Math.max(2000, Number(process.env.STATUS_PUSH_INTERVAL_MS) || 5000);
const REQUEST_TIMEOUT_MS = 4000;

const startedAt = Date.now() - Math.round(process.uptime() * 1000);

// ---------------------------------------------------------------------------
// host metrics (container aware: reads cgroup limits first, falls back to the OS)
// ---------------------------------------------------------------------------

const readText = (file) => {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
};
const readNumber = (file) => {
  const raw = readText(file)?.trim();
  if (!raw || raw === 'max') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
};
const statValue = (text, key) => {
  const m = text?.match(new RegExp(`^${key}\\s+(\\d+)`, 'm'));
  return m ? Number(m[1]) : null;
};

function readMemory() {
  const hostTotal = os.totalmem();
  let used = null;
  let limit = null;
  let source = 'os';

  // cgroup v2
  const cur2 = readNumber('/sys/fs/cgroup/memory.current');
  if (cur2 != null) {
    const inactive = statValue(readText('/sys/fs/cgroup/memory.stat'), 'inactive_file') ?? 0;
    used = Math.max(0, cur2 - inactive);
    limit = readNumber('/sys/fs/cgroup/memory.max');
    source = 'cgroup2';
  } else {
    // cgroup v1
    const cur1 = readNumber('/sys/fs/cgroup/memory/memory.usage_in_bytes');
    if (cur1 != null) {
      const inactive = statValue(readText('/sys/fs/cgroup/memory/memory.stat'), 'total_inactive_file') ?? 0;
      used = Math.max(0, cur1 - inactive);
      limit = readNumber('/sys/fs/cgroup/memory/memory.limit_in_bytes');
      source = 'cgroup1';
    }
  }

  if (used == null) { used = hostTotal - os.freemem(); }
  // "no limit" shows up as a missing value or an absurdly large number.
  if (limit == null || limit <= 0 || limit > hostTotal * 1.01) limit = hostTotal;

  const mu = process.memoryUsage();
  return { usedBytes: used, limitBytes: limit, rssBytes: mu.rss, heapUsedBytes: mu.heapUsed, source };
}

let lastCpu = null;
function cpuLimitCores() {
  const max2 = readText('/sys/fs/cgroup/cpu.max');
  if (max2) {
    const [quota, period] = max2.trim().split(/\s+/);
    if (quota && quota !== 'max' && Number(period) > 0) return Number(quota) / Number(period);
  } else {
    const q = readNumber('/sys/fs/cgroup/cpu/cpu.cfs_quota_us');
    const p = readNumber('/sys/fs/cgroup/cpu/cpu.cfs_period_us');
    if (q != null && q > 0 && p) return q / p;
  }
  return os.availableParallelism?.() ?? os.cpus().length ?? 1;
}
function cpuUsageSeconds() {
  const stat2 = readText('/sys/fs/cgroup/cpu.stat');
  const usec = statValue(stat2, 'usage_usec');
  if (usec != null) return { seconds: usec / 1e6, scope: 'container' };
  const ns = readNumber('/sys/fs/cgroup/cpuacct/cpuacct.usage') ?? readNumber('/sys/fs/cgroup/cpu/cpuacct.usage');
  if (ns != null) return { seconds: ns / 1e9, scope: 'container' };
  const p = process.cpuUsage();
  return { seconds: (p.user + p.system) / 1e6, scope: 'process' };
}
function readCpu() {
  const now = process.hrtime.bigint();
  const { seconds, scope } = cpuUsageSeconds();
  const limitCores = cpuLimitCores();
  let percent = null;
  if (lastCpu && lastCpu.scope === scope) {
    const dt = Number(now - lastCpu.at) / 1e9;
    if (dt > 0) percent = Math.max(0, ((seconds - lastCpu.seconds) / dt / limitCores) * 100);
  }
  lastCpu = { at: now, seconds, scope };
  return { percent: percent == null ? null : Math.min(percent, 999), limitCores: Math.round(limitCores * 100) / 100, scope };
}

let lastNet = null;
let netBaseline = null;
function readNetworkCounters() {
  const text = readText('/proc/net/dev');
  if (!text) return null;
  let rx = 0;
  let tx = 0;
  for (const line of text.split('\n').slice(2)) {
    const [iface, rest] = line.split(':');
    if (!rest || iface.trim() === 'lo') continue;
    const cols = rest.trim().split(/\s+/).map(Number);
    rx += cols[0] || 0;
    tx += cols[8] || 0;
  }
  return { rx, tx };
}
function readNetwork() {
  const counters = readNetworkCounters();
  if (!counters) return null;
  const now = Date.now();
  netBaseline ??= counters;
  let rxBps = null;
  let txBps = null;
  if (lastNet) {
    const dt = (now - lastNet.at) / 1000;
    if (dt > 0 && counters.rx >= lastNet.rx && counters.tx >= lastNet.tx) {
      rxBps = (counters.rx - lastNet.rx) / dt;
      txBps = (counters.tx - lastNet.tx) / dt;
    }
  }
  lastNet = { ...counters, at: now };
  return {
    rxBps, txBps,
    rxTotal: counters.rx, txTotal: counters.tx,
    rxSince: Math.max(0, counters.rx - netBaseline.rx),
    txSince: Math.max(0, counters.tx - netBaseline.tx),
  };
}

// ---------------------------------------------------------------------------
// bot numbers
// ---------------------------------------------------------------------------

function countChannels() {
  try {
    const rows = allTempChannels();
    const byGuild = new Map();
    for (const row of rows) {
      const set = byGuild.get(String(row.guild_id)) ?? new Set();
      set.add(String(row.channel_id));
      byGuild.set(String(row.guild_id), set);
    }
    let members = 0;
    for (const [guildId, channelIds] of byGuild) {
      for (const state of getGuildVoiceStates(guildId)) {
        if (channelIds.has(String(state.channelId))) members += 1;
      }
    }
    return { active: rows.length, members };
  } catch {
    return { active: null, members: null };
  }
}

const packageVersion = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version ?? null; } catch { return null; }
})();

function gatewayPing(client) {
  try {
    const ping = client.ws?.ping;
    return typeof ping === 'number' && ping >= 0 ? Math.round(ping) : null;
  } catch {
    return null; // not logged in yet
  }
}

function buildHeartbeat(client) {
  return {
    v: 1,
    sentAt: Date.now(),
    startedAt,
    bot: {
      id: client.user?.id ? String(client.user.id) : null,
      name: client.user?.username ?? 'Voicey',
      ready: Boolean(client?.user) && gatewayReady,
      ping: gatewayPing(client),
      guilds: client.guilds?.size ?? 0,
      version: packageVersion,
      node: process.version,
    },
    channels: countChannels(),
    host: { mem: readMemory(), cpu: readCpu(), net: readNetwork() },
  };
}

// ---------------------------------------------------------------------------
// sender
// ---------------------------------------------------------------------------

let activeClient = null;
let activeTimer = null;

// Gateway readiness, kept in step with the shard's own events so the status page
// goes red when the bot stops hearing the gateway, not only when the process dies.
let gatewayReady = true;
const wiredClients = new WeakSet();

function wireGatewayState(client) {
  if (!client || wiredClients.has(client)) return;
  wiredClients.add(client);

  client.on(Events.ShardDisconnect, () => { gatewayReady = false; });
  client.on(Events.ShardReconnecting, () => { gatewayReady = false; });
  client.on(Events.ShardReady, () => { gatewayReady = true; });
  client.on(Events.ShardResumed, () => { gatewayReady = true; });
}

export function startStatusReporter(client) {
  activeClient = client;
  wireGatewayState(client);
  if (activeTimer) return activeTimer;

  if (!URL_ENV || !TOKEN_ENV) {
    console.log('[Voicey] Status reporter is off (set STATUS_PUSH_URL and STATUS_PUSH_TOKEN to enable it).');
    return null;
  }

  let target;
  try {
    target = new URL(URL_ENV);
    if (!/^https?:$/.test(target.protocol)) throw new Error('bad protocol');
  } catch {
    console.warn('[Voicey] STATUS_PUSH_URL is not a valid http(s) URL. Status reporter is off.');
    return null;
  }

  let busy = false;
  let failing = false;

  const beat = async () => {
    if (busy) return;
    busy = true;
    try {
      const res = await fetch(target, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${TOKEN_ENV}`,
          'User-Agent': 'VoiceyStatusReporter/1',
        },
        body: JSON.stringify(buildHeartbeat(activeClient)),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`status server answered ${res.status}`);
      if (failing) { failing = false; console.log('[Voicey] Status reporter: connection to the status server is back.'); }
    } catch (err) {
      // Log only when the state changes, so a status-server outage cannot flood the log webhook.
      if (!failing) {
        failing = true;
        console.warn(`[Voicey] Status reporter cannot reach the status server (${err?.message ?? err}). Retrying quietly.`);
      }
    } finally {
      busy = false;
    }
  };

  beat();
  const timer = setInterval(beat, INTERVAL_MS);
  activeTimer = timer;
  timer.unref?.();
  console.log(`[Voicey] Status reporter on: sending a heartbeat every ${INTERVAL_MS / 1000}s to ${target.origin}.`);
  return timer;
}
