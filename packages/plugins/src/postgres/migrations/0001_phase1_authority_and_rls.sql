-- Patchplane V2 Phase 1: Portable PostgreSQL 17 Authority Schema & Forced RLS
-- Governed by ADR 0011, ADR 0012, and docs/v2-security-design-reference-2026-11-22.md.
--
-- Security invariants:
-- 1. Application traffic runs exclusively as a least-privilege non-owner role
--    (`patchplane_app`, NOBYPASSRLS, NOSUPERUSER).
-- 2. Every tenant-scoped table enables AND forces Row Level Security
--    (`ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY`).
-- 3. Tenant context is set strictly per transaction via
--    `SELECT set_config('app.current_org_id', $1, true)` (transaction-scoped
--    SET LOCAL, never session-level SET which leaks across Hyperdrive pooling).
-- 4. One active verification attempt per change request is enforced by a
--    partial unique index + monotonic `generation` fence.

CREATE TABLE IF NOT EXISTS organizations (
  organization_id TEXT PRIMARY KEY,
  created_at_ms BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS change_requests (
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  change_request_key TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  repository_node_id TEXT NOT NULL,
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  decision_version INTEGER NOT NULL DEFAULT 0 CHECK (decision_version >= 0),
  attempt_generation INTEGER NOT NULL DEFAULT 0 CHECK (attempt_generation >= 0),
  updated_at_ms BIGINT NOT NULL,
  PRIMARY KEY (organization_id, change_request_key)
);

CREATE TABLE IF NOT EXISTS repository_permissions_cache (
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  repository_node_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  permission_level TEXT NOT NULL CHECK (permission_level IN ('none', 'read', 'triage', 'write', 'maintain', 'admin')),
  verified_at_ms BIGINT NOT NULL,
  PRIMARY KEY (organization_id, repository_node_id, user_id)
);

CREATE TABLE IF NOT EXISTS change_request_commands (
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  command_id TEXT NOT NULL,
  decision_id TEXT NOT NULL,
  change_request_key TEXT NOT NULL,
  action_kind TEXT NOT NULL,
  actor_user_id TEXT NOT NULL,
  actor_surface TEXT NOT NULL CHECK (actor_surface IN ('web_inbox', 'github', 'cli', 'mcp')),
  actor_github_user_id BIGINT,
  actor_oauth_client_id TEXT,
  actor_mcp_grant_id TEXT,
  expected_decision_version INTEGER NOT NULL CHECK (expected_decision_version >= 0),
  proposal_version_digest TEXT NOT NULL CHECK (proposal_version_digest ~ '^[a-f0-9]{64}$'),
  config_key TEXT,
  permission_level TEXT NOT NULL CHECK (permission_level IN ('none', 'read', 'triage', 'write', 'maintain', 'admin')),
  permission_verified_at_ms BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_webauthn' CHECK (status IN ('pending_webauthn', 'approved', 'rejected', 'superseded', 'expired')),
  created_at_ms BIGINT NOT NULL,
  PRIMARY KEY (organization_id, command_id)
);

CREATE TABLE IF NOT EXISTS webauthn_credentials (
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL,
  credential_id TEXT NOT NULL,
  rp_id TEXT NOT NULL,
  sign_count INTEGER NOT NULL DEFAULT 0 CHECK (sign_count >= 0),
  created_at_ms BIGINT NOT NULL,
  PRIMARY KEY (organization_id, user_id, credential_id)
);

CREATE TABLE IF NOT EXISTS webauthn_challenges (
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  challenge_id TEXT NOT NULL,
  change_request_key TEXT NOT NULL,
  command_id TEXT NOT NULL,
  actor_user_id TEXT NOT NULL,
  rp_id TEXT NOT NULL,
  expected_digest TEXT NOT NULL CHECK (expected_digest ~ '^[a-f0-9]{64}$'),
  expires_at_ms BIGINT NOT NULL,
  consumed_at_ms BIGINT,
  proof_credential_id TEXT,
  proof_rp_id TEXT,
  proof_user_verified BOOLEAN,
  proof_sign_count INTEGER CHECK (proof_sign_count IS NULL OR proof_sign_count >= 0),
  proof_presented_digest TEXT CHECK (proof_presented_digest IS NULL OR proof_presented_digest ~ '^[a-f0-9]{64}$'),
  PRIMARY KEY (organization_id, challenge_id)
);

CREATE TABLE IF NOT EXISTS authorization_receipts (
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  receipt_id TEXT NOT NULL,
  change_request_key TEXT NOT NULL,
  command_id TEXT NOT NULL,
  action_kind TEXT NOT NULL,
  actor_user_id TEXT NOT NULL,
  surface TEXT NOT NULL CHECK (surface IN ('web_inbox', 'github', 'cli', 'mcp')),
  decision_version INTEGER NOT NULL CHECK (decision_version > 0),
  verified_permission TEXT NOT NULL CHECK (verified_permission IN ('none', 'read', 'triage', 'write', 'maintain', 'admin')),
  verified_permission_at_ms BIGINT NOT NULL,
  webauthn_challenge_id TEXT,
  committed_at_ms BIGINT NOT NULL,
  PRIMARY KEY (organization_id, receipt_id),
  UNIQUE (organization_id, change_request_key, decision_version)
);

CREATE TABLE IF NOT EXISTS verification_attempts (
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  attempt_id TEXT NOT NULL,
  change_request_key TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  head_sha TEXT NOT NULL CHECK (head_sha ~ '^[a-f0-9]{40}$'),
  tarball_sha256 TEXT NOT NULL CHECK (tarball_sha256 ~ '^[a-f0-9]{64}$'),
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'passed', 'failed', 'tampered', 'cancelled', 'incomplete')),
  created_at_ms BIGINT NOT NULL,
  PRIMARY KEY (organization_id, attempt_id),
  UNIQUE (organization_id, change_request_key, generation)
);

