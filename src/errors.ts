import type { ProviderErrorKind } from './providers/types.ts';

export class ApiError extends Error {
  status: number;
  code: string;
  details: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const notFound = (what: string) => new ApiError(404, 'not_found', `${what} not found`);

/** How a provider failure during an API call looks to the caller. */
export const PROVIDER_ERRORS: Record<ProviderErrorKind, { status: number; code: string }> = {
  auth: { status: 409, code: 'needs_reconnect' },
  grant_revoked: { status: 409, code: 'needs_reconnect' },
  rate_limited: { status: 429, code: 'provider_rate_limited' },
  not_found: { status: 404, code: 'not_found' },
  conflict: { status: 409, code: 'conflict' },
  invalid: { status: 422, code: 'provider_rejected' },
  cursor_expired: { status: 502, code: 'provider_unavailable' },
  temporary: { status: 502, code: 'provider_unavailable' },
};
