import type { FastifyInstance } from 'fastify';
import { TrackSource } from '@livekit/protocol';
import { getSpaceRoomName } from '../modules/spaces/space-voice.service.js';

interface AfkConfig {
  afkChannelId: string | null;
  afkTimeoutSeconds: number;
}

async function fetchAfkConfig(fastify: FastifyInstance, spaceId: string): Promise<AfkConfig> {
  const fallback: AfkConfig = { afkChannelId: null, afkTimeoutSeconds: 300 };
  const cacheKey = `space:afk_cfg:${spaceId}`;
  try {
    const cached = await fastify.redis.get(cacheKey);
    if (cached) {
      const parsed = JSON.parse(cached) as Partial<AfkConfig>;
      return {
        afkChannelId: parsed.afkChannelId ?? null,
        afkTimeoutSeconds: Number(parsed.afkTimeoutSeconds ?? 300),
      };
    }
  } catch {
    // Ignore cache read error
  }

  if (!fastify.config.SPACES_URL || !fastify.config.INTERNAL_TOKEN) {
    return fallback;
  }

  try {
    const base = fastify.config.SPACES_URL.replace(/\/$/, '');
    const res = await fetch(`${base}/internal/spaces/${encodeURIComponent(spaceId)}/afk`, {
      headers: { 'x-internal-token': fastify.config.INTERNAL_TOKEN },
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return fallback;
    const data = (await res.json()) as Partial<AfkConfig>;
    const cfg: AfkConfig = {
      afkChannelId: data.afkChannelId ?? null,
      afkTimeoutSeconds: Number(data.afkTimeoutSeconds ?? 300),
    };
    await fastify.redis.set(cacheKey, JSON.stringify(cfg), 'EX', 30).catch(() => undefined);
    return cfg;
  } catch {
    return fallback;
  }
}

async function isUserAfkAutoMoveEnabled(
  fastify: FastifyInstance,
  userId: string
): Promise<boolean> {
  const cacheKey = `voice:pref:${userId}`;
  try {
    const cached = await fastify.redis.get(cacheKey);
    if (cached) {
      const parsed = JSON.parse(cached) as { afkAutoMove?: boolean };
      if (parsed.afkAutoMove !== undefined) {
        return Boolean(parsed.afkAutoMove);
      }
    }
  } catch {
    // Ignore cache error
  }

  if (!fastify.config.SPACES_URL || !fastify.config.INTERNAL_TOKEN) {
    return true;
  }

  try {
    const base = fastify.config.SPACES_URL.replace(/\/$/, '');
    const res = await fetch(
      `${base}/internal/users/${encodeURIComponent(userId)}/voice-preferences`,
      {
        headers: { 'x-internal-token': fastify.config.INTERNAL_TOKEN },
        signal: AbortSignal.timeout(2000),
      }
    );
    if (!res.ok) return true;
    const data = (await res.json()) as { afkAutoMove?: boolean };
    const enabled = data.afkAutoMove !== false;
    await fastify.redis
      .set(cacheKey, JSON.stringify({ afkAutoMove: enabled }), 'EX', 60)
      .catch(() => undefined);
    return enabled;
  } catch {
    return true;
  }
}

export async function pollSpaceVoiceRooms(
  fastify: FastifyInstance,
  nowMs: number = Date.now()
): Promise<{ movedToAfk: Array<{ spaceId: string; channelId: string; userId: string }> }> {
  const movedToAfk: Array<{ spaceId: string; channelId: string; userId: string }> = [];
  const activeRooms = await fastify.spaceVoiceService.getActiveRooms();

  for (const { spaceId, channelId } of activeRooms) {
    const roomName = getSpaceRoomName(spaceId, channelId);
    try {
      const lkParticipants = await fastify.livekit.roomService.listParticipants(roomName);
      if (Array.isArray(lkParticipants) && lkParticipants.length > 0) {
        const stored = await fastify.spaceVoiceService.getRawParticipants(spaceId, channelId);
        const storedIds = new Set(stored.map((s) => s.userId));
        for (const lp of lkParticipants) {
          if (!lp.identity) continue;
          const tracks = Array.isArray(lp.tracks) ? lp.tracks : [];
          const micTrack = tracks.find(
            (t: any) => t.source === TrackSource.MICROPHONE || t.type === 0
          );
          const camTrack = tracks.find(
            (t: any) =>
              !t.muted &&
              (t.source === TrackSource.CAMERA || t.source === TrackSource.SCREEN_SHARE)
          );
          const muted = !micTrack || Boolean(micTrack.muted);
          const video = Boolean(camTrack);
          const prev = stored.find((s) => s.userId === lp.identity);
          if (
            !storedIds.has(lp.identity) ||
            prev?.muted !== muted ||
            prev?.video !== video ||
            !prev?.seenInLivekit
          ) {
            await fastify.spaceVoiceService.updateParticipantState(spaceId, channelId, lp.identity, {
              muted,
              video,
              seenInLivekit: true,
            });
          }
        }
      }
    } catch {
      // LiveKit degraded / unavailable
    }

    const afkCfg = await fetchAfkConfig(fastify, spaceId);
    if (!afkCfg.afkChannelId || afkCfg.afkChannelId === channelId) {
      continue;
    }

    const currentParticipants = await fastify.spaceVoiceService.getRawParticipants(spaceId, channelId);
    const timeoutMs = Math.max(1, afkCfg.afkTimeoutSeconds) * 1000;

    for (const p of currentParticipants) {
      if ((p.muted || p.serverMuted) && !p.speaking) {
        const lastActiveMs = new Date(p.lastActiveAt).getTime();
        if (!Number.isNaN(lastActiveMs) && nowMs - lastActiveMs >= timeoutMs) {
          const autoMoveEnabled = await isUserAfkAutoMoveEnabled(fastify, p.userId);
          if (autoMoveEnabled) {
            await fastify.spaceVoiceService.moveParticipantToAfk(
              spaceId,
              channelId,
              afkCfg.afkChannelId,
              p.userId
            );
            movedToAfk.push({ spaceId, channelId, userId: p.userId });
          }
        }
      }
    }
  }

  return { movedToAfk };
}

export function startSpaceVoiceMonitor(
  fastify: FastifyInstance,
  intervalMs: number = 10_000
): NodeJS.Timeout {
  const timer = setInterval(async () => {
    try {
      await pollSpaceVoiceRooms(fastify);
    } catch (err: unknown) {
      fastify.log.error(
        { err: err instanceof Error ? err.message : String(err) },
        'Error in space voice monitor poll'
      );
    }
  }, intervalMs);

  return timer;
}
