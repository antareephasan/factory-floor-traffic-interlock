-- Factory Floor Traffic & Bay Interlock System — Stage 1 schema
-- Idempotent: safe to execute on every boot/seed. Never drops data.

-- ---------------------------------------------------------------------------
-- junctions: one row per junction, holding the live desired vs. actual state.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS junctions (
  id                         TEXT PRIMARY KEY,
  name                       TEXT NOT NULL,
  active_mode                TEXT NOT NULL DEFAULT 'AUTOMATIC'
                               CHECK (active_mode IN ('AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED')),
  current_phase              TEXT NOT NULL DEFAULT 'ALL_RED'
                               CHECK (current_phase IN ('NS_GREEN', 'NS_YELLOW', 'ALL_RED', 'EW_GREEN', 'EW_YELLOW')),
  target_phase               TEXT
                               CHECK (target_phase IS NULL OR target_phase IN ('NS_GREEN', 'NS_YELLOW', 'ALL_RED', 'EW_GREEN', 'EW_YELLOW')),
  desired_signals            JSONB NOT NULL DEFAULT '{"NS": "RED", "EW": "RED"}'::JSONB,
  actual_signals             JSONB NOT NULL DEFAULT '{"NS": "RED", "EW": "RED"}'::JSONB,
  controller_status          TEXT NOT NULL DEFAULT 'ONLINE'
                               CHECK (controller_status IN ('ONLINE', 'OFFLINE', 'DEGRADED')),
  -- Last telemetry sequence_no applied for this junction (out-of-order guard).
  last_sequence_no           BIGINT NOT NULL DEFAULT 0 CHECK (last_sequence_no >= 0),
  manual_override_direction  TEXT
                               CHECK (manual_override_direction IS NULL OR manual_override_direction IN ('NS', 'EW')),
  manual_override_expires_at TIMESTAMPTZ,
  transition_started_at      TIMESTAMPTZ,
  transition_ends_at         TIMESTAMPTZ,
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- Junction ids and names are unique and non-blank.
  CONSTRAINT junctions_id_not_blank CHECK (BTRIM(id) <> ''),
  CONSTRAINT junctions_name_not_blank CHECK (BTRIM(name) <> '')
);

-- Operator console lists junctions by name; name is unique so seeds stay stable.
CREATE UNIQUE INDEX IF NOT EXISTS junctions_name_key
  ON junctions (name);

-- ---------------------------------------------------------------------------
-- junction_queues: bounded per-direction, per-vehicle-type demand counters.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS junction_queues (
  junction_id      TEXT NOT NULL REFERENCES junctions (id) ON DELETE CASCADE,
  direction        TEXT NOT NULL CHECK (direction IN ('NS', 'EW')),
  vehicle_type     TEXT NOT NULL
                     CHECK (vehicle_type IN ('EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE')),
  -- Clamped at the application layer; the constraint is the final guard.
  count            INTEGER NOT NULL DEFAULT 0 CHECK (count >= 0),
  oldest_arrival_at TIMESTAMPTZ,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (junction_id, direction, vehicle_type)
);

-- Supports "all queues for one junction/direction" reads for the console.
CREATE INDEX IF NOT EXISTS junction_queues_junction_direction_idx
  ON junction_queues (junction_id, direction);

-- ---------------------------------------------------------------------------
-- processed_events: immutable telemetry dedupe + out-of-order sequence record.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS processed_events (
  event_id      TEXT PRIMARY KEY,
  junction_id   TEXT NOT NULL REFERENCES junctions (id) ON DELETE CASCADE,
  sequence_no   BIGINT NOT NULL CHECK (sequence_no >= 0),
  event_type    TEXT NOT NULL,
  vehicle_id    TEXT,
  vehicle_type  TEXT
                  CHECK (vehicle_type IS NULL OR vehicle_type IN ('EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE')),
  direction     TEXT CHECK (direction IS NULL OR direction IN ('NS', 'EW')),
  payload_json  JSONB NOT NULL DEFAULT '{}'::JSONB,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Sequence-based recovery and replay per junction.
CREATE INDEX IF NOT EXISTS processed_events_junction_sequence_idx
  ON processed_events (junction_id, sequence_no DESC);

CREATE INDEX IF NOT EXISTS processed_events_created_at_idx
  ON processed_events (created_at DESC);

-- ---------------------------------------------------------------------------
-- audit_logs: append-only operator/telemetry history for GET .../history.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS audit_logs (
  id            BIGSERIAL PRIMARY KEY,
  junction_id   TEXT NOT NULL REFERENCES junctions (id) ON DELETE CASCADE,
  event_type    TEXT NOT NULL,
  mode          TEXT CHECK (mode IS NULL OR mode IN ('AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED')),
  direction     TEXT CHECK (direction IS NULL OR direction IN ('NS', 'EW')),
  details_json  JSONB NOT NULL DEFAULT '{}'::JSONB,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS audit_logs_junction_created_at_idx
  ON audit_logs (junction_id, created_at DESC);

CREATE INDEX IF NOT EXISTS audit_logs_event_type_idx
  ON audit_logs (event_type);

CREATE INDEX IF NOT EXISTS audit_logs_direction_idx
  ON audit_logs (direction);

CREATE INDEX IF NOT EXISTS audit_logs_mode_idx
  ON audit_logs (mode);

-- ---------------------------------------------------------------------------
-- updated_at maintenance (junction + queue rows) via a shared trigger.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS junctions_set_updated_at ON junctions;
CREATE TRIGGER junctions_set_updated_at
  BEFORE UPDATE ON junctions
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

DROP TRIGGER IF EXISTS junction_queues_set_updated_at ON junction_queues;
CREATE TRIGGER junction_queues_set_updated_at
  BEFORE UPDATE ON junction_queues
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- Stage 3 migrations
--
-- The domain models clearance as a single shared YELLOW phase whose outgoing
-- direction is carried by target_phase, so the Stage 1 per-direction yellow
-- values (NS_YELLOW / EW_YELLOW) are replaced by YELLOW. Constraints are
-- dropped first so this block can run on every boot and on fresh databases.
-- ---------------------------------------------------------------------------
ALTER TABLE junctions
  ADD COLUMN IF NOT EXISTS pending_ack_deadline_at TIMESTAMPTZ;

-- Per-junction timing overrides (clearanceScale, ackTimeoutMs, ...).
ALTER TABLE junctions
  ADD COLUMN IF NOT EXISTS timing_config JSONB NOT NULL DEFAULT '{}'::JSONB;

ALTER TABLE junctions DROP CONSTRAINT IF EXISTS junctions_current_phase_check;
ALTER TABLE junctions DROP CONSTRAINT IF EXISTS junctions_current_phase_valid;
ALTER TABLE junctions
  ADD CONSTRAINT junctions_current_phase_valid
  CHECK (current_phase IN ('NS_GREEN', 'EW_GREEN', 'YELLOW', 'ALL_RED'));

ALTER TABLE junctions DROP CONSTRAINT IF EXISTS junctions_target_phase_check;
ALTER TABLE junctions DROP CONSTRAINT IF EXISTS junctions_target_phase_valid;
ALTER TABLE junctions
  ADD CONSTRAINT junctions_target_phase_valid
  CHECK (
    target_phase IS NULL
    OR target_phase IN ('NS_GREEN', 'EW_GREEN', 'YELLOW', 'ALL_RED')
  );

-- Crash recovery scans for junctions parked in a clearance step.
CREATE INDEX IF NOT EXISTS junctions_in_transition_idx
  ON junctions (current_phase)
  WHERE current_phase IN ('YELLOW', 'ALL_RED');
