import type { Redis } from 'ioredis';
import type { FastifyBaseLogger } from 'fastify';
import type { RoomServiceClient } from 'livekit-server-sdk';
import { TrackSource } from '@livekit/protocol';
import { canConnectVoice, canSpeak, canVideo, canView, parsePermissions } from '@nebron/permissions';
import type { Config } from '../../config.js';
import type { EventsPublisher } from '../events/publisher.js';
import { AppError, ForbiddenError } from '../../lib/errors.js';
import type { LiveKitService } from '../../plugins/livekit.js';
import { getVoicePlatformConfig } from '../../lib/platform-config.js';

export const SPACE_VOICE_VIDEO_LIMIT = 25;

export interface SpaceVoiceParticipantState {
  userId: string;
  muted: boolean;
  deafened: boolean;
  serverMuted: boolean;
  serverDeafened: boolean;
  video: boolean;
  speaking: boolean;
  joinedAt: string;
  lastActiveAt: string;
  seenInLivekit?: boolean;
}

export interface EnrichedVoiceParticipant extends SpaceVoiceParticipantState {
  username: string;
  name: string | null;
  avatarUrl: string | null;
  verified: boolean;
}

export function getSpaceRoomName(spaceId: string, channelId: string): string {
  return `space_${spaceId}_channel_${channelId}`;
}

export function parseSpaceRoomName(
  roomName?: string | null
): { spaceId: string; channelId: string } | null {
  if (!roomName || !roomName.startsWith('space_')) return null;
  const sepIdx = roomName.lastIndexOf('_channel_');
  if (sepIdx <= 6) return null;
  const spaceId = roomName.slice(6, sepIdx);
  const channelId = roomName.slice(sepIdx + '_channel_'.length);
  if (!spaceId || !channelId) return null;
  return { spaceId, channelId };
}

function participantsKey(spaceId: string, channelId: string): string {
  return `space:voice:participants:${spaceId}:${channelId}`;
}

function modKey(spaceId: string, userId: string): string {
  return `space:voice:mod:${spaceId}:${userId}`;
}

const ACTIVE_ROOMS_KEY = 'space:voice:active_rooms';

export class SpaceVoiceService {
  constructor(
    private readonly redis: Redis,
    private readonly livekit: LiveKitService,
    private readonly eventsPublisher: EventsPublisher,
    private readonly config: Config,
    private readonly logger: FastifyBaseLogger
  ) {}

  private roomService(): RoomServiceClient {
    return this.livekit.roomService;
  }

  async resolveChannelPermissions(
    spaceId: string,
    chId: string,
    userId: string
  ): Promise<{ isMember: boolean; permissions: bigint }> {
    const cacheKey = `space:perm:${spaceId}:${chId}:${userId}`;
    try {
      const cached = await this.redis.get(cacheKey);
      if (cached) {
        const parsedCache = JSON.parse(cached) as { isMember?: boolean; permissions?: string };
        return {
          isMember: Boolean(parsedCache.isMember),
          permissions: parsePermissions(parsedCache.permissions ?? '0'),
        };
      }
    } catch {
      // Fallback to HTTP
    }

    const base = this.config.SPACES_URL.replace(/\/$/, '');
    const permUrl = `${base}/spaces/${encodeURIComponent(spaceId)}/channels/${encodeURIComponent(
      chId
    )}/permissions/${encodeURIComponent(userId)}`;

    let res: Response;
    try {
      res = await fetch(permUrl, {
        method: 'GET',
        headers: {
          'x-internal-token': this.config.INTERNAL_TOKEN,
          'Content-Type': 'application/json',
        },
        signal: AbortSignal.timeout(3000),
      });
    } catch {
      throw new AppError(503, 'service_unavailable', 'Spaces service unavailable');
    }

    if (res.status === 403 || res.status === 404) {
      throw new ForbiddenError('missing_permission', 'User does not have access to this voice channel');
    }
    if (!res.ok) {
      throw new AppError(503, 'service_unavailable', 'Spaces service unavailable');
    }

    const body = (await res.json()) as { isMember?: boolean; permissions?: string };
    const isMember = Boolean(body.isMember);
    const perms = isMember ? parsePermissions(body.permissions ?? '0') : 0n;

    try {
      await this.redis.set(
        cacheKey,
        JSON.stringify({ isMember, permissions: perms.toString() }),
        'EX',
        60
      );
    } catch {
      // Ignore cache error
    }

    return { isMember, permissions: perms };
  }

