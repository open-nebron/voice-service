import type { Redis } from 'ioredis';

export interface VoicePlatformConfig {
  voice: {
    maxUsersPerVc: number;
    maxUsersPerGroupCall: number;
    maxVcVideoStreams: number;
    maxCallDurationSeconds: number;
    voiceEnabled: boolean;
  };
}

const DEFAULTS: VoicePlatformConfig = {
  voice: {
    maxUsersPerVc: 50,
    maxUsersPerGroupCall: 10,
    maxVcVideoStreams: 12,
    maxCallDurationSeconds: 7200,
    voiceEnabled: true,
  },
};

let cache: { expiresAt: number; value: VoicePlatformConfig } | null = null;

export async function getVoicePlatformConfig(redis?: Redis | null): Promise<VoicePlatformConfig> {
  const now = Date.now();
  if (cache && now < cache.expiresAt) return cache.value;

  let value = DEFAULTS;
  if (redis) {
    try {
      const raw = await redis.get('platform:config');
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<VoicePlatformConfig>;
        value = {
          voice: { ...DEFAULTS.voice, ...(parsed.voice || {}) },
        };
      }
    } catch {
      // Fail open to defaults
    }
  }
  cache = { expiresAt: now + 10_000, value };
  return value;
}
