import { ProviderError, type Identity, type ProviderErrorKind, type Tokens } from './types.ts';

const TIMEOUT_MS = 30_000;
const MAX_INLINE_WAIT_MS = 5_000;

export type Failure = { status: number; code: string; message: string };
type Options = {
  method?: string;
  token?: string;
  json?: unknown;
  form?: Record<string, string>;
  headers?: Record<string, string>;
  /** Lets a provider name its own error codes. Return null to fall back to the HTTP status. */
  classify?: (failure: Failure) => ProviderErrorKind | null;
};

export async function request<T>(url: string, options: Options = {}): Promise<T> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = { accept: 'application/json', ...options.headers };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  let body: string | undefined;
  if (options.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.json);
  } else if (options.form) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(options.form).toString();
  }

  // Only reads are retried here. Everything else is retried by whoever scheduled it.
  const attempts = method === 'GET' ? 3 : 1;
  for (let attempt = 1; ; attempt++) {
    const result = await send<T>(url, { method, headers, body }, options.classify);
    if (!result.failed) return result.value;
    const { failed } = result;
    const transient = failed.kind === 'temporary' || failed.kind === 'rate_limited';
    const wait = failed.retryAfterMs ?? 300 * 2 ** attempt * (0.5 + Math.random());
    if (!transient || attempt >= attempts || wait > MAX_INLINE_WAIT_MS) throw failed;
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

type Result<T> = { failed?: undefined; value: T } | { failed: ProviderError };

async function send<T>(
  url: string,
  init: { method: string; headers: Record<string, string>; body: string | undefined },
  classify: Options['classify'],
): Promise<Result<T>> {
  let response: Response;
  let text: string;
  try {
    response = await fetch(url, {
      method: init.method,
      headers: init.headers,
      ...(init.body === undefined ? {} : { body: init.body }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    text = await response.text();
  } catch (error) {
    return { failed: new ProviderError('temporary', `Provider unreachable: ${(error as Error).message}`) };
  }
  if (response.ok) {
    try {
      return { value: (text ? JSON.parse(text) : undefined) as T };
    } catch {
      return { failed: new ProviderError('temporary', 'Provider returned invalid JSON') };
    }
  }
  const failure = parseFailure(response.status, text);
  const kind = classify?.(failure) ?? kindFromStatus(response.status);
  return { failed: new ProviderError(kind, `${failure.status} ${failure.code}: ${failure.message}`.slice(0, 500), retryAfter(response)) };
}

function parseFailure(status: number, text: string): Failure {
  try {
    const { error, error_description } = JSON.parse(text);
    if (typeof error === 'string') return { status, code: error, message: error_description ?? '' };
    return { status, code: String(error?.errors?.[0]?.reason ?? error?.code ?? 'unknown'), message: error?.message ?? '' };
  } catch {
    return { status, code: 'unknown', message: text.slice(0, 200) };
  }
}

function kindFromStatus(status: number): ProviderErrorKind {
  if (status === 401) return 'auth';
  if (status === 404 || status === 410) return 'not_found';
  if (status === 409 || status === 412) return 'conflict';
  if (status === 429) return 'rate_limited';
  if (status === 408 || status >= 500) return 'temporary';
  return 'invalid';
}

function retryAfter(response: Response): number | null {
  const header = response.headers.get('retry-after');
  if (!header) return null;
  const ms = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, ms) : null;
}

type TokenResponse = { access_token: string; refresh_token?: string; expires_in: number; id_token?: string; scope?: string };

export async function tokenRequest(url: string, form: Record<string, string>): Promise<{ tokens: Tokens; scope: string; claims: Record<string, string> }> {
  const response = await request<TokenResponse>(url, {
    method: 'POST',
    form,
    classify: ({ code }) => (code === 'invalid_grant' || code === 'interaction_required' ? 'grant_revoked' : null),
  });
  return {
    tokens: {
      accessToken: response.access_token,
      refreshToken: response.refresh_token ?? null,
      expiresAt: new Date(Date.now() + response.expires_in * 1000),
    },
    scope: response.scope ?? '',
    claims: response.id_token ? decodeIdToken(response.id_token) : {},
  };
}

/** The ID token comes straight from the provider's token endpoint over TLS, so its signature needn't be checked (OIDC Core 3.1.3.7). */
function decodeIdToken(token: string): Record<string, string> {
  return JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'));
}

export function identityFrom(id: string | undefined, email: string | undefined): Identity {
  if (!id) throw new ProviderError('invalid', 'The provider did not identify the account');
  return { id, email: email ?? null };
}