  async getModState(
    spaceId: string,
    userId: string
  ): Promise<{ serverMuted: boolean; serverDeafened: boolean }> {
    try {
      const raw = await this.redis.hgetall(modKey(spaceId, userId));
      return {
        serverMuted: raw?.serverMuted === '1',
        serverDeafened: raw?.serverDeafened === '1',
      };
    } catch {
      return { serverMuted: false, serverDeafened: false };
    }
  }

  async setModState(
    spaceId: string,
    userId: string,
    patch: { serverMuted?: boolean; serverDeafened?: boolean }
  ): Promise<{ serverMuted: boolean; serverDeafened: boolean }> {
    const current = await this.getModState(spaceId, userId);
    const next = {
      serverMuted: patch.serverMuted !== undefined ? patch.serverMuted : current.serverMuted,
      serverDeafened:
        patch.serverDeafened !== undefined ? patch.serverDeafened : current.serverDeafened,
    };
    if (!next.serverMuted && !next.serverDeafened) {
      await this.redis.del(modKey(spaceId, userId)).catch(() => undefined);
    } else {
      await this.redis
        .hset(modKey(spaceId, userId), {
          serverMuted: next.serverMuted ? '1' : '0',
          serverDeafened: next.serverDeafened ? '1' : '0',
        })
        .catch(() => undefined);
      await this.redis.expire(modKey(spaceId, userId), 86400).catch(() => undefined);
    }
    return next;
  }

  async loadProfileSummary(userId: string): Promise<{
    userId: string;
    username: string;
    name: string | null;
    avatarUrl: string | null;
    verified: boolean;
  }> {
    const fallback = {
      userId,
      username: userId.slice(0, 8),
      name: null,
      avatarUrl: null,
      verified: false,
    };
    const key = `profile:${userId}`;
    try {
      const cached = await this.redis.get(key);
      if (cached) {
        const parsed = JSON.parse(cached) as Partial<typeof fallback>;
        if (parsed.username) {
          return {
            userId,
            username: parsed.username,
            name: parsed.name ?? null,
            avatarUrl: parsed.avatarUrl ?? null,
            verified: Boolean(parsed.verified),
          };
        }
      }
    } catch {
      // Ignore
    }

    // Bot participants use identities like "bot:<botId>", which do not exist in
    // core-backend's /users/:id endpoint. Return cached profile (populated from
    // LiveKit metadata) or fallback without making a failing HTTP call.
    if (userId.startsWith('bot:')) {
      return fallback;
    }

    if (!this.config.CORE_URL || !this.config.INTERNAL_TOKEN) {
      return fallback;
    }

    try {
      const base = this.config.CORE_URL.replace(/\/$/, '');
      const res = await fetch(`${base}/users/${encodeURIComponent(userId)}`, {
        headers: { 'x-internal-token': this.config.INTERNAL_TOKEN },
        signal: AbortSignal.timeout(2000),
      });
      if (!res.ok) return fallback;
      const data = (await res.json()) as Partial<typeof fallback>;
      const profile = {
        userId,
        username: data.username || fallback.username,
        name: data.name ?? null,
        avatarUrl: data.avatarUrl ?? null,
        verified: Boolean(data.verified),
      };
      await this.redis.set(key, JSON.stringify(profile), 'EX', 300).catch(() => undefined);
      return profile;
    } catch {
      return fallback;
    }
  }

