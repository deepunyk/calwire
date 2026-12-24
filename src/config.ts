import { z } from 'zod';

const days = (fallback: number) => z.coerce.number().int().min(1).max(730).default(fallback);
const optional = z.string().optional().transform((value) => value || undefined);

const schema = z.object({
  PORT: z.coerce.number().int().default(3000),
  HOST: z.string().default('0.0.0.0'),
  DATABASE_URL: z.string().min(1),
  PUBLIC_URL: z.url().transform((url) => url.replace(/\/+$/, '')),
  API_KEYS: z
    .string()
    .transform((keys) => keys.split(',').map((key) => key.trim()).filter(Boolean))
    .refine((keys) => keys.length > 0 && keys.every((key) => key.length >= 24), 'each API key must be at least 24 characters'),
  ENCRYPTION_KEY: z
    .string()
    .transform((key) => Buffer.from(key, 'base64'))
    .refine((key) => key.length === 32, 'must be 32 bytes, base64 encoded (openssl rand -base64 32)'),
  GOOGLE_CLIENT_ID: optional,
  GOOGLE_CLIENT_SECRET: optional,
  MICROSOFT_CLIENT_ID: optional,
  MICROSOFT_CLIENT_SECRET: optional,
  MICROSOFT_TENANT: z.string().default('common'),
  SYNC_PAST_DAYS: days(30),
  SYNC_FUTURE_DAYS: days(365),
  POLL_INTERVAL_SECONDS: z.coerce.number().int().min(30).default(900),
  SYNC_CONCURRENCY: z.coerce.number().int().min(1).max(100).default(5),
  // "auto" turns provider push on when PUBLIC_URL is https, which both providers require.
  PUSH: z.enum(['auto', 'on', 'off']).default('auto'),
  WORKER: z.enum(['on', 'off']).default('on'),
  LOG_LEVEL: z.string().default('info'),
  // Overridden by the tests and the demo to point at the fake providers.
  GOOGLE_AUTH_URL: z.string().default('https://accounts.google.com/o/oauth2/v2/auth'),
  GOOGLE_TOKEN_URL: z.string().default('https://oauth2.googleapis.com/token'),
  GOOGLE_REVOKE_URL: z.string().default('https://oauth2.googleapis.com/revoke'),
  GOOGLE_API_URL: z.string().default('https://www.googleapis.com/calendar/v3'),
  MICROSOFT_LOGIN_URL: z.string().default('https://login.microsoftonline.com'),
  MICROSOFT_API_URL: z.string().default('https://graph.microsoft.com/v1.0'),
});

export type Config = z.infer<typeof schema> & { pushEnabled: boolean };

export function loadConfig(env: Record<string, string | undefined>): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `  ${issue.path.join('.')}: ${issue.message}`);
    throw new Error(`Invalid configuration:\n${problems.join('\n')}`);
  }
  const config = parsed.data;
  const pushEnabled = config.PUSH === 'on' || (config.PUSH === 'auto' && config.PUBLIC_URL.startsWith('https://'));
  return { ...config, pushEnabled };
}
