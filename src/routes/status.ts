import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Config } from '../config.ts';
import type { Context } from '../context.ts';
import { ProviderError, type ProviderName } from '../providers/types.ts';

const GUIDE = 'https://github.com/deepunyk/calwire/blob/main/docs/providers.md';
const NAMES: ProviderName[] = ['google', 'microsoft'];
const LABELS = { google: 'Google', microsoft: 'Microsoft' };

const credentials = z.enum(['not_set', 'incomplete', 'rejected', 'unconfirmed', 'accepted']);
type Credentials = z.infer<typeof credentials>;

const redirectUri = (config: Config, name: ProviderName) => `${config.PUBLIC_URL}/oauth/${name}/callback`;

function whatIsSet(config: Config, name: ProviderName): 'not_set' | 'incomplete' | 'set' {
  const values = name === 'google' ? [config.GOOGLE_CLIENT_ID, config.GOOGLE_CLIENT_SECRET] : [config.MICROSOFT_CLIENT_ID, config.MICROSOFT_CLIENT_SECRET];
  const count = values.filter(Boolean).length;
  return count === 0 ? 'not_set' : count === 1 ? 'incomplete' : 'set';
}

/** Presents a made-up refresh token. A provider that complains about the token, not the app, accepted the credentials. */
async function checkCredentials(ctx: Context, name: ProviderName, connected: boolean): Promise<Credentials> {
  const set = whatIsSet(ctx.config, name);
  if (set !== 'set') return set;
  try {
    await ctx.providers[name]!.refresh('calwire-credential-check');
    return 'unconfirmed';
  } catch (error) {
    if (!(error instanceof ProviderError)) throw error;
    if (error.kind === 'auth' || error.kind === 'invalid') return 'rejected';
    // Microsoft looks at the token before the secret, so only a connected account proves the secret works.
    if (error.kind === 'grant_revoked' && (name === 'google' || connected)) return 'accepted';
    return connected ? 'accepted' : 'unconfirmed';
  }
}

export const statusRoutes = (ctx: Context): FastifyPluginAsyncZod => async (app) => {
  const provider = z.object({
    credentials,
    redirect_uri: z.string().describe('Register exactly this with the provider'),
    connected_accounts: z.int(),
    disconnected_accounts: z.int(),
  });
  app.get(
    '/status',
    {
      schema: {
        tags: ['Setup'],
        summary: 'Check the setup',
        description: 'Tests the provider credentials and lists what is left to do. ready is true once calendars can be connected.',
        response: {
          200: z.object({
            ready: z.boolean(),
            public_url: z.string(),
            push: z.boolean().describe('Whether providers can notify this server. Without it, calendars are polled'),
            providers: z.object({ google: provider, microsoft: provider }),
            next_steps: z.array(z.string()),
          }),
        },
      },
    },
    async () => {
      const { rows } = await ctx.db.query<{ provider: ProviderName; status: string; count: number }>(
        'SELECT provider, status, count(*) AS count FROM accounts GROUP BY provider, status',
      );
      const count = (name: ProviderName, status: string) => rows.find((row) => row.provider === name && row.status === status)?.count ?? 0;
      const describe = async (name: ProviderName) => {
        const connected = count(name, 'active');
        return {
          credentials: await checkCredentials(ctx, name, connected > 0),
          redirect_uri: redirectUri(ctx.config, name),
          connected_accounts: connected,
          disconnected_accounts: count(name, 'needs_reconnect'),
        };
      };
      const [google, microsoft] = await Promise.all([describe('google'), describe('microsoft')]);
      const providers = { google, microsoft };

      const steps = NAMES.flatMap((name) => {
        const prefix = name.toUpperCase();
        const state = providers[name].credentials;
        if (state === 'incomplete') return `Set both ${prefix}_CLIENT_ID and ${prefix}_CLIENT_SECRET, then restart.`;
        if (state === 'rejected') return `${LABELS[name]} does not accept ${prefix}_CLIENT_ID and ${prefix}_CLIENT_SECRET. Copy both again and restart: ${GUIDE}#${name}`;
        return [];
      });
      const usable = NAMES.filter((name) => ['accepted', 'unconfirmed'].includes(providers[name].credentials));
      if (usable.length === 0 && steps.length === 0) steps.push(`Set up Google or Microsoft: ${GUIDE}`);
      if (!ctx.config.pushEnabled) steps.push('PUBLIC_URL is not https, so changes are only noticed by polling. Fine for testing, not for real use.');
      if (usable.length > 0 && google.connected_accounts + microsoft.connected_accounts === 0) {
        steps.push('Connect a first calendar: create a link with POST /v1/connect-links and open it in a browser.');
      }
      const broken = NAMES.some((name) => ['rejected', 'incomplete'].includes(providers[name].credentials));
      return { ready: usable.length > 0 && !broken, public_url: ctx.config.PUBLIC_URL, push: ctx.config.pushEnabled, providers, next_steps: steps };
    },
  );
};

const escape = (text: string) => text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);

/** What someone sees when they open the server's address in a browser. It contains nothing secret. */
export const homePage = (ctx: Context): FastifyPluginAsyncZod => async (app) => {
  app.get('/', { schema: { hide: true } }, async (_request, reply) => {
    const rows = NAMES.map((name) => {
      const done = whatIsSet(ctx.config, name) === 'set';
      return `<h2>${LABELS[name]}: ${done ? 'credentials added' : 'not set up'}</h2>
<p>${done ? 'Redirect address' : `<a href="${GUIDE}#${name}">Follow the steps</a> and use this redirect address`}:</p>
<code>${escape(redirectUri(ctx.config, name))}</code>`;
    });
    return reply.type('text/html; charset=utf-8').header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'").send(`<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="robots" content="noindex"><title>Calwire</title>
<style>:root{color-scheme:light dark}body{font:17px/1.6 system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1.25rem}h2{font-size:1.1rem;margin:2rem 0 0}p{margin:.25rem 0}code{overflow-wrap:anywhere}</style>
<h1>Calwire is running</h1>
<p>You need Google, Microsoft or both before anyone can connect a calendar.</p>
${rows.join('\n')}
<p style="margin-top:2rem"><a href="/docs">API docs</a></p></html>`);
  });
};