  async getRawParticipants(
    spaceId: string,
    channelId: string
  ): Promise<SpaceVoiceParticipantState[]> {
    const map = new Map<string, SpaceVoiceParticipantState>();
    try {
      const hash = await this.redis.hgetall(participantsKey(spaceId, channelId));
      for (const [uid, raw] of Object.entries(hash)) {
        try {
          const parsed = JSON.parse(raw) as SpaceVoiceParticipantState;
          map.set(uid, parsed);
        } catch {
          // Ignore malformed entry
        }
      }
    } catch {
      // Ignore Redis error
    }

    // Reconcile against LiveKit RoomService when participants are active in LiveKit
    const roomName = getSpaceRoomName(spaceId, channelId);
    try {
      const lkParticipants = await this.roomService().listParticipants(roomName);
      if (Array.isArray(lkParticipants)) {
        const lkIds = new Set<string>();
        const nowIso = new Date().toISOString();
        for (const p of lkParticipants) {
          const uid = p.identity;
          if (!uid) continue;
          lkIds.add(uid);
          const existing = map.get(uid);
          const tracks = Array.isArray(p.tracks) ? p.tracks : [];
          const micTrack = tracks.find(
            (t: any) => t.source === TrackSource.MICROPHONE || t.source === 'MICROPHONE' || t.type === 0
          );
          const camTrack = tracks.find(
            (t: any) =>
              !t.muted &&
              (t.source === TrackSource.CAMERA ||
                t.source === 'CAMERA' ||
                t.source === TrackSource.SCREEN_SHARE ||
                t.source === 'SCREEN_SHARE')
          );
          const mod = await this.getModState(spaceId, uid);
          const muted = mod.serverMuted || !micTrack || Boolean(micTrack.muted);
          const video = Boolean(camTrack);
          const joinedAt =
            existing?.joinedAt ||
            (p.joinedAt ? new Date(Number(p.joinedAt) * 1000).toISOString() : nowIso);
          const updated: SpaceVoiceParticipantState = {
            userId: uid,
            muted,
            deafened: mod.serverDeafened || Boolean(existing?.deafened),
            serverMuted: mod.serverMuted,
            serverDeafened: mod.serverDeafened,
            video,
            speaking: existing?.speaking ?? false,
            joinedAt,
            lastActiveAt: !muted && existing?.speaking ? nowIso : existing?.lastActiveAt || joinedAt,
            seenInLivekit: true,
          };
          map.set(uid, updated);
          await this.redis
            .hset(participantsKey(spaceId, channelId), uid, JSON.stringify(updated))
            .catch(() => undefined);
        }

        // Remove entries that previously connected via LiveKit and subsequently left,
        // including when the final participant disconnects and lkParticipants becomes [].
        for (const [uid, st] of map.entries()) {
          if (st.seenInLivekit && !lkIds.has(uid)) {
            map.delete(uid);
            await this.redis
              .hdel(participantsKey(spaceId, channelId), uid)
              .catch(() => undefined);
          }
        }
        if (map.size === 0) {
          await this.redis.srem(ACTIVE_ROOMS_KEY, `${spaceId}::${channelId}`).catch(() => undefined);
        }
      }
    } catch {
      // LiveKit degraded/unavailable in test or offline mode — serve Redis state
    }

    return Array.from(map.values()).sort((a, b) => a.joinedAt.localeCompare(b.joinedAt));
  }

