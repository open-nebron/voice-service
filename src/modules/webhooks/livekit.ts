import type { Redis } from 'ioredis';
import type { FastifyBaseLogger } from 'fastify';
import { WebhookReceiver, type WebhookEvent, type RoomServiceClient } from 'livekit-server-sdk';
import { TrackSource } from '@livekit/protocol';
import type { Config } from '../../config.js';
import type { CallsRepository } from '../../db/repositories/calls.js';
import type { EventsPublisher } from '../events/publisher.js';
import { parseSpaceRoomName, type SpaceVoiceService } from '../spaces/space-voice.service.js';
import {
  handleRoomStarted,
  handleRoomFinished,
  handleParticipantJoined,
  handleParticipantLeft,
} from './handlers.js';

export class LiveKitWebhookService {
  private readonly receiver: WebhookReceiver;
  private readonly callsRepo: CallsRepository;
  private readonly redis: Redis;
  private readonly eventsPublisher: EventsPublisher;
  private readonly roomService: RoomServiceClient;
  private readonly logger: FastifyBaseLogger;
  private readonly spaceVoiceService?: SpaceVoiceService;
  private readonly coreUrl?: string;
  private readonly internalToken?: string;

  constructor(
    config: Config,
    callsRepo: CallsRepository,
    redis: Redis,
    eventsPublisher: EventsPublisher,
    roomService: RoomServiceClient,
    logger: FastifyBaseLogger,
    receiver?: WebhookReceiver,
    spaceVoiceService?: SpaceVoiceService
  ) {
    this.receiver =
      receiver || new WebhookReceiver(config.LIVEKIT_API_KEY, config.LIVEKIT_API_SECRET);
    this.callsRepo = callsRepo;
    this.redis = redis;
    this.eventsPublisher = eventsPublisher;
    this.roomService = roomService;
    this.logger = logger;
    this.spaceVoiceService = spaceVoiceService;
    this.coreUrl = config.CORE_URL;
    this.internalToken = config.INTERNAL_TOKEN;
  }

  async verifyAndParse(rawBody: string, authHeader?: string): Promise<WebhookEvent> {
    return await this.receiver.receive(rawBody, authHeader);
  }

  async processEvent(event: WebhookEvent): Promise<void> {
    const rawRoomName = event.room?.name || (event as any).ingressInfo?.roomName;
    if (rawRoomName && rawRoomName.startsWith('live_')) {
      if (this.coreUrl && this.internalToken) {
        try {
          await fetch(`${this.coreUrl.replace(/\/+$/, '')}/internal/live/webhook-room-event`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-internal-token': this.internalToken,
            },
            body: JSON.stringify({
              event: event.event,
              roomName: rawRoomName,
              participantIdentity: event.participant?.identity,
              numParticipants: event.room?.numParticipants,
            }),
            signal: AbortSignal.timeout(3000),
          });
        } catch (err: any) {
          this.logger.warn(
            { err: err?.message, roomName: rawRoomName, event: event.event },
            'Failed forwarding live stream LiveKit webhook to core-backend'
          );
        }
      }
      return;
    }

    const spaceRoom = parseSpaceRoomName(event.room?.name);
    if (spaceRoom && this.spaceVoiceService) {
      const uid = event.participant?.identity;
      if (uid) {
        const track = (event as any).track;
        const isCam =
          track?.source === TrackSource.CAMERA ||
          track?.source === 'CAMERA' ||
          track?.source === TrackSource.SCREEN_SHARE ||
          track?.source === 'SCREEN_SHARE';
        const isMic = track?.source === TrackSource.MICROPHONE || track?.source === 'MICROPHONE';

        const evtName = event.event as string;
        switch (evtName) {
          case 'participant_joined':
            await this.spaceVoiceService.updateParticipantState(
              spaceRoom.spaceId,
              spaceRoom.channelId,
              uid,
              { seenInLivekit: true }
            );
            return;
          case 'participant_left':
            await this.spaceVoiceService.leaveSpaceChannel(
              spaceRoom.spaceId,
              spaceRoom.channelId,
              uid
            );
            return;
          case 'track_published':
            await this.spaceVoiceService.updateParticipantState(
              spaceRoom.spaceId,
              spaceRoom.channelId,
              uid,
              {
                ...(isMic ? { muted: Boolean(track?.muted) } : {}),
                ...(isCam ? { video: !track?.muted } : {}),
              }
            );
            return;
          case 'track_unpublished':
            await this.spaceVoiceService.updateParticipantState(
              spaceRoom.spaceId,
              spaceRoom.channelId,
              uid,
              {
                ...(isMic ? { muted: true } : {}),
                ...(isCam ? { video: false } : {}),
              }
            );
            return;
          case 'track_muted':
          case 'track_unmuted': {
            const mutedFlag = evtName === 'track_muted';
            await this.spaceVoiceService.updateParticipantState(
              spaceRoom.spaceId,
              spaceRoom.channelId,
              uid,
              {
                ...(isMic ? { muted: mutedFlag } : {}),
                ...(isCam ? { video: !mutedFlag } : {}),
              }
            );
            return;
          }
          default:
            return;
        }
      }
      return;
    }

    switch (event.event) {
      case 'room_started':
        await handleRoomStarted(event, this.logger);
        break;
      case 'room_finished':
        await handleRoomFinished(
          event,
          this.callsRepo,
          this.redis,
          this.eventsPublisher,
          this.logger
        );
        break;
      case 'participant_joined':
        await handleParticipantJoined(event, this.logger);
        break;
      case 'participant_left':
        await handleParticipantLeft(
          event,
          this.callsRepo,
          this.redis,
          this.eventsPublisher,
          this.roomService,
          this.logger
        );
        break;
      default:
        this.logger.debug({ event: event.event }, 'Ignored unhandled LiveKit webhook event');
        break;
    }
  }
}
