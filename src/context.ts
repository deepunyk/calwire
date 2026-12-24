import type { FastifyBaseLogger } from 'fastify';
import type { Config } from './config.ts';
import type { Db } from './db.ts';
import { googleProvider } from './providers/google.ts';
import { microsoftProvider } from './providers/microsoft.ts';
import type { Provider, ProviderName } from './providers/types.ts';

export type Context = { config: Config; db: Db; log: FastifyBaseLogger; providers: Partial<Record<ProviderName, Provider>> };

export function createProviders(config: Config): Context['providers'] {
  return {
    ...(config.GOOGLE_CLIENT_ID && config.GOOGLE_CLIENT_SECRET && { google: googleProvider(config) }),
    ...(config.MICROSOFT_CLIENT_ID && config.MICROSOFT_CLIENT_SECRET && { microsoft: microsoftProvider(config) }),
  };
}

export function providerFor(ctx: Context, name: ProviderName): Provider {
  const provider = ctx.providers[name];
  if (!provider) throw new Error(`${name} is not configured`);
  return provider;
}
