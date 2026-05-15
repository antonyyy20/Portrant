-- ═══════════════════════════════════════════════════════════════════════════
-- PORTRANT AI — Esquema de negocio (PostgreSQL)
-- Mastra crea sus propias tablas (p. ej. vía PostgresStore); este script solo
-- define las tablas del dominio freight forwarder.
-- Recomendado: PostgreSQL 14+ (usa gen_random_uuid() nativo).
-- ═══════════════════════════════════════════════════════════════════════════

-- ─── Extensiones ───────────────────────────────────────────────────────────

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
-- gen_random_uuid() existe en el núcleo desde PG 13; uuid-ossp queda por si
-- prefieres uuid_generate_v4() en algún sitio.

-- ─── CLIENTS ───────────────────────────────────────────────────────────────
-- Freight forwarder que contrata Portrant.

CREATE TABLE IF NOT EXISTS clients (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_name  TEXT NOT NULL,
  plan          TEXT NOT NULL DEFAULT 'starter'
                CHECK (plan IN ('starter', 'growth', 'enterprise')),
  -- JSON: imap_user, smtp_user, whatsapp_number, margin_percent,
  --       preferred_carriers, common_routes, etc.
  config        JSONB NOT NULL DEFAULT '{}'::jsonb,
  active        BOOLEAN NOT NULL DEFAULT true,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_clients_active
  ON clients (active)
  WHERE active = true;

-- ─── USERS ─────────────────────────────────────────────────────────────────
-- Ejecutivos del FF (dashboard).

CREATE TABLE IF NOT EXISTS users (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id     UUID NOT NULL REFERENCES clients (id) ON DELETE CASCADE,
  email         TEXT NOT NULL,
  name          TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'agent'
                CHECK (role IN ('owner', 'admin', 'agent')),
  password_hash TEXT,
  active        BOOLEAN NOT NULL DEFAULT true,
  last_login    TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (email)
);

CREATE INDEX IF NOT EXISTS idx_users_client
  ON users (client_id)
  WHERE active = true;

-- ─── RATES ─────────────────────────────────────────────────────────────────
-- Tarifas NAC negociadas por el FF con navieras / líneas.

CREATE TABLE IF NOT EXISTS rates (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id       UUID NOT NULL REFERENCES clients (id) ON DELETE CASCADE,
  origin          TEXT NOT NULL,
  destination     TEXT NOT NULL,
  cargo_type      TEXT NOT NULL
                  CHECK (cargo_type IN ('FCL_20', 'FCL_40', 'FCL_40HC', 'LCL', 'AIR')),
  carrier         TEXT,
  base_rate_usd   NUMERIC,
  rate_per_cbm    NUMERIC,
  handling_origin NUMERIC NOT NULL DEFAULT 0,
  handling_dest   NUMERIC NOT NULL DEFAULT 0,
  bl_fee          NUMERIC NOT NULL DEFAULT 0,
  baf_usd         NUMERIC NOT NULL DEFAULT 0,
  caf_percent     NUMERIC NOT NULL DEFAULT 0,
  pss_usd         NUMERIC NOT NULL DEFAULT 0,
  war_usd         NUMERIC NOT NULL DEFAULT 0,
  isps_usd        NUMERIC NOT NULL DEFAULT 0,
  transit_days    INTEGER,
  valid_from      DATE NOT NULL DEFAULT CURRENT_DATE,
  valid_to        DATE NOT NULL DEFAULT (CURRENT_DATE + INTERVAL '30 days'),
  active          BOOLEAN NOT NULL DEFAULT true,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT rates_valid_range CHECK (valid_to >= valid_from)
);

-- Sin filtro CURRENT_DATE: en índices parciales CURRENT_DATE no es IMMUTABLE.
CREATE INDEX IF NOT EXISTS idx_rates_lookup
  ON rates (client_id, origin, destination, cargo_type)
  WHERE active = true;

CREATE INDEX IF NOT EXISTS idx_rates_valid_to
  ON rates (client_id, valid_to)
  WHERE active = true;

-- ─── QUOTES ────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS quotes (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id       UUID NOT NULL REFERENCES clients (id) ON DELETE CASCADE,
  thread_id       TEXT NOT NULL,
  origin          TEXT NOT NULL,
  destination     TEXT NOT NULL,
  cargo_type      TEXT NOT NULL,
  carrier         TEXT,
  incoterm        TEXT NOT NULL DEFAULT 'FOB',
  weight_kg       NUMERIC,
  volume_cbm      NUMERIC,
  breakdown       JSONB NOT NULL DEFAULT '{}'::jsonb,
  total_usd       NUMERIC NOT NULL,
  margin_percent  NUMERIC NOT NULL DEFAULT 15,
  transit_days    INTEGER,
  validity_days   INTEGER NOT NULL DEFAULT 15,
  valid_until     DATE NOT NULL,
  source          TEXT NOT NULL DEFAULT 'nac'
                  CHECK (source IN ('nac', 'spot', 'indicative')),
  status          TEXT NOT NULL DEFAULT 'sent'
                  CHECK (status IN ('sent', 'accepted', 'rejected', 'expired', 'pending_approval')),
  exclusions      TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  pdf_url         TEXT,
  approved_by     UUID REFERENCES users (id),
  approved_at     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_quotes_client
  ON quotes (client_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_quotes_thread
  ON quotes (thread_id);

CREATE INDEX IF NOT EXISTS idx_quotes_status
  ON quotes (client_id, status)
  WHERE status = 'sent';

-- ─── SHIPMENTS ─────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS shipments (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id            UUID NOT NULL REFERENCES clients (id) ON DELETE CASCADE,
  quote_id             UUID REFERENCES quotes (id),
  reference            TEXT,
  booking_number       TEXT,
  bl_number            TEXT,
  container_number     TEXT,
  carrier              TEXT,
  vessel               TEXT,
  origin_port          TEXT,
  destination_port     TEXT,
  etd                  TIMESTAMPTZ,
  eta                  TIMESTAMPTZ,
  status               TEXT NOT NULL DEFAULT 'booked'
                       CHECK (status IN (
                         'booked', 'in_transit', 'arrived',
                         'in_customs', 'released', 'delivered'
                       )),
  tracking_data        JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_tracking_update TIMESTAMPTZ,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_shipments_client
  ON shipments (client_id, status);

CREATE INDEX IF NOT EXISTS idx_shipments_container
  ON shipments (container_number)
  WHERE container_number IS NOT NULL;

-- ─── PROCESSED_MESSAGES ────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS processed_messages (
  message_id    TEXT NOT NULL,
  client_id     UUID NOT NULL REFERENCES clients (id) ON DELETE CASCADE,
  processed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id, client_id)
);

-- Mantenimiento sugerido (cron mensual):
-- DELETE FROM processed_messages WHERE processed_at < now() - INTERVAL '30 days';

-- ─── Trigger updated_at (clients) ──────────────────────────────────────────

CREATE OR REPLACE FUNCTION update_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS clients_updated_at ON clients;
CREATE TRIGGER clients_updated_at
  BEFORE UPDATE ON clients
  FOR EACH ROW
  EXECUTE FUNCTION update_updated_at();

-- Si estás en PostgreSQL anterior a la versión 14, cambia la línea anterior a:
-- EXECUTE PROCEDURE update_updated_at();
