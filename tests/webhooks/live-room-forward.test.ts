import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import fastify from 'fastify';
import {
  setupTestKeyspace,
  createRealTestApp,
  createLiveKitWebhookHeader,
  type TestKeyspaceContext,
} from '../test-helper.js';

describe('LiveKit Webhook -> Core Live Streaming Forward (V6-6)', () => {
  let context: TestKeyspaceContext;
  let mockCoreApp: FastifyInstance;
  let mockCoreUrl: string;
  let app: FastifyInstance;
  const receivedWebhookEvents: any[] = [];

  beforeAll(async () => {
    mockCoreApp = fastify();
    mockCoreApp.post('/internal/live/webhook-room-event', async (req, reply) => {
      receivedWebhookEvents.push({
        token: req.headers['x-internal-token'],
        body: req.body,
      });
      return reply.status(200).send({ handled: true });
    });
    await mockCoreApp.listen({ port: 0, host: '127.0.0.1' });
    const addr = mockCoreApp.server.address() as { port: number };
    mockCoreUrl = `http://127.0.0.1:${addr.port}`;

    context = await setupTestKeyspace();
    const res = await createRealTestApp(context, {
      CORE_URL: mockCoreUrl,
    });
    app = res.app;
  });

  afterAll(async () => {
    await app.close();
    await mockCoreApp.close();
    await context.drop();
  });

  beforeEach(() => {
    receivedWebhookEvents.length = 0;
  });

  it('forwards live_* room_finished and participant_left LiveKit webhooks to core-backend', async () => {
    const payload1 = JSON.stringify({
      id: 'EV_1',
      event: 'participant_left',
      room: { name: 'live_stream123', numParticipants: 2 },
      participant: { identity: 'host_u1' },
    });
    const auth1 = await createLiveKitWebhookHeader(payload1);

    const res1 = await app.inject({
      method: 'POST',
      url: '/webhooks/livekit',
      headers: {
        'content-type': 'application/webhook+json',
        authorization: auth1,
      },
      payload: payload1,
    });
    expect(res1.statusCode).toBe(200);
    expect(receivedWebhookEvents).toHaveLength(1);
    expect(receivedWebhookEvents[0].body).toEqual({
      event: 'participant_left',
      roomName: 'live_stream123',
      participantIdentity: 'host_u1',
      numParticipants: 2,
    });

    const payload2 = JSON.stringify({
      id: 'EV_2',
      event: 'room_finished',
      room: { name: 'live_stream123', numParticipants: 0 },
    });
    const auth2 = await createLiveKitWebhookHeader(payload2);

    const res2 = await app.inject({
      method: 'POST',
      url: '/webhooks/livekit',
      headers: {
        'content-type': 'application/webhook+json',
        authorization: auth2,
      },
      payload: payload2,
    });
    expect(res2.statusCode).toBe(200);
    expect(receivedWebhookEvents).toHaveLength(2);
    expect(receivedWebhookEvents[1].body.event).toBe('room_finished');
  });
});