  async listEnrichedParticipants(
    spaceId: string,
    channelId: string
  ): Promise<{ participants: EnrichedVoiceParticipant[]; count: number }> {
    const raw = await this.getRawParticipants(spaceId, channelId);

    // Resolve display names for bot participants ("bot:<botId>") from LiveKit
    // participant info, since bot-gateway embeds the real botName in the token.
    const botMetaByIdentity = new Map<string, { name: string; avatarUrl: string | null }>();
    if (raw.some((p) => p.userId.startsWith('bot:'))) {
      try {
        const lkParticipants = await this.roomService().listParticipants(
          getSpaceRoomName(spaceId, channelId)
        );
        for (const lp of lkParticipants) {
          if (!lp.identity || !lp.identity.startsWith('bot:')) continue;
          const displayName = (lp.name ?? '').trim();
          if (!displayName) continue;
          let avatarUrl: string | null = null;
          if (lp.metadata) {
            try {
              const meta = JSON.parse(lp.metadata) as { avatarUrl?: string | null };
              if (typeof meta.avatarUrl === 'string' && meta.avatarUrl.trim()) {
                avatarUrl = meta.avatarUrl.trim();
              }
            } catch {
              // Ignore malformed metadata
            }
          }
          botMetaByIdentity.set(lp.identity, { name: displayName, avatarUrl });
        }
      } catch {
        // Fallback to cached profile if LiveKit listParticipants fails
      }
    }

    const enriched = await Promise.all(
      raw.map(async (p) => {
        const lkBot = botMetaByIdentity.get(p.userId);
        if (lkBot) {
          const botProfile = {
            userId: p.userId,
            username: lkBot.name,
            name: lkBot.name,
            avatarUrl: lkBot.avatarUrl,
            verified: false,
          };
          await this.redis
            .set(`profile:${p.userId}`, JSON.stringify(botProfile), 'EX', 300)
            .catch(() => undefined);
          return {
            ...p,
            username: botProfile.username,
            name: botProfile.name,
            avatarUrl: botProfile.avatarUrl,
            verified: botProfile.verified,
          };
        }
        const profile = await this.loadProfileSummary(p.userId);
        return {
          ...p,
          username: profile.username,
          name: profile.name,
          avatarUrl: profile.avatarUrl,
          verified: profile.verified,
        };
      })
    );
    return {
      participants: enriched,
      count: enriched.length,
    };
  }

  async joinSpaceChannel(
    spaceId: string,
    chId: string,
    userId: string,
    options?: { isAfkChannel?: boolean }
  ) {
    const { isMember, permissions: perms } = await this.resolveChannelPermissions(spaceId, chId, userId);
    if (!isMember || !canView(perms) || !canConnectVoice(perms)) {
      throw new ForbiddenError('missing_permission', 'User lacks CONNECT permission for this voice channel');
    }

    const vcfg = await getVoicePlatformConfig(this.redis);
    if (!vcfg.voice.voiceEnabled) {
      throw new AppError(503, 'voice_disabled', 'Voice channels are temporarily disabled');
    }

    const mod = await this.getModState(spaceId, userId);
    const currentParticipants = await this.getRawParticipants(spaceId, chId);
    const alreadyInChannel = currentParticipants.some((p) => p.userId === userId);
    if (!alreadyInChannel && currentParticipants.length >= vcfg.voice.maxUsersPerVc) {
      throw new AppError(429, 'voice_channel_full', `Voice channel is full (max ${vcfg.voice.maxUsersPerVc} users)`);
    }
    const activeVideoCount = currentParticipants.filter(
      (p) => p.userId !== userId && p.video
    ).length;

    const isAfk = Boolean(options?.isAfkChannel);
    const canSpeakHere = canSpeak(perms) && !mod.serverMuted && !isAfk;
    const hasVideoPerm = canVideo(perms) && !isAfk;
    const videoLimitReached = hasVideoPerm && activeVideoCount >= vcfg.voice.maxVcVideoStreams;
    const canPublishVideo = hasVideoPerm && !videoLimitReached;

    const canPublishSources: TrackSource[] = [];
    if (canSpeakHere) {
      canPublishSources.push(TrackSource.MICROPHONE);
    }
    if (canPublishVideo) {
      canPublishSources.push(
        TrackSource.CAMERA,
        TrackSource.SCREEN_SHARE,
        TrackSource.SCREEN_SHARE_AUDIO
      );
    }
    const canPublish = canPublishSources.length > 0;

    const roomName = getSpaceRoomName(spaceId, chId);
    try {
      await this.roomService().createRoom({ name: roomName });
    } catch {
      // Non-blocking in degraded/test environments
    }

    const token = await this.livekit.makeAccessToken({
      identity: userId,
      room: roomName,
      grants: {
        roomJoin: true,
        room: roomName,
        canPublish,
        ...(canPublishSources.length > 0 ? { canPublishSources } : {}),
        canSubscribe: true,
      },
    });

    const nowIso = new Date().toISOString();
    const state: SpaceVoiceParticipantState = {
      userId,
      muted: !canSpeakHere,
      deafened: mod.serverDeafened,
      serverMuted: mod.serverMuted,
      serverDeafened: mod.serverDeafened,
      video: false,
      speaking: false,
      joinedAt: nowIso,
      lastActiveAt: nowIso,
    };

    await this.redis
      .hset(participantsKey(spaceId, chId), userId, JSON.stringify(state))
      .catch(() => undefined);
    await this.redis.sadd(ACTIVE_ROOMS_KEY, `${spaceId}::${chId}`).catch(() => undefined);

    await this.emitStateEvent({
      spaceId,
      channelId: chId,
      action: 'joined',
      userId,
      muted: state.muted,
      deafened: state.deafened,
      serverMuted: state.serverMuted,
      serverDeafened: state.serverDeafened,
      video: state.video,
      speaking: false,
    });

    return {
      token,
      roomName,
      room_name: roomName,
      livekitUrl: this.config.LIVEKIT_PUBLIC_URL,
      canPublish,
      canPublishVideo,
      videoLimitReached,
      videoLimit: vcfg.voice.maxVcVideoStreams,
      serverMuted: mod.serverMuted,
      serverDeafened: mod.serverDeafened,
    };
  }

