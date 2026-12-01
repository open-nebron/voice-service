import crypto from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type Redis from 'ioredis';
import { TrackSource } from '@livekit/protocol';
import { PermissionBits } from '@nebron/permissions';
import {
  createLiveKitWebhookHeader,
  createRealTestApp,
  setupTestKeyspace,
  verifyLiveKitToken,
  type TestKeyspaceContext,
} from './test-helper.js';
import { pollSpaceVoiceRooms } from '../src/jobs/space-voice-monitor.js';

function parseStreamEntry(fields: string[]): { type: string; payload: any } {
  const obj: Record<string, string> = {};
  for (let i = 0; i < fields.length; i += 2) {
    obj[fields[i]] = fields[i + 1];
  }
  return {
    type: obj.type || obj.event_type,
    payload: obj.payload ? JSON.parse(obj.payload) : {},
  };
}

function startMockServer(
  handler: (reqUrl: string, headers: Record<string, string | string[] | undefined>) => {
    status: number;
    body: unknown;
  }
): Promise<{ server: Server; url: string }> {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const result = handler(req.url || '/', req.headers);
      res.statusCode = result.status;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(result.body));
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to get mock server port'));
        return;
      }
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

describe('Voice Service - SPACES-3 Voice Channel Polish', () => {
  let ctx: TestKeyspaceContext;
  let app: FastifyInstance;
  let redis: Redis;
  let mockSpacesServer: Server;
  let mockCoreServer: Server;
  const testEventsStream = `test.voice.sp3.${crypto.randomUUID().slice(0, 8)}`;

  const userPermMap = new Map<string, bigint>();
  let afkConfig: { afkChannelId: string | null; afkTimeoutSeconds: number } = {
    afkChannelId: 'ch-afk',
    afkTimeoutSeconds: 300,
  };
  const userVoicePrefs = new Map<string, { pushToTalk: boolean; pttKey: string; afkAutoMove: boolean }>();

  const mockLkParticipants = new Map<string, any[]>();
  const mockRoomService = {
    createRoom: vi.fn(async () => ({})),
    listRooms: vi.fn(async () => []),
    listParticipants: vi.fn(async (roomName: string) => mockLkParticipants.get(roomName) ?? []),
    updateParticipant: vi.fn(async () => ({})),
    mutePublishedTrack: vi.fn(async () => ({})),
    removeParticipant: vi.fn(async () => undefined),
    moveParticipant: vi.fn(async () => undefined),
  };

  beforeAll(async () => {
    ctx = await setupTestKeyspace();

    const spacesMock = await startMockServer((reqUrl) => {
      const permMatch = reqUrl.match(/^\/spaces\/([^/]+)\/channels\/([^/]+)\/permissions\/([^/]+)/);
      if (permMatch) {
        const uid = decodeURIComponent(permMatch[3]);
        const perms = userPermMap.get(uid);
        if (perms === undefined) {
          return { status: 403, body: { error: { code: 'forbidden', message: 'Not member' } } };
        }
        return { status: 200, body: { isMember: true, permissions: perms.toString() } };
      }

      if (/^\/internal\/spaces\/[^/]+\/afk/.test(reqUrl)) {
        return { status: 200, body: afkConfig };
      }

      const prefMatch = reqUrl.match(/^\/internal\/users\/([^/]+)\/voice-preferences/);
      if (prefMatch) {
        const uid = decodeURIComponent(prefMatch[1]);
        const prefs = userVoicePrefs.get(uid) ?? {
          pushToTalk: false,
          pttKey: '`',
          afkAutoMove: true,
        };
        return { status: 200, body: prefs };
      }

      return { status: 404, body: { error: 'not_found' } };
    });
    mockSpacesServer = spacesMock.server;

    const coreMock = await startMockServer((reqUrl) => {
      const match = reqUrl.match(/^\/users\/([^/]+)/);
      if (match) {
        const uid = decodeURIComponent(match[1]);
        return {
          status: 200,
          body: {
            id: uid,
            username: `user_${uid}`,
            name: `Name ${uid}`,
            avatarUrl: `https://cdn.example.com/${uid}.png`,
            verified: uid === 'u-verified',
          },
        };
      }
      return { status: 404, body: { error: 'not_found' } };
    });
    mockCoreServer = coreMock.server;

    const built = await createRealTestApp(
      ctx,
      {
        SPACES_URL: spacesMock.url,
        CORE_URL: coreMock.url,
        INTERNAL_TOKEN: 'test-internal-token',
        EVENTS_STREAM: testEventsStream,
      },
      { roomService: mockRoomService as any }
    );
    app = built.app;
    redis = built.redis;
  });

  afterAll(async () => {
    await redis?.del(testEventsStream).catch(() => undefined);
    await app?.close();
    await redis?.quit().catch(() => undefined);
    if (mockSpacesServer) await new Promise<void>((r) => mockSpacesServer.close(() => r()));
    if (mockCoreServer) await new Promise<void>((r) => mockCoreServer.close(() => r()));
    await ctx?.drop();
  });

  beforeEach(async () => {
    userPermMap.clear();
    userVoicePrefs.clear();
    mockLkParticipants.clear();
    vi.clearAllMocks();
    afkConfig = { afkChannelId: 'ch-afk', afkTimeoutSeconds: 300 };

    const keys = await redis.keys('space:voice:*');
    const profKeys = await redis.keys('profile:*');
    const permKeys = await redis.keys('space:perm:*');
    const allKeys = [...keys, ...profKeys, ...permKeys];
    if (allKeys.length > 0) {
      await redis.del(...allKeys);
    }
    await redis.del(testEventsStream).catch(() => undefined);
  });

  it('lists enriched voice participants and reflects live updates via LiveKit webhooks', async () => {
    const basicVoicePerms = PermissionBits.VIEW_CHANNEL | PermissionBits.CONNECT | PermissionBits.SPEAK | PermissionBits.VIDEO;
    userPermMap.set('u-verified', basicVoicePerms);
    userPermMap.set('u-2', basicVoicePerms);

    const joinRes = await app.inject({
      method: 'POST',
      url: '/internal/spaces/sp-1/channels/ch-1/join',
      headers: { 'x-internal-token': 'test-internal-token' },
      payload: { userId: 'u-verified' },
    });
    expect(joinRes.statusCode).toBe(200);
    const joinBody = joinRes.json();
    expect(joinBody.canPublishVideo).toBe(true);
    expect(joinBody.videoLimitReached).toBe(false);
    expect(joinBody.videoLimit).toBe(25);

    const decoded = await verifyLiveKitToken(joinBody.token);
    expect(decoded.video?.canPublishSources).toEqual(
      expect.arrayContaining(['microphone', 'camera', 'screen_share'])
    );

    const listRes1 = await app.inject({
      method: 'GET',
      url: '/internal/spaces/sp-1/channels/ch-1/voice-participants',
      headers: { 'x-internal-token': 'test-internal-token' },
    });
    expect(listRes1.statusCode).toBe(200);
    expect(listRes1.json()).toMatchObject({
      count: 1,
      participants: [
        {
          userId: 'u-verified',
          username: 'user_u-verified',
          name: 'Name u-verified',
          verified: true,
          muted: false,
          video: false,
        },
      ],
    });

    // LiveKit webhook: participant publishes unmuted camera track -> updates video=true + publishes Redis event
    const whBody = JSON.stringify({
      event: 'track_published',
      room: { name: 'space_sp-1_channel_ch-1' },
      participant: { identity: 'u-verified' },
      track: { source: TrackSource.CAMERA, muted: false },
    });
    const authHeader = await createLiveKitWebhookHeader(whBody);
    const whRes = await app.inject({
      method: 'POST',
      url: '/webhooks/livekit',
      headers: { authorization: authHeader, 'content-type': 'application/json' },
      payload: whBody,
    });
    expect(whRes.statusCode).toBe(200);

    const listRes2 = await app.inject({
      method: 'GET',
      url: '/internal/spaces/sp-1/channels/ch-1/voice-participants',
      headers: { 'x-internal-token': 'test-internal-token' },
    });
    expect(listRes2.json().participants[0].video).toBe(true);

    // Check Redis event published on isolated test stream
    const entries = await redis.xrange(testEventsStream, '-', '+');
    const types = entries.map(([, fields]) => parseStreamEntry(fields));
    expect(
      types.some(
        (e) =>
          e.type === 'voice.spaces.participant_state_changed' &&
          e.payload.action === 'updated' &&
          e.payload.video === true
      )
    ).toBe(true);

    // Webhook: participant_left removes participant
    const leaveBody = JSON.stringify({
      event: 'participant_left',
      room: { name: 'space_sp-1_channel_ch-1' },
      participant: { identity: 'u-verified' },
    });
    const leaveAuth = await createLiveKitWebhookHeader(leaveBody);
    const leaveWh = await app.inject({
      method: 'POST',
      url: '/webhooks/livekit',
      headers: { authorization: leaveAuth, 'content-type': 'application/json' },
      payload: leaveBody,
    });
    expect(leaveWh.statusCode).toBe(200);

    const listRes3 = await app.inject({
      method: 'GET',
      url: '/internal/spaces/sp-1/channels/ch-1/voice-participants',
      headers: { 'x-internal-token': 'test-internal-token' },
    });
    expect(listRes3.json().count).toBe(0);
  });

  it('enforces VIDEO permission and the 25-video-participant limit', async () => {
    const audioOnlyPerms = PermissionBits.VIEW_CHANNEL | PermissionBits.CONNECT | PermissionBits.SPEAK;
    const videoPerms = audioOnlyPerms | PermissionBits.VIDEO;
    userPermMap.set('u-no-vid', audioOnlyPerms);
    userPermMap.set('u-26th', videoPerms);

    // User without VIDEO permission gets microphone only
    const resAudioOnly = await app.inject({
      method: 'POST',
      url: '/internal/spaces/sp-2/channels/ch-vid/join',
      headers: { 'x-internal-token': 'test-internal-token' },
      payload: { userId: 'u-no-vid' },
    });
    expect(resAudioOnly.statusCode).toBe(200);
    expect(resAudioOnly.json().canPublishVideo).toBe(false);
    expect(resAudioOnly.json().videoLimitReached).toBe(false);
    const decodedNoVid = await verifyLiveKitToken(resAudioOnly.json().token);
    expect(decodedNoVid.video?.canPublishSources).toEqual(['microphone']);

    // Populate 25 participants with active video in Redis hash
    const hashKey = 'space:voice:participants:sp-2:ch-vid';
    for (let i = 1; i <= 25; i++) {
      await redis.hset(
        hashKey,
        `vid-user-${i}`,
        JSON.stringify({
          userId: `vid-user-${i}`,
          muted: false,
          deafened: false,
          serverMuted: false,
          serverDeafened: false,
          video: true,
          speaking: false,
          joinedAt: new Date(Date.now() - 10_000 + i).toISOString(),
          lastActiveAt: new Date().toISOString(),
        })
      );
    }

    const res26th = await app.inject({
      method: 'POST',
      url: '/internal/spaces/sp-2/channels/ch-vid/join',
      headers: { 'x-internal-token': 'test-internal-token' },
      payload: { userId: 'u-26th' },
    });
    expect(res26th.statusCode).toBe(200);
    expect(res26th.json()).toMatchObject({
      canPublish: true,
      canPublishVideo: false,
      videoLimitReached: true,
      videoLimit: 25,
    });
    const decoded26 = await verifyLiveKitToken(res26th.json().token);
    expect(decoded26.video?.canPublishSources).toEqual(['microphone']);
  });

  it('persists server mute/deafen per space, enforces on rejoin, and clears on leave', async () => {
    const perms = PermissionBits.VIEW_CHANNEL | PermissionBits.CONNECT | PermissionBits.SPEAK | PermissionBits.VIDEO;
    userPermMap.set('u-mod', perms);

    await app.inject({
      method: 'POST',
      url: '/internal/spaces/sp-3/channels/ch-1/join',
      headers: { 'x-internal-token': 'test-internal-token' },
      payload: { userId: 'u-mod' },
    });

    mockLkParticipants.set('space_sp-3_channel_ch-1', [
      {
        identity: 'u-mod',
        tracks: [{ sid: 'tr-mic-1', source: TrackSource.MICROPHONE, muted: false }],
      },
    ]);

    const modRes = await app.inject({
      method: 'POST',
      url: '/internal/spaces/sp-3/channels/ch-1/participants/u-mod/moderate',
      headers: { 'x-internal-token': 'test-internal-token' },
      payload: { serverMuted: true, serverDeafened: true },
    });
    expect(modRes.statusCode).toBe(200);
    expect(modRes.json()).toEqual({ ok: true, serverMuted: true, serverDeafened: true });
    expect(mockRoomService.mutePublishedTrack).toHaveBeenCalledWith(
      'space_sp-3_channel_ch-1',
      'u-mod',
      'tr-mic-1',
      true
    );
    expect(mockRoomService.updateParticipant).toHaveBeenCalledWith(
      'space_sp-3_channel_ch-1',
      'u-mod',
      undefined,
      { canPublish: false, canSubscribe: true }
    );

    // Clear mockLkParticipants to verify rejoin reflects mod state
    mockLkParticipants.clear();
    const rejoin = await app.inject({
      method: 'POST',
      url: '/internal/spaces/sp-3/channels/ch-2/join',
      headers: { 'x-internal-token': 'test-internal-token' },
      payload: { userId: 'u-mod' },
    });
    expect(rejoin.statusCode).toBe(200);
    expect(rejoin.json().serverMuted).toBe(true);
    expect(rejoin.json().serverDeafened).toBe(true);
    // Still has video perm even when server-muted; check muted flag in participant state
    const listCh2 = await app.inject({
      method: 'GET',
      url: '/internal/spaces/sp-3/channels/ch-2/voice-participants',
      headers: { 'x-internal-token': 'test-internal-token' },
    });
    expect(listCh2.json().participants[0].muted).toBe(true);
    expect(listCh2.json().participants[0].serverMuted).toBe(true);
    expect(listCh2.json().participants[0].serverDeafened).toBe(true);

    // Leave both channels -> clears mod state
    await app.inject({
      method: 'POST',
      url: '/internal/spaces/sp-3/channels/ch-1/leave',
      headers: { 'x-internal-token': 'test-internal-token' },
      payload: { userId: 'u-mod' },
    });
    await app.inject({
      method: 'POST',
      url: '/internal/spaces/sp-3/channels/ch-2/leave',
      headers: { 'x-internal-token': 'test-internal-token' },
      payload: { userId: 'u-mod' },
    });

    const freshJoin = await app.inject({
      method: 'POST',
      url: '/internal/spaces/sp-3/channels/ch-1/join',
      headers: { 'x-internal-token': 'test-internal-token' },
      payload: { userId: 'u-mod' },
    });
    expect(freshJoin.json().serverMuted).toBe(false);
    expect(freshJoin.json().serverDeafened).toBe(false);
  });

  it('mutes users joining AFK channel and moves idle non-speaking users via monitor while respecting opt-out & active speakers', async () => {
    const perms = PermissionBits.VIEW_CHANNEL | PermissionBits.CONNECT | PermissionBits.SPEAK | PermissionBits.VIDEO;
    userPermMap.set('u-afk', perms);

    // Direct join to AFK channel -> muted + no publish sources
    const afkJoin = await app.inject({
      method: 'POST',
      url: '/internal/spaces/sp-afk/channels/ch-afk/join',
      headers: { 'x-internal-token': 'test-internal-token' },
      payload: { userId: 'u-afk', isAfkChannel: true },
    });
    expect(afkJoin.statusCode).toBe(200);
    expect(afkJoin.json().canPublish).toBe(false);
    expect(afkJoin.json().canPublishVideo).toBe(false);

    // Setup monitor scenario in ch-main:
    // 1. u-idle: muted + not speaking + idle for 10 min -> SHOULD move
    // 2. u-speaker: speaking=true + idle timestamp -> SHOULD NOT move
    // 3. u-optout: muted + not speaking + idle for 10 min, afkAutoMove=false -> SHOULD NOT move
    const tenMinAgo = new Date(Date.now() - 600_000).toISOString();
    await redis.sadd('space:voice:active_rooms', 'sp-afk::ch-main');
    await redis.hset('space:voice:participants:sp-afk:ch-main', {
      'u-idle': JSON.stringify({
        userId: 'u-idle',
        muted: true,
        deafened: false,
        serverMuted: false,
        serverDeafened: false,
        video: false,
        speaking: false,
        joinedAt: tenMinAgo,
        lastActiveAt: tenMinAgo,
      }),
      'u-speaker': JSON.stringify({
        userId: 'u-speaker',
        muted: false,
        deafened: false,
        serverMuted: false,
        serverDeafened: false,
        video: false,
        speaking: true,
        joinedAt: tenMinAgo,
        lastActiveAt: tenMinAgo,
      }),
      'u-optout': JSON.stringify({
        userId: 'u-optout',
        muted: true,
        deafened: false,
        serverMuted: false,
        serverDeafened: false,
        video: false,
        speaking: false,
        joinedAt: tenMinAgo,
        lastActiveAt: tenMinAgo,
      }),
    });

    userVoicePrefs.set('u-optout', { pushToTalk: true, pttKey: 'KeyV', afkAutoMove: false });

    const { movedToAfk } = await pollSpaceVoiceRooms(app, Date.now());
    expect(movedToAfk).toEqual([{ spaceId: 'sp-afk', channelId: 'ch-main', userId: 'u-idle' }]);

    // u-idle should now be in ch-afk (muted=true) and absent from ch-main
    const mainList = await app.inject({
      method: 'GET',
      url: '/internal/spaces/sp-afk/channels/ch-main/voice-participants',
      headers: { 'x-internal-token': 'test-internal-token' },
    });
    const mainIds = mainList.json().participants.map((p: any) => p.userId);
    expect(mainIds).not.toContain('u-idle');
    expect(mainIds).toContain('u-speaker');
    expect(mainIds).toContain('u-optout');

    const afkList = await app.inject({
      method: 'GET',
      url: '/internal/spaces/sp-afk/channels/ch-afk/voice-participants',
      headers: { 'x-internal-token': 'test-internal-token' },
    });
    const afkIdle = afkList.json().participants.find((p: any) => p.userId === 'u-idle');
    expect(afkIdle).toBeTruthy();
    expect(afkIdle.muted).toBe(true);

    const events = await redis.xrange(testEventsStream, '-', '+');
    const parsedEvents = events.map(([, f]) => parseStreamEntry(f));
    expect(
      parsedEvents.some(
        (e) =>
          e.type === 'voice.spaces.participant_state_changed' &&
          e.payload.action === 'moved_afk' &&
          e.payload.userId === 'u-idle' &&
          e.payload.afkChannelId === 'ch-afk'
      )
    ).toBe(true);
  });
});
