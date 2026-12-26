import { logger } from './logger';

/**
 * Legacy primary-to-backup sync is intentionally disabled because
 * deleteMany({}) + insertMany() without transactions can wipe or corrupt backups.
 * Use versioned, checksummed backups via src/scripts/backup-db.ts instead.
 */
export async function syncToBackup(_collectionsToSync: string[] = []) {
  logger.security('Blocked attempt to run disabled destructive syncToBackup', { skipPersist: true });
  throw new Error(
    'syncToBackup is disabled: destructive deleteMany/insertMany sync is unsafe. Use src/scripts/backup-db.ts instead.'
  );
}
