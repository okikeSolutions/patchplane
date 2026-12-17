export const PHASE1_MIGRATION_PATH =
  'packages/plugins/src/postgres/migrations/0001_phase1_authority_and_rls.sql'

/**
 * Exhaustive list of tenant-scoped PostgreSQL tables in Phase 1.
 * Mechanically verified by `tests/architecture/architecture-boundaries.test.ts`
 * to require both `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY`.
 */
export const TENANT_SCOPED_TABLES: ReadonlyArray<string> = [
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
]
