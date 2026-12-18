-- Phase 2B PostgreSQL 17 Schema: Sandbox Quarantine, Metering Virtual Keys,
-- MCP Stop Rate Limits, Cloud Device Verification Dispatch / One-Time Nonces,
-- and PersistedQueue Dead-Letter Ledger extensions
-- (ADR 0011 §1, §6 / ADR 0012 §3, §5 / S-08, S-12, S-15, N-3)
-- Every table is strictly tenant-scoped with ENABLE + FORCE ROW LEVEL SECURITY.

ALTER TABLE persisted_queue_ledger
  ADD COLUMN IF NOT EXISTS reference_id TEXT,
  ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  ADD COLUMN IF NOT EXISTS escalated_to_inbox BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE persisted_queue_ledger
  DROP CONSTRAINT IF EXISTS persisted_queue_ledger_status_check;

ALTER TABLE persisted_queue_ledger
  ADD CONSTRAINT persisted_queue_ledger_status_check
  CHECK (status IN ('offered', 'enqueued', 'completed', 'dead_lettered'));

CREATE TABLE IF NOT EXISTS sandbox_quarantine_records (
  sandbox_id TEXT NOT NULL CHECK (length(trim(sandbox_id)) > 0),
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  provider TEXT NOT NULL CHECK (length(trim(provider)) > 0),
  change_request_key TEXT NOT NULL CHECK (split_part(change_request_key, ':', 1) = organization_id),
  attempt_id TEXT NOT NULL CHECK (length(trim(attempt_id)) > 0),
  last_observed_state TEXT NOT NULL CHECK (
    last_observed_state IN (
      'creating', 'starting', 'started', 'stopping', 'stopped',
      'destroying', 'destroyed', 'error', 'build_failed', 'not_found'
    )
  ),
  reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  quarantined_at_ms BIGINT NOT NULL CHECK (quarantined_at_ms >= 0),
  PRIMARY KEY (organization_id, sandbox_id),
  FOREIGN KEY (organization_id, change_request_key)
    REFERENCES change_requests(organization_id, change_request_key) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS metering_virtual_keys (
  virtual_key_id TEXT NOT NULL CHECK (length(trim(virtual_key_id)) > 0),
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  change_request_key TEXT NOT NULL CHECK (split_part(change_request_key, ':', 1) = organization_id),
  attempt_id TEXT NOT NULL CHECK (length(trim(attempt_id)) > 0),
  secret_hash TEXT NOT NULL CHECK (secret_hash ~ '^[a-f0-9]{64}$'),
  issued_at_ms BIGINT NOT NULL CHECK (issued_at_ms >= 0),
  expires_at_ms BIGINT NOT NULL CHECK (expires_at_ms > issued_at_ms),
  revoked_at_ms BIGINT CHECK (revoked_at_ms IS NULL OR revoked_at_ms >= issued_at_ms),
  PRIMARY KEY (organization_id, virtual_key_id),
  FOREIGN KEY (organization_id, change_request_key)
    REFERENCES change_requests(organization_id, change_request_key) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS metering_virtual_keys_attempt_idx
  ON metering_virtual_keys (organization_id, attempt_id);

CREATE TABLE IF NOT EXISTS mcp_stop_rate_limits (
  request_id TEXT NOT NULL CHECK (length(trim(request_id)) > 0),
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  change_request_key TEXT NOT NULL CHECK (split_part(change_request_key, ':', 1) = organization_id),
  requested_at_ms BIGINT NOT NULL CHECK (requested_at_ms >= 0),
  PRIMARY KEY (organization_id, change_request_key, request_id),
  FOREIGN KEY (organization_id, change_request_key)
    REFERENCES change_requests(organization_id, change_request_key) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS mcp_stop_rate_limits_window_idx
  ON mcp_stop_rate_limits (organization_id, change_request_key, requested_at_ms DESC);

CREATE TABLE IF NOT EXISTS device_verification_dispatches (
  dispatch_id TEXT NOT NULL CHECK (length(trim(dispatch_id)) > 0),
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  change_request_key TEXT NOT NULL CHECK (split_part(change_request_key, ':', 1) = organization_id),
  attempt_id TEXT NOT NULL CHECK (length(trim(attempt_id)) > 0),
  target_repo_visibility TEXT NOT NULL CHECK (target_repo_visibility IN ('private', 'public')),
  runner_repo_is_dedicated_private BOOLEAN NOT NULL,
  workflow_id TEXT NOT NULL CHECK (length(trim(workflow_id)) > 0),
  dispatched_default_branch_sha TEXT NOT NULL CHECK (dispatched_default_branch_sha ~ '^[a-f0-9]{40}$'),
  attempt_nonce TEXT NOT NULL CHECK (length(trim(attempt_nonce)) >= 32),
  apk_sha256 TEXT NOT NULL CHECK (apk_sha256 ~ '^[a-f0-9]{64}$'),
  driver_sha256 TEXT NOT NULL CHECK (driver_sha256 ~ '^[a-f0-9]{64}$'),
  workflow_run_id BIGINT CHECK (workflow_run_id IS NULL OR workflow_run_id > 0),
  dispatched_at_ms BIGINT NOT NULL CHECK (dispatched_at_ms >= 0),
  callback_finalized_at_ms BIGINT CHECK (callback_finalized_at_ms IS NULL OR callback_finalized_at_ms >= dispatched_at_ms),
  CHECK (target_repo_visibility <> 'public' OR runner_repo_is_dedicated_private = TRUE),
  UNIQUE (organization_id, attempt_nonce),
  PRIMARY KEY (organization_id, dispatch_id),
  FOREIGN KEY (organization_id, change_request_key)
    REFERENCES change_requests(organization_id, change_request_key) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS device_redemption_nonces (
  nonce_id TEXT NOT NULL CHECK (length(trim(nonce_id)) > 0),
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  dispatch_id TEXT NOT NULL CHECK (length(trim(dispatch_id)) > 0),
  attempt_id TEXT NOT NULL CHECK (length(trim(attempt_id)) > 0),
  purpose TEXT NOT NULL CHECK (purpose IN ('download_apk', 'download_driver', 'upload_diagnostics')),
  expected_sha256 TEXT CHECK (expected_sha256 IS NULL OR expected_sha256 ~ '^[a-f0-9]{64}$'),
  max_bytes BIGINT NOT NULL CHECK (max_bytes > 0),
  issued_at_ms BIGINT NOT NULL CHECK (issued_at_ms >= 0),
  expires_at_ms BIGINT NOT NULL CHECK (expires_at_ms > issued_at_ms),
  consumed_at_ms BIGINT CHECK (consumed_at_ms IS NULL OR consumed_at_ms >= issued_at_ms),
  CHECK (purpose = 'upload_diagnostics' OR expected_sha256 IS NOT NULL),
  PRIMARY KEY (organization_id, nonce_id),
  FOREIGN KEY (organization_id, dispatch_id)
    REFERENCES device_verification_dispatches(organization_id, dispatch_id) ON DELETE RESTRICT
);

-- ============================================================================
-- Multi-tenant Row Level Security (ENABLE + FORCE RLS on every Phase 2B table)
-- ============================================================================

ALTER TABLE sandbox_quarantine_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE sandbox_quarantine_records FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_sandbox_quarantine_records ON sandbox_quarantine_records;
CREATE POLICY tenant_isolation_sandbox_quarantine_records ON sandbox_quarantine_records USING (organization_id = NULLIF(current_setting('app.current_org_id', true), '')) WITH CHECK (organization_id = NULLIF(current_setting('app.current_org_id', true), ''));

ALTER TABLE metering_virtual_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE metering_virtual_keys FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_metering_virtual_keys ON metering_virtual_keys;
CREATE POLICY tenant_isolation_metering_virtual_keys ON metering_virtual_keys USING (organization_id = NULLIF(current_setting('app.current_org_id', true), '')) WITH CHECK (organization_id = NULLIF(current_setting('app.current_org_id', true), ''));

ALTER TABLE mcp_stop_rate_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE mcp_stop_rate_limits FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_mcp_stop_rate_limits ON mcp_stop_rate_limits;
CREATE POLICY tenant_isolation_mcp_stop_rate_limits ON mcp_stop_rate_limits USING (organization_id = NULLIF(current_setting('app.current_org_id', true), '')) WITH CHECK (organization_id = NULLIF(current_setting('app.current_org_id', true), ''));

ALTER TABLE device_verification_dispatches ENABLE ROW LEVEL SECURITY;
ALTER TABLE device_verification_dispatches FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_device_verification_dispatches ON device_verification_dispatches;
CREATE POLICY tenant_isolation_device_verification_dispatches ON device_verification_dispatches USING (organization_id = NULLIF(current_setting('app.current_org_id', true), '')) WITH CHECK (organization_id = NULLIF(current_setting('app.current_org_id', true), ''));

ALTER TABLE device_redemption_nonces ENABLE ROW LEVEL SECURITY;
ALTER TABLE device_redemption_nonces FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_device_redemption_nonces ON device_redemption_nonces;
CREATE POLICY tenant_isolation_device_redemption_nonces ON device_redemption_nonces USING (organization_id = NULLIF(current_setting('app.current_org_id', true), '')) WITH CHECK (organization_id = NULLIF(current_setting('app.current_org_id', true), ''));

-- ============================================================================
-- Least-privilege app role grants & append-only quarantine protection
-- ============================================================================
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'patchplane_app') THEN
    GRANT SELECT, INSERT ON sandbox_quarantine_records TO patchplane_app;
    REVOKE UPDATE, DELETE ON sandbox_quarantine_records FROM patchplane_app;

    GRANT SELECT, INSERT, UPDATE ON metering_virtual_keys TO patchplane_app;
    REVOKE DELETE ON metering_virtual_keys FROM patchplane_app;

    GRANT SELECT, INSERT ON mcp_stop_rate_limits TO patchplane_app;
    REVOKE UPDATE, DELETE ON mcp_stop_rate_limits FROM patchplane_app;

    GRANT SELECT, INSERT, UPDATE ON device_verification_dispatches TO patchplane_app;
    REVOKE DELETE ON device_verification_dispatches FROM patchplane_app;

    GRANT SELECT, INSERT, UPDATE ON device_redemption_nonces TO patchplane_app;
    REVOKE DELETE ON device_redemption_nonces FROM patchplane_app;
  END IF;
END
$$;
