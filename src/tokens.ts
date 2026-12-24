import { providerFor, type Context } from './context.ts';
import { decrypt, encrypt } from './crypto.ts';
import { transaction } from './db.ts';
import { ProviderError, type Provider, type ProviderName } from './providers/types.ts';
import { emit } from './webhooks.ts';

const REFRESH_MARGIN_MS = 2 * 60_000;

/** The ciphertext context for an account's tokens. The row's identity is known before it has an ID. */
export const tokenContext = (account: { user_id: string; provider: string; provider_account_id: string }) =>
  JSON.stringify([account.user_id, account.provider, account.provider_account_id]);

/** Runs a provider call with a valid access token, refreshing once if the provider rejects it. */
export async function withToken<T>(ctx: Context, accountId: string, run: (token: string, provider: Provider) => Promise<T>): Promise<T> {
  const first = await accessToken(ctx, accountId);
  try {
    return await run(first.token, first.provider);
  } catch (error) {
    if (!(error instanceof ProviderError) || error.kind !== 'auth') throw error;
    const second = await accessToken(ctx, accountId, first.token);
    return run(second.token, second.provider);
  }
}

async function accessToken(ctx: Context, accountId: string, rejected?: string): Promise<{ token: string; provider: Provider }> {
  // The row lock lets one caller refresh while the rest wait and reuse the result.
  // Microsoft rotates refresh tokens, so two refreshes at once could store the older one.
  const outcome = await transaction(ctx.db, async (tx) => {
    const { rows } = await tx.query<{
      user_id: string;
      provider: ProviderName;
      provider_account_id: string;
      status: string;
      access_token: string;
      refresh_token: string;
      access_expires_at: Date;
    }>('SELECT * FROM accounts WHERE id = $1 FOR UPDATE', [accountId]);
    const account = rows[0];
    if (!account) throw new ProviderError('not_found', 'The account no longer exists');
    if (account.status !== 'active') throw new ProviderError('grant_revoked', 'The account needs to be reconnected');

    const provider = providerFor(ctx, account.provider);
    const context = tokenContext(account);
    const current = decrypt(ctx.config.ENCRYPTION_KEY, account.access_token, context);
    if (current !== rejected && account.access_expires_at.getTime() > Date.now() + REFRESH_MARGIN_MS) return { token: current, provider };

    try {
      const fresh = await provider.refresh(decrypt(ctx.config.ENCRYPTION_KEY, account.refresh_token, context));
      await tx.query(
        `UPDATE accounts SET access_token = $2, refresh_token = coalesce($3, refresh_token), access_expires_at = $4 WHERE id = $1`,
        [
          accountId,
          encrypt(ctx.config.ENCRYPTION_KEY, fresh.accessToken, context),
          fresh.refreshToken && encrypt(ctx.config.ENCRYPTION_KEY, fresh.refreshToken, context),
          fresh.expiresAt,
        ],
      );
      return { token: fresh.accessToken, provider };
    } catch (error) {
      if (!(error instanceof ProviderError) || error.kind !== 'grant_revoked') throw error;
      // Returned, not thrown, so the status change commits.
      await tx.query(`UPDATE accounts SET status = 'needs_reconnect', last_error = $2 WHERE id = $1`, [accountId, error.message]);
      await emit(tx, [{ type: 'account.needs_reconnect', data: { account_id: accountId, user_id: account.user_id, provider: account.provider } }]);
      return { revoked: error };
    }
  });
  if ('revoked' in outcome) throw outcome.revoked;
  return outcome;
}