  async leaveSpaceChannel(spaceId: string, chId: string, userId: string): Promise<void> {
    await this.redis.hdel(participantsKey(spaceId, chId), userId).catch(() => undefined);
    const remaining = await this.redis.hlen(participantsKey(spaceId, chId)).catch(() => 0);
    if (remaining === 0) {
      await this.redis.srem(ACTIVE_ROOMS_KEY, `${spaceId}::${chId}`).catch(() => undefined);
    }
    await this.clearModStateIfNotInSpace(spaceId, userId);

    await this.emitStateEvent({
      spaceId,
      channelId: chId,
      action: 'left',
      userId,
    });
  }

  async updateParticipantState(
    spaceId: string,
    chId: string,
    userId: string,
    patch: Partial<
      Pick<
        SpaceVoiceParticipantState,
        'muted' | 'deafened' | 'video' | 'speaking' | 'serverMuted' | 'serverDeafened' | 'seenInLivekit'
      >
    >
  ): Promise<SpaceVoiceParticipantState> {
    const raw = await this.redis.hget(participantsKey(spaceId, chId), userId);
    const nowIso = new Date().toISOString();
    const mod = await this.getModState(spaceId, userId);
    const current: SpaceVoiceParticipantState = raw
      ? (JSON.parse(raw) as SpaceVoiceParticipantState)
      : {
          userId,
          muted: false,
          deafened: false,
          serverMuted: mod.serverMuted,
          serverDeafened: mod.serverDeafened,
          video: false,
          speaking: false,
          joinedAt: nowIso,
          lastActiveAt: nowIso,
        };

    const nextServerMuted = patch.serverMuted ?? current.serverMuted;
    const nextServerDeafened = patch.serverDeafened ?? current.serverDeafened;
    const nextMuted = nextServerMuted ? true : (patch.muted ?? current.muted);
    const nextDeafened = nextServerDeafened ? true : (patch.deafened ?? current.deafened);
    const nextSpeaking = nextMuted ? false : (patch.speaking ?? current.speaking);

    const updated: SpaceVoiceParticipantState = {
      ...current,
      ...patch,
      serverMuted: nextServerMuted,
      serverDeafened: nextServerDeafened,
      muted: nextMuted,
      deafened: nextDeafened,
      speaking: nextSpeaking,
      lastActiveAt: !nextMuted && nextSpeaking ? nowIso : current.lastActiveAt,
    };

    await this.redis
      .hset(participantsKey(spaceId, chId), userId, JSON.stringify(updated))
      .catch(() => undefined);
    await this.redis.sadd(ACTIVE_ROOMS_KEY, `${spaceId}::${chId}`).catch(() => undefined);

    await this.emitStateEvent({
      spaceId,
      channelId: chId,
      action: 'updated',
      userId,
      muted: updated.muted,
      deafened: updated.deafened,
      serverMuted: updated.serverMuted,
      serverDeafened: updated.serverDeafened,
      video: updated.video,
      speaking: updated.speaking,
    });

    return updated;
  }

