/**
 * Non-destructive, encrypted, versioned MongoDB backup script.
 * Exports collections to backups/<timestamp>/ with AES-256-GCM encryption + SHA-256 manifest.
 *
 * Usage:
 *   npx tsx src/scripts/backup-db.ts [--out=backups/custom-dir]
 */

import 'dotenv/config';
import path from 'path';
import mongoose from 'mongoose';
import { exportCollectionsToDir } from '../lib/backup-restore';
import { exportEncryptedLedgerToDir } from '../lib/erasure-ledger';

async function main() {
  const uri = process.env.MONGODB_URI;
  const encryptionKey = process.env.BACKUP_ENCRYPTION_KEY || process.env.ENCRYPTION_KEY;

  if (!uri) {
    console.error('❌ MONGODB_URI is not set.');
    process.exit(1);
  }
  if (!encryptionKey) {
    console.error('❌ BACKUP_ENCRYPTION_KEY (or ENCRYPTION_KEY) is required to encrypt backups.');
    process.exit(1);
  }

  const outArg = process.argv.find((a) => a.startsWith('--out='));
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = outArg
    ? path.resolve(outArg.slice('--out='.length))
    : path.resolve('backups', timestamp);

  const conn = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 5000 }).asPromise();

  try {
    const db = conn.db!;
    const manifest = await exportCollectionsToDir(
      {
        listCollections: async () => {
          const cols = await db.listCollections().toArray();
          return cols.map((c) => c.name);
        },
        readCollection: async (name) => db.collection(name).find({}).toArray(),
        listIndexes: async (name) => db.collection(name).indexes(),
      },
      outDir,
      undefined,
      { encryptionKey }
    );

    const ledgerExport = await exportEncryptedLedgerToDir(outDir, encryptionKey);

    console.log(`✅ Encrypted backup completed: ${outDir}`);
    console.log(`✅ Encrypted erasure ledger exported: ${ledgerExport.file} (${ledgerExport.count} entries)`);
    console.table(
      Object.entries(manifest.collections).map(([name, meta]) => ({
        collection: name,
        documents: meta.count,
        indexes: meta.indexes?.length ?? 0,
        sha256: meta.sha256.slice(0, 12) + '...',
      }))
    );
  } finally {
    await conn.close();
  }
}

main().catch((err) => {
  console.error('❌ Backup failed:', err.message);
  process.exit(1);
});
