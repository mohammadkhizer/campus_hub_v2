/**
 * Dry-run-first migration for the Attempt partial unique index:
 *   { quiz: 1, student: 1 } with partialFilterExpression: { isArchived: false }
 *
 * Usage:
 *   npx tsx src/scripts/migrate-attempt-index.ts            (dry-run, default)
 *   npx tsx src/scripts/migrate-attempt-index.ts --apply    (executes migration)
 *   npx tsx src/scripts/migrate-attempt-index.ts --rollback (reverts to legacy index)
 */

import 'dotenv/config';
import mongoose from 'mongoose';
import { migrateAttemptIndex } from '../lib/attempt-index-migration';

async function main() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error('❌ MONGODB_URI is not set.');
    process.exit(1);
  }

  const apply = process.argv.includes('--apply');
  const rollback = process.argv.includes('--rollback');

  const conn = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 5000 }).asPromise();
  try {
    const col = conn.db!.collection('attempts');
    const result = await migrateAttemptIndex(
      {
        countMissingIsArchived: () => col.countDocuments({ isArchived: { $exists: false } }),
        backfillIsArchivedFalse: async () => {
          const r = await col.updateMany(
            { isArchived: { $exists: false } },
            { $set: { isArchived: false } }
          );
          return r.modifiedCount;
        },
        findDuplicateActiveAttempts: async () => {
          const dups = await col
            .aggregate([
              { $match: { isArchived: { $ne: true } } },
              { $group: { _id: { quiz: '$quiz', student: '$student' }, count: { $sum: 1 } } },
              { $match: { count: { $gt: 1 } } },
            ])
            .toArray();
          return dups.map((d: any) => ({
            quiz: d._id.quiz?.toString(),
            student: d._id.student?.toString(),
            count: d.count,
          }));
        },
        listIndexes: () => col.indexes() as any,
        dropIndex: async (name) => {
          await col.dropIndex(name);
        },
        createIndex: async (key, options) => {
          await col.createIndex(key, options);
        },
      },
      { apply, rollback }
    );

    console.log('Migration result:', JSON.stringify(result, null, 2));
  } finally {
    await conn.close();
  }
}

main().catch((err) => {
  console.error('❌ Migration failed:', err.message);
  process.exit(1);
});

