import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { providerFor, type Context } from '../context.ts';
import { decrypt, encrypt, pkceChallenge, randomToken, safeEqual, sha256 } from '../crypto.ts';
import { transaction } from '../db.ts';
import { ApiError } from '../errors.ts';
import { ProviderError, type ProviderName } from '../providers/types.ts';
import { providerName } from '../schemas.ts';
import { tokenContext } from '../tokens.ts';
import { emit } from '../webhooks.ts';

const LINK_MINUTES = 30;
const STATE_COOKIE = 'calwire_state';

export const connectApi = (ctx: Context): FastifyPluginAsyncZod => async (app) => {
  app.post(
    '/connect-links',
    {
      schema: {
        tags: ['Accounts'],
        summary: 'Create a link that connects a calendar',
        description: 'Send your user to the returned URL. They come back to redirect_url with status=connected&account_id=… or status=error&error=….',
        body: z.object({
          user_id: z.string().min(1).max(255).describe("Your own ID for this user"),
          provider: providerName,
          redirect_url: z.url({ protocol: /^https?$/ }),
        }),
        response: { 201: z.object({ url: z.string(), expires_at: z.string() }) },
      },
    },
    async (request, reply) => {
      const { user_id, provider, redirect_url } = request.body;
      if (!ctx.providers[provider]) throw new ApiError(422, 'provider_not_configured', `${provider} credentials are not set on this server`);
      const token = randomToken();
      const { rows } = await ctx.db.query<{ expires_at: Date }>(
        `INSERT INTO connect_sessions (token_hash, user_id, provider, redirect_url, expires_at)
         VALUES ($1, $2, $3, $4, now() + make_interval(mins => $5)) RETURNING expires_at`,
        [sha256(token), user_id, provider, redirect_url, LINK_MINUTES],
      );
      return reply.code(201).send({ url: `${ctx.config.PUBLIC_URL}/connect/${token}`, expires_at: rows[0]!.expires_at.toISOString() });
    },
  );
};

export const connectPages = (ctx: Context): FastifyPluginAsyncZod => async (app) => {
  const redirectUri = (provider: string) => `${ctx.config.PUBLIC_URL}/oauth/${provider}/callback`;
  const cookie = { path: '/oauth', httpOnly: true, sameSite: 'lax' as const, secure: ctx.config.PUBLIC_URL.startsWith('https://') };

  // Opening the link doesn't use it up, so link previews and the back button are harmless.
  app.get('/connect/:token', { schema: { hide: true, params: z.object({ token: z.string() }) } }, async (request, reply) => {
    const state = randomToken();
    const verifier = randomToken();
    const { rows } = await ctx.db.query<{ provider: ProviderName }>(
      `UPDATE connect_sessions SET state_hash = $2, code_verifier = $3
       WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING provider`,
      [sha256(request.params.token), sha256(state), encrypt(ctx.config.ENCRYPTION_KEY, verifier, 'pkce')],
    );
    if (!rows[0]) throw new ApiError(410, 'link_expired', 'This link has expired or was already used. Please start again.');
    const provider = providerFor(ctx, rows[0].provider);
    return reply
      .header('referrer-policy', 'no-referrer')
      .setCookie(STATE_COOKIE, state, { ...cookie, maxAge: LINK_MINUTES * 60 })
      .redirect(provider.authUrl({ state, codeChallenge: pkceChallenge(verifier), redirectUri: redirectUri(provider.name) }));
  });

  app.get(
    '/oauth/:provider/callback',
    {
      schema: {
        hide: true,
        params: z.object({ provider: providerName }),
        querystring: z.object({ state: z.string(), code: z.string().optional(), error: z.string().optional() }),
      },
    },
    async (request, reply) => {
      const { state, code, error } = request.query;
      // The cookie proves this browser started the flow, so nobody can finish someone else's.
      const started = request.cookies[STATE_COOKIE];
      if (!started || !safeEqual(started, state)) throw new ApiError(400, 'invalid_state', 'This sign-in was started in another browser. Please start again.');
      const { rows } = await ctx.db.query<{ user_id: string; redirect_url: string; code_verifier: string }>(
        `UPDATE connect_sessions SET used_at = now()
         WHERE state_hash = $1 AND provider = $2 AND used_at IS NULL AND expires_at > now() RETURNING *`,
        [sha256(state), request.params.provider],
      );
      const session = rows[0];
      if (!session) throw new ApiError(410, 'link_expired', 'This link has expired or was already used. Please start again.');
      const finish = (params: Record<string, string>) => {
        const url = new URL(session.redirect_url);
        for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
        return reply.clearCookie(STATE_COOKIE, cookie).redirect(url.toString());
      };
      if (error || !code) return finish({ status: 'error', error: error === 'access_denied' ? 'access_denied' : 'provider_error' });
      try {
        const verifier = decrypt(ctx.config.ENCRYPTION_KEY, session.code_verifier, 'pkce');
        const accountId = await connectAccount(ctx, request.params.provider, session.user_id, code, verifier, redirectUri(request.params.provider));
        return finish({ status: 'connected', account_id: accountId });
      } catch (failure) {
        if (!(failure instanceof ProviderError)) throw failure;
        ctx.log.warn({ provider: request.params.provider, error: failure.message }, 'connecting an account failed');
        return finish({ status: 'error', error: failure.kind === 'auth' ? 'missing_permissions' : 'provider_error' });
      }
    },
  );
};

async function connectAccount(ctx: Context, name: ProviderName, userId: string, code: string, codeVerifier: string, redirectUri: string): Promise<string> {
  const { tokens, identity } = await providerFor(ctx, name).exchangeCode({ code, codeVerifier, redirectUri });
  if (!tokens.refreshToken) throw new ProviderError('auth', 'The provider returned no refresh token');
  const context = tokenContext({ user_id: userId, provider: name, provider_account_id: identity.id });
  const seal = (value: string) => encrypt(ctx.config.ENCRYPTION_KEY, value, context);
  return transaction(ctx.db, async (tx) => {
    // Connecting the same calendar again repairs the account and keeps its ID, calendars and events.
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO accounts (user_id, provider, provider_account_id, email, access_token, refresh_token, access_expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (user_id, provider, provider_account_id) DO UPDATE SET
         email = excluded.email, access_token = excluded.access_token, refresh_token = excluded.refresh_token, access_expires_at = excluded.access_expires_at,
         status = 'active', failures = 0, last_error = NULL, blocked_until = '-infinity', calendars_refresh_at = now()
       RETURNING id`,
      [userId, name, identity.id, identity.email, seal(tokens.accessToken), seal(tokens.refreshToken!), tokens.expiresAt],
    );
    const id = rows[0]!.id;
    await tx.query(`UPDATE calendars SET next_sync_at = now(), failures = 0, push_retry_at = '-infinity' WHERE account_id = $1`, [id]);
    await emit(tx, [{ type: 'account.connected', data: { account_id: id, user_id: userId, provider: name } }]);
    return id;
  });
}
