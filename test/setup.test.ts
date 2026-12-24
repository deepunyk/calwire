import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { API_KEY, start, type Harness } from './harness.ts';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

describe('configuration', () => {
  const base = { DATABASE_URL: 'postgres://db', API_KEYS: API_KEY, ENCRYPTION_KEY: randomBytes(32).toString('base64') };

  it('works out its own address on common hosts, unless one is set', () => {
    expect(loadConfig({ ...base, RENDER_EXTERNAL_URL: 'https://calwire-x1.onrender.com' }).PUBLIC_URL).toBe('https://calwire-x1.onrender.com');
    expect(loadConfig({ ...base, PUBLIC_URL: '', RAILWAY_PUBLIC_DOMAIN: 'a.up.railway.app' })).toMatchObject({ PUBLIC_URL: 'https://a.up.railway.app', pushEnabled: true });
    expect(loadConfig({ ...base, PUBLIC_URL: 'https://own.example.com/', FLY_APP_NAME: 'x' }).PUBLIC_URL).toBe('https://own.example.com');
  });

  it('names every setting that is wrong', () => {
    expect(() => loadConfig({ ENCRYPTION_KEY: 'short' })).toThrow(/DATABASE_URL[^]*PUBLIC_URL[^]*API_KEYS[^]*ENCRYPTION_KEY/);
  });

  it('forgives whitespace around pasted credentials', () => {
    expect(loadConfig({ ...base, PUBLIC_URL: 'https://x.test', GOOGLE_CLIENT_ID: ' id\n' }).GOOGLE_CLIENT_ID).toBe('id');
  });
});

describe('status', () => {
  const status = async () => (await h!.api('GET', '/v1/status')).body;

  it('says what to do first on a new server', async () => {
    h = await start({ GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '', MICROSOFT_CLIENT_SECRET: '' });
    const body = await status();
    expect(body).toMatchObject({ ready: false, providers: { google: { credentials: 'not_set' }, microsoft: { credentials: 'incomplete' } } });
    expect(body.providers.google.redirect_uri).toBe(`${body.public_url}/oauth/google/callback`);
    expect(body.next_steps[0]).toContain('MICROSOFT_CLIENT_SECRET');
  });

  it('confirms credentials, and only trusts a Microsoft secret once an account connected', async () => {
    h = await start();
    expect(await status()).toMatchObject({ ready: true, providers: { google: { credentials: 'accepted' }, microsoft: { credentials: 'unconfirmed' } } });
    h.fake.addPerson('microsoft', 'bob@example.com');
    await h.connect('microsoft');
    expect(await status()).toMatchObject({ next_steps: [], providers: { microsoft: { credentials: 'accepted', connected_accounts: 1 } } });
  });

  it('spots credentials the provider rejects', async () => {
    h = await start();
    h.fake.intercept = (call) => (call.endsWith('/token') ? { status: 401, body: { error: 'invalid_client', error_description: 'The OAuth client was not found.' } } : undefined);
    const body = await status();
    expect(body).toMatchObject({ ready: false, providers: { google: { credentials: 'rejected' } } });
    expect(body.next_steps[0]).toContain('GOOGLE_CLIENT_ID');
  });

  it('shows a start page without needing a key or showing one', async () => {
    h = await start({ MICROSOFT_CLIENT_ID: '' });
    const page = await h.app.inject({ url: '/' });
    expect(page.headers['content-type']).toContain('text/html');
    expect(page.body).toContain('Google: credentials added');
    expect(page.body).toContain('Microsoft: not set up');
    expect(page.body).not.toContain(API_KEY);
  });
});
