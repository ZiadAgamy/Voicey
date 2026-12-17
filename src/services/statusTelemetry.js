import fs from 'node:fs';
import { allTempChannels } from '../db/index.js';

const STATUS_URL = (process.env.STATUS_API_URL || '').replace(/\/+$/, '');
const STATUS_TOKEN = process.env.STATUS_API_TOKEN || '';
const API_BASE = (process.env.FLUXER_API_BASE || 'https://api.fluxer.app/api/v1').replace(/\/+$/, '');
const INTERVAL_MS = Math.max(5_000, Number(process.env.STATUS_HEARTBEAT_INTERVAL_MS || 5_000));
const API_INTERVAL_MS = Math.max(15_000, Number(process.env.STATUS_API_CHECK_INTERVAL_MS || 30_000));

let startedAt = Date.now();
let timer;
let lastApiCheck = 0;
let apiLatencyMs = null;
let apiReachable = false;
let lastNetwork = null;
let networkMbps = 0;
let previousCpuUsage = process.cpuUsage();
let previousCpuAt = Date.now();
let cpuPercent = 0;

function readNetwork() {
  try {
    const lines = fs.readFileSync('/proc/net/dev', 'utf8').trim().split('\n').slice(2);
    let rx = 0, tx = 0;
    for (const line of lines) {
      const parts = line.replace(':', ' ').trim().split(/\s+/);
      if (parts.length >= 10 && parts[0] !== 'lo') {
        rx += Number(parts[1]) || 0;
        tx += Number(parts[9]) || 0;
      }
    }
    const now = Date.now();
    if (lastNetwork) {
      const seconds = Math.max(0.001, (now - lastNetwork.at) / 1000);
      networkMbps = ((rx - lastNetwork.rx) + (tx - lastNetwork.tx)) * 8 / seconds / 1_000_000;
    }
    lastNetwork = { rx, tx, at: now };
  } catch { /* Container may not expose /proc/net/dev. */ }
}

function cpuUsage() {
  const now = Date.now();
  const current = process.cpuUsage();
  const elapsedMicros = Math.max(1, (now - previousCpuAt) * 1000);
  const usedMicros = (current.user - previousCpuUsage.user) + (current.system - previousCpuUsage.system);
  cpuPercent = Math.max(0, Math.min(100, usedMicros / elapsedMicros * 100));
  previousCpuUsage = current;
  previousCpuAt = now;
}

async function checkFluxerApi() {
  const token = process.env.FLUXER_BOT_TOKEN;
  if (!token) return;
  const started = performance.now();
  try {
    const response = await fetch(`${API_BASE}/users/@me`, {
      headers: { Authorization: `Bot ${token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(8_000),
    });
    apiLatencyMs = Math.round(performance.now() - started);
    apiReachable = response.ok;
    await response.arrayBuffer().catch(() => {});
  } catch {
    apiLatencyMs = null;
    apiReachable = false;
  }
  lastApiCheck = Date.now();
}

async function sendHeartbeat(client) {
  if (!STATUS_URL || !STATUS_TOKEN) return;
  const memory = process.memoryUsage();
  readNetwork();
  cpuUsage();
  if (Date.now() - lastApiCheck >= API_INTERVAL_MS) await checkFluxerApi();

  const payload = {
    timestamp: Date.now(),
    online: Boolean(client?.user),
    startedAt,
    guildCount: client?.guilds?.size ?? null,
    activeTempChannels: allTempChannels().length,
    gatewayPingMs: Number.isFinite(client?.ws?.ping) ? Math.round(client.ws.ping) : null,
    apiLatencyMs,
    apiReachable,
    processUptimeSeconds: Math.floor(process.uptime()),
    cpuPercent: Number(cpuPercent.toFixed(1)),
    memoryUsedBytes: memory.rss,
    memoryHeapUsedBytes: memory.heapUsed,
    networkMbps: Number(networkMbps.toFixed(3)),
  };

  try {
    await fetch(`${STATUS_URL}/api/heartbeat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${STATUS_TOKEN}` },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5_000),
    });
  } catch (error) {
    console.warn('[Voicey] Status heartbeat failed:', error.message);
  }
}

export function startStatusTelemetry(client) {
  if (!STATUS_URL || !STATUS_TOKEN) {
    console.log('[Voicey] Status telemetry disabled (STATUS_API_URL or STATUS_API_TOKEN missing).');
    return;
  }
  if (timer) clearInterval(timer);
  sendHeartbeat(client).catch(() => {});
  timer = setInterval(() => sendHeartbeat(client).catch(() => {}), INTERVAL_MS);
  timer.unref?.();
  console.log(`[Voicey] Status telemetry enabled (${INTERVAL_MS}ms).`);
}
