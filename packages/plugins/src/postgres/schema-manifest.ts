export const PHASE1_MIGRATION_PATH =
  'packages/plugins/src/postgres/migrations/0001_phase1_authority_and_rls.sql'

/**
 * Exhaustive list of tenant-scoped PostgreSQL tables in Phase 1.
 * Mechanically verified by `tests/architecture/architecture-boundaries.test.ts`
 * to require `ENABLE ROW LEVEL SECURITY`, `FORCE ROW LEVEL SECURITY`, and a
 * per-table `CREATE POLICY ... NULLIF(current_setting('app.current_org_id', true), '')`.
 */
export const TENANT_SCOPED_TABLES: ReadonlyArray<string> = [
  'organizations',
  'change_requests',
  'repository_permissions_cache',
  'change_request_commands',
  'webauthn_credentials',
  'webauthn_challenges',
  'authorization_receipts',
  'verification_attempts',
  'mcp_delegated_grants',
  'delivery_receipts',
  'persisted_queue_ledger',
  'organization_inbox_cursors',
  'inbox_events',
  'inbox_subscriber_revocations',
]
