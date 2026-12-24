import pg from 'pg';

pg.types.setTypeParser(pg.types.builtins.INT8, Number);
pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value);

export type Db = pg.Pool;
export type Tx = pg.PoolClient;

export function createPool(connectionString: string, max = 20): Db {
  const pool = new pg.Pool({ connectionString, max });
  pool.on('error', () => {}); // an idle connection dropped; the pool replaces it
  return pool;
}

export async function transaction<T>(db: Db, run: (tx: Tx) => Promise<T>): Promise<T> {
  const tx = await db.connect();
  let broken: Error | undefined;
  try {
    await tx.query('BEGIN');
    const result = await run(tx);
    await tx.query('COMMIT');
    return result;
  } catch (error) {
    await tx.query('ROLLBACK').catch((rollbackError: Error) => (broken = rollbackError));
    throw error;
  } finally {
    tx.release(broken);
  }
}

const MIGRATIONS = [
  `
  CREATE TABLE accounts (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id text NOT NULL,
    provider text NOT NULL CHECK (provider IN ('google', 'microsoft')),
    provider_account_id text NOT NULL,
    email text,
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'needs_reconnect')),
    access_token text NOT NULL,
    refresh_token text NOT NULL,
    access_expires_at timestamptz NOT NULL,
    calendars_refresh_at timestamptz NOT NULL DEFAULT now(),
    failures int NOT NULL DEFAULT 0,
    last_error text,
    blocked_until timestamptz NOT NULL DEFAULT '-infinity',
    lease_token uuid,
    lease_until timestamptz NOT NULL DEFAULT '-infinity',
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (user_id, provider, provider_account_id)
  );

  CREATE TABLE connect_sessions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    token_hash text NOT NULL UNIQUE,
    user_id text NOT NULL,
    provider text NOT NULL,
    redirect_url text NOT NULL,
    state_hash text UNIQUE,
    code_verifier text,
    expires_at timestamptz NOT NULL,
    used_at timestamptz
  );

  CREATE TABLE calendars (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id uuid NOT NULL REFERENCES accounts ON DELETE CASCADE,
    provider_calendar_id text NOT NULL,
    name text NOT NULL,
    timezone text NOT NULL,
    is_primary boolean NOT NULL,
    can_write boolean NOT NULL,
    synced boolean NOT NULL,
    cursor text,
    window_start timestamptz,
    window_end timestamptz,
    initial_synced_at timestamptz,
    last_synced_at timestamptz,
    next_sync_at timestamptz NOT NULL DEFAULT now(),
    failures int NOT NULL DEFAULT 0,
    last_error text,
    push_retry_at timestamptz NOT NULL DEFAULT '-infinity',
    UNIQUE (account_id, provider_calendar_id)
  );
  CREATE INDEX calendars_due ON calendars (next_sync_at) WHERE synced;

  CREATE TABLE subscriptions (
    id uuid PRIMARY KEY,
    calendar_id uuid NOT NULL REFERENCES calendars ON DELETE CASCADE,
    secret text NOT NULL,
    provider_subscription_id text,
    provider_resource_id text,
    expires_at timestamptz
  );
  CREATE INDEX subscriptions_calendar ON subscriptions (calendar_id);

  CREATE TABLE events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    calendar_id uuid NOT NULL REFERENCES calendars ON DELETE CASCADE,
    provider_event_id text NOT NULL,
    series_id text,
    kind text NOT NULL CHECK (kind IN ('single', 'occurrence', 'exception', 'master')),
    starts_at timestamptz NOT NULL,
    ends_at timestamptz NOT NULL,
    busy boolean NOT NULL,
    fields jsonb NOT NULL,
    hash text NOT NULL,
    provider_updated_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (calendar_id, provider_event_id)
  );
  CREATE INDEX events_range ON events (calendar_id, starts_at, ends_at);
  CREATE INDEX events_series ON events (calendar_id, series_id) WHERE series_id IS NOT NULL;

  CREATE TABLE webhook_endpoints (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    url text NOT NULL,
    event_types text[] NOT NULL,
    secret text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE webhook_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    sequence bigserial NOT NULL,
    type text NOT NULL,
    data jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX webhook_events_created ON webhook_events (created_at);

  CREATE TABLE webhook_deliveries (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    endpoint_id uuid NOT NULL REFERENCES webhook_endpoints ON DELETE CASCADE,
    event_id uuid NOT NULL REFERENCES webhook_events ON DELETE CASCADE,
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'failed')),
    attempts int NOT NULL DEFAULT 0,
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    last_error text,
    delivered_at timestamptz
  );
  CREATE INDEX webhook_deliveries_due ON webhook_deliveries (next_attempt_at) WHERE status = 'pending';
  CREATE INDEX webhook_deliveries_event ON webhook_deliveries (event_id);
  `,
];

export async function migrate(db: Db): Promise<void> {
  await transaction(db, async (tx) => {
    // Replicas starting together take turns.
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext('calwire-migrate'))`);
    await tx.query('CREATE TABLE IF NOT EXISTS schema_migrations (version int PRIMARY KEY)');
    const { rows } = await tx.query<{ version: number }>('SELECT coalesce(max(version), 0) AS version FROM schema_migrations');
    for (let version = rows[0]!.version + 1; version <= MIGRATIONS.length; version++) {
      await tx.query(MIGRATIONS[version - 1]!);
      await tx.query('INSERT INTO schema_migrations VALUES ($1)', [version]);
    }
  });
}