  async moderateParticipant(
    spaceId: string,
    chId: string,
    userId: string,
    patch: { serverMuted?: boolean; serverDeafened?: boolean }
  ): Promise<{ serverMuted: boolean; serverDeafened: boolean }> {
    const nextMod = await this.setModState(spaceId, userId, patch);
    await this.updateParticipantState(spaceId, chId, userId, {
      serverMuted: nextMod.serverMuted,
      serverDeafened: nextMod.serverDeafened,
      ...(nextMod.serverMuted ? { muted: true, speaking: false } : {}),
      ...(nextMod.serverDeafened ? { deafened: true } : {}),
    });

    const roomName = getSpaceRoomName(spaceId, chId);
    try {
      const { permissions } = await this.resolveChannelPermissions(spaceId, chId, userId);
      const canSpeakHere = !nextMod.serverMuted && canSpeak(permissions);
      const canPublishSources: TrackSource[] = [];
      if (canSpeakHere) canPublishSources.push(TrackSource.MICROPHONE);
      if (canVideo(permissions)) {
        canPublishSources.push(
          TrackSource.CAMERA,
          TrackSource.SCREEN_SHARE,
          TrackSource.SCREEN_SHARE_AUDIO
        );
      }
      const canPublish = canPublishSources.length > 0;
      await this.roomService().updateParticipant(roomName, userId, undefined, {
        canPublish,
        canSubscribe: true,
        canPublishData: true,
        canPublishSources,
      });
      if (nextMod.serverMuted) {
        const lkList = await this.roomService().listParticipants(roomName);
        const target = lkList.find((p) => p.identity === userId);
        const micTrack = target?.tracks?.find(
          (t: any) => t.source === TrackSource.MICROPHONE || t.type === 0
        );
        if (micTrack?.sid) {
          await this.roomService().mutePublishedTrack(roomName, userId, micTrack.sid, true);
        }
      }
    } catch {
      // Non-fatal in offline/test LiveKit
    }

    return nextMod;
  }

  async moveParticipantToAfk(
    spaceId: string,
    fromChannelId: string,
    afkChannelId: string,
    userId: string
  ): Promise<void> {
    const prevRaw = await this.redis.hget(participantsKey(spaceId, fromChannelId), userId);
    const mod = await this.getModState(spaceId, userId);
    const nowIso = new Date().toISOString();
    const prev = prevRaw ? (JSON.parse(prevRaw) as SpaceVoiceParticipantState) : null;

    // Insert into AFK room BEFORE removing from LiveKit so participant_left webhook
    // doesn't observe 0 presence across rooms and clear moderation state.
    const afkState: SpaceVoiceParticipantState = {
      userId,
      muted: true,
      deafened: mod.serverDeafened || Boolean(prev?.deafened),
      serverMuted: mod.serverMuted,
      serverDeafened: mod.serverDeafened,
      video: false,
      speaking: false,
      joinedAt: prev?.joinedAt || nowIso,
      lastActiveAt: nowIso,
    };
    await this.redis
      .hset(participantsKey(spaceId, afkChannelId), userId, JSON.stringify(afkState))
      .catch(() => undefined);
    await this.redis.sadd(ACTIVE_ROOMS_KEY, `${spaceId}::${afkChannelId}`).catch(() => undefined);

    const fromRoom = getSpaceRoomName(spaceId, fromChannelId);
    const afkRoom = getSpaceRoomName(spaceId, afkChannelId);
    try {
      if (typeof (this.roomService() as any).moveParticipant === 'function') {
        await (this.roomService() as any).moveParticipant(fromRoom, userId, afkRoom);
      } else {
        await this.roomService().removeParticipant(fromRoom, userId);
      }
    } catch {
      // Non-fatal in test/degraded LiveKit
    }

    await this.redis.hdel(participantsKey(spaceId, fromChannelId), userId).catch(() => undefined);
    const remaining = await this.redis.hlen(participantsKey(spaceId, fromChannelId)).catch(() => 0);
    if (remaining === 0) {
      await this.redis.srem(ACTIVE_ROOMS_KEY, `${spaceId}::${fromChannelId}`).catch(() => undefined);
    }

    await this.emitStateEvent({
      spaceId,
      channelId: fromChannelId,
      action: 'moved_afk',
      userId,
      muted: true,
      deafened: afkState.deafened,
      serverMuted: afkState.serverMuted,
      serverDeafened: afkState.serverDeafened,
      video: false,
      speaking: false,
      afkChannelId,
    });
  }

