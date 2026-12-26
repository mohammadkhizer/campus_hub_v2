/**
 * Safe MongoDB restore script with AES-256-GCM decryption, SHA-256 verification,
 * index recreation, and mandatory erasure-ledger replay BEFORE maintenance mode is disabled.
 *
 * Usage:
 *   npx tsx src/scripts/restore-db.ts --dir=backups/<timestamp> --target-uri=<test-or-new-uri> [--dry-run] [--allow-empty-ledger] [--collections=users,courses]
 */

import 'dotenv/config';
import crypto from 'crypto';
import path from 'path';
import mongoose from 'mongoose';
import { restoreCollectionsFromDir } from '../lib/backup-restore';
import { replayErasureLedger } from '../lib/erasure-ledger';

async function main() {
  const dirArg = process.argv.find((a) => a.startsWith('--dir='));
  const targetArg = process.argv.find((a) => a.startsWith('--target-uri='));
  const colsArg = process.argv.find((a) => a.startsWith('--collections='));
  const dryRun = process.argv.includes('--dry-run');
  const allowEmptyLedger = process.argv.includes('--allow-empty-ledger');
  const encryptionKey = process.env.BACKUP_ENCRYPTION_KEY || process.env.ENCRYPTION_KEY;

  if (!dirArg || !targetArg) {
    console.error(
      'Usage: npx tsx src/scripts/restore-db.ts --dir=<backup-dir> --target-uri=<uri> [--dry-run] [--allow-empty-ledger]'
    );
    process.exit(1);
  }
  if (!encryptionKey) {
    console.error('❌ BACKUP_ENCRYPTION_KEY (or ENCRYPTION_KEY) is required to decrypt backups.');
    process.exit(1);
  }

  const backupDir = path.resolve(dirArg.slice('--dir='.length));
  const targetUri = targetArg.slice('--target-uri='.length);
  const collections = colsArg ? colsArg.slice('--collections='.length).split(',').filter(Boolean) : undefined;

  const conn = await mongoose.createConnection(targetUri, { serverSelectionTimeoutMS: 5000 }).asPromise();

  try {
    const db = conn.db!;
    const result = await restoreCollectionsFromDir(
      {
        isCollectionEmpty: async (name) => (await db.collection(name).countDocuments({}, { limit: 1 })) === 0,
        insertCollection: async (name, docs) => {
          await db.collection(name).insertMany(docs, { ordered: true });
        },
        createIndex: async (name, key, options) => {
          await db.collection(name).createIndex(key, options);
        },
      },
      backupDir,
      {
        targetUri,
        primaryUri: process.env.MONGODB_URI,
        encryptionKey,
        collections,
        dryRun,
      }
    );

    if (dryRun) {
      console.log(
        `✅ Dry-run verified (${result.restoredCollections.length} collections): ${result.restoredCollections.join(', ')}`
      );
      return;
    }

    // Re-apply durable erasure ledger BEFORE maintenance mode is turned off.
    // If ledger cannot be read or is empty (without --allow-empty-ledger), this throws and aborts.
    const replay = await replayErasureLedger(
      {
        listUserIds: async () => {
          const users = await db.collection('users').find({}, { projection: { _id: 1 } }).toArray();
          return users.map((u) => u._id.toString());
        },
        eraseUserById: async (userId) => {
          const oid = new mongoose.Types.ObjectId(userId);
          const anonId = new mongoose.Types.ObjectId();
          await Promise.all([
            db.collection('enrollments').deleteMany({ student: oid }),
            db.collection('classrooms').updateMany({ students: oid }, { $pull: { students: oid } } as any),
            db.collection('placementprofiles').deleteMany({ student: oid }),
            db.collection('placementapplications').deleteMany({ student: oid }),
            db.collection('feedbacks').deleteMany({ student: oid }),
            db.collection('submissions').deleteMany({ student: oid }),
            db.collection('attempts').updateMany({ student: oid }, { $set: { student: anonId } }),
            db.collection('complaints').updateMany(
              { student: oid },
              { $set: { student: anonId, studentName: 'DELETED USER', isAnonymous: true } }
            ),
            db.collection('courses').updateMany({ faculty: oid }, { $unset: { faculty: 1 } }),
            db.collection('users').deleteOne({ _id: oid }),
          ]);
        },
      },
      { allowEmpty: allowEmptyLedger }
    );

    console.log(
      `✅ Restore + erasure replay completed (${result.restoredCollections.length} collections, ${replay.ledgerCount} ledger entries, ${replay.reErasedCount} users re-erased).`
    );
    console.log('ℹ️  You may now turn off MAINTENANCE_MODE after verifying data.');
  } finally {
    await conn.close();
  }
}

main().catch((err) => {
  console.error('❌ Restore / erasure replay failed (DO NOT turn off maintenance mode):', err.message);
  process.exit(1);
});
