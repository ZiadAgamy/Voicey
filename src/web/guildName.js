// The guild's name as Fluxer has it right now.
//
// Used where a cached name would be unsafe, such as confirming a destructive
// action: the dashboard may have been open for hours and the server could have
// been renamed since it loaded.
const DEFAULT_BASE = 'https://fluxer.com/api';

export async function currentGuildName(botGuild, opts = {}) {
  const token = opts.token ?? process.env.FLUXER_BOT_TOKEN;
  const base = (opts.base ?? process.env.FLUXER_API_BASE ?? DEFAULT_BASE).replace(/\/+$/, '');
  const id = botGuild?.id ?? botGuild;

  if (token && id) {
    try {
      const res = await fetch(`${base}/v1/guilds/${id}`, {
        headers: { Authorization: `Bot ${token}` },
      });
      if (res.ok) {
        const body = await res.json();
        if (body?.name) return String(body.name);
      }
    } catch {
      // Fluxer did not answer; fall through to the name the bot holds.
    }
  }
  return String(botGuild?.name ?? '');
}