-- Authoritative single active attempt lock per change request (ADR 0011 §2).
CREATE UNIQUE INDEX IF NOT EXISTS verification_attempts_one_active_per_cr
  ON verification_attempts (organization_id, change_request_key)
  WHERE status IN ('pending', 'running');

CREATE TABLE IF NOT EXISTS mcp_delegated_grants (
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  grant_id TEXT NOT NULL,
  repository_node_id TEXT NOT NULL,
  change_request_key TEXT NOT NULL,
  granted_by_user_id TEXT NOT NULL,
  oauth_client_id TEXT NOT NULL,
  token_id TEXT NOT NULL,
  allowed_keys_json TEXT NOT NULL,
  max_calls INTEGER NOT NULL CHECK (max_calls > 0),
  used_calls INTEGER NOT NULL DEFAULT 0 CHECK (used_calls >= 0),
  expires_at_ms BIGINT NOT NULL,
  idle_expires_at_ms BIGINT NOT NULL,
  revoked_at_ms BIGINT,
  PRIMARY KEY (organization_id, grant_id)
);

CREATE TABLE IF NOT EXISTS delivery_receipts (
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  delivery_guid TEXT NOT NULL,
  source TEXT NOT NULL,
  received_at_ms BIGINT NOT NULL,
  PRIMARY KEY (organization_id, delivery_guid)
);

CREATE TABLE IF NOT EXISTS persisted_queue_ledger (
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  queue_item_id TEXT NOT NULL,
  queue_name TEXT NOT NULL,
  change_request_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('enqueued', 'completed', 'dead_lettered')),
  failure_error_tag TEXT,
  updated_at_ms BIGINT NOT NULL,
  PRIMARY KEY (organization_id, queue_item_id)
);

-- Mandatory ENABLE + FORCE ROW LEVEL SECURITY on every tenant-scoped table (S-13 / ADR 0011).
ALTER TABLE change_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE change_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_change_requests ON change_requests
  USING (organization_id = current_setting('app.current_org_id', true))
  WITH CHECK (organization_id = current_setting('app.current_org_id', true));

ALTER TABLE repository_permissions_cache ENABLE ROW LEVEL SECURITY;
ALTER TABLE repository_permissions_cache FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_repository_permissions_cache ON repository_permissions_cache
  USING (organization_id = current_setting('app.current_org_id', true))
  WITH CHECK (organization_id = current_setting('app.current_org_id', true));

ALTER TABLE change_request_commands ENABLE ROW LEVEL SECURITY;
ALTER TABLE change_request_commands FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_change_request_commands ON change_request_commands
  USING (organization_id = current_setting('app.current_org_id', true))
  WITH CHECK (organization_id = current_setting('app.current_org_id', true));

ALTER TABLE webauthn_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE webauthn_credentials FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_webauthn_credentials ON webauthn_credentials
  USING (organization_id = current_setting('app.current_org_id', true))
  WITH CHECK (organization_id = current_setting('app.current_org_id', true));

ALTER TABLE webauthn_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE webauthn_challenges FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_webauthn_challenges ON webauthn_challenges
  USING (organization_id = current_setting('app.current_org_id', true))
  WITH CHECK (organization_id = current_setting('app.current_org_id', true));

ALTER TABLE authorization_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE authorization_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_authorization_receipts ON authorization_receipts
  USING (organization_id = current_setting('app.current_org_id', true))
  WITH CHECK (organization_id = current_setting('app.current_org_id', true));

ALTER TABLE verification_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE verification_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_verification_attempts ON verification_attempts
  USING (organization_id = current_setting('app.current_org_id', true))
  WITH CHECK (organization_id = current_setting('app.current_org_id', true));

ALTER TABLE mcp_delegated_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE mcp_delegated_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_mcp_delegated_grants ON mcp_delegated_grants
  USING (organization_id = current_setting('app.current_org_id', true))
  WITH CHECK (organization_id = current_setting('app.current_org_id', true));

ALTER TABLE delivery_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE delivery_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_delivery_receipts ON delivery_receipts
  USING (organization_id = current_setting('app.current_org_id', true))
  WITH CHECK (organization_id = current_setting('app.current_org_id', true));

ALTER TABLE persisted_queue_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE persisted_queue_ledger FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_persisted_queue_ledger ON persisted_queue_ledger
  USING (organization_id = current_setting('app.current_org_id', true))
  WITH CHECK (organization_id = current_setting('app.current_org_id', true));