  private async clearModStateIfNotInSpace(spaceId: string, userId: string): Promise<void> {
    try {
      const rooms = await this.redis.smembers(ACTIVE_ROOMS_KEY);
      for (const roomEntry of rooms) {
        if (!roomEntry.startsWith(`${spaceId}::`)) continue;
        const chId = roomEntry.slice(spaceId.length + 2);
        const exists = await this.redis.hexists(participantsKey(spaceId, chId), userId);
        if (exists) return;
      }
      await this.redis.del(modKey(spaceId, userId));
    } catch {
      // Ignore
    }
  }

  private async emitStateEvent(payload: {
    spaceId: string;
    channelId: string;
    action: 'joined' | 'left' | 'updated' | 'moved_afk';
    userId: string;
    muted?: boolean;
    deafened?: boolean;
    serverMuted?: boolean;
    serverDeafened?: boolean;
    video?: boolean;
    speaking?: boolean;
    afkChannelId?: string;
  }): Promise<void> {
    try {
      await this.eventsPublisher.publish({
        type: 'voice.spaces.participant_state_changed',
        payload: {
          ...payload,
          at: new Date().toISOString(),
        },
      });
    } catch (err: unknown) {
      this.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'Failed to publish voice.spaces.participant_state_changed'
      );
    }
  }

  async getActiveRooms(): Promise<Array<{ spaceId: string; channelId: string }>> {
    try {
      const members = await this.redis.smembers(ACTIVE_ROOMS_KEY);
      return members
        .map((m) => {
          const idx = m.indexOf('::');
          if (idx <= 0) return null;
          return { spaceId: m.slice(0, idx), channelId: m.slice(idx + 2) };
        })
        .filter((x): x is { spaceId: string; channelId: string } => Boolean(x));
    } catch {
      return [];
    }
  }

  async listAllActiveParticipants(): Promise<
    Array<{
      userId: string;
      spaceId: string;
      channelId: string;
      muted: boolean;
      deafened: boolean;
      joinedAt?: string;
    }>
  > {
    const rooms = await this.getActiveRooms();
    if (rooms.length === 0) return [];
    const results: Array<{
      userId: string;
      spaceId: string;
      channelId: string;
      muted: boolean;
      deafened: boolean;
      joinedAt?: string;
    }> = [];
    for (const room of rooms) {
      try {
        const entries = await this.redis.hgetall(participantsKey(room.spaceId, room.channelId));
        const ids = Object.keys(entries);
        if (ids.length === 0) {
          await this.redis.srem(ACTIVE_ROOMS_KEY, `${room.spaceId}::${room.channelId}`).catch(() => undefined);
          continue;
        }
        for (const [uid, raw] of Object.entries(entries)) {
          let parsed: Record<string, unknown> = {};
          try {
            parsed = JSON.parse(raw) as Record<string, unknown>;
          } catch {
            // Ignore malformed entry
          }
          results.push({
            userId: uid,
            spaceId: room.spaceId,
            channelId: room.channelId,
            muted: Boolean(parsed.muted || parsed.serverMuted),
            deafened: Boolean(parsed.deafened || parsed.serverDeafened),
            joinedAt: typeof parsed.joinedAt === 'string' ? parsed.joinedAt : undefined,
          });
        }
      } catch {
        // Ignore single-room read failure
      }
    }
    return results;
  }
}
