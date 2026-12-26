/**
 * Read-only P0 Security Audit Script
 *
 * Reports:
 *  1. All privileged accounts (teacher, administrator, superadmin)
 *  2. Any duplicate quiz attempts ({ quiz, student } with count > 1)
 *
 * Usage:
 *  npx tsx src/scripts/audit-p0.ts
 *
 * This script performs ONLY read queries (find / aggregate). It never writes or deletes data.
 */

import 'dotenv/config';
import mongoose from 'mongoose';
import User from '../models/User';
import Attempt from '../models/Attempt';

async function runReadOnlyAudit() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error('❌ MONGODB_URI is not set.');
    process.exit(1);
  }

  await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 });

  try {
    console.log('=== 1. PRIVILEGED ACCOUNTS (READ-ONLY) ===');
    const privilegedUsers = await User.find({
      role: { $in: ['teacher', 'administrator', 'superadmin'] },
    })
      .select('firstName lastName email role authProvider createdAt')
      .sort({ role: 1, createdAt: 1 })
      .lean();

    if (privilegedUsers.length === 0) {
      console.log('No privileged accounts found.');
    } else {
      console.table(
        privilegedUsers.map((u: any) => ({
          id: u._id.toString(),
          role: u.role,
          email: u.email,
          name: `${u.firstName} ${u.lastName}`,
          provider: u.authProvider || 'local',
          createdAt: u.createdAt ? new Date(u.createdAt).toISOString() : 'N/A',
        }))
      );
    }

    console.log('\n=== 2. DUPLICATE QUIZ ATTEMPTS (READ-ONLY) ===');
    const duplicateAttempts = await Attempt.aggregate([
      {
        $group: {
          _id: { quiz: '$quiz', student: '$student' },
          count: { $sum: 1 },
          attemptIds: { $push: '$_id' },
          completedAts: { $push: '$completedAt' },
        },
      },
      { $match: { count: { $gt: 1 } } },
      { $sort: { count: -1 } },
    ]);

    if (duplicateAttempts.length === 0) {
      console.log('✅ No duplicate quiz attempts found. Safe to create unique index { quiz: 1, student: 1 }.');
    } else {
      console.log(`⚠️ Found ${duplicateAttempts.length} (quiz, student) pairs with duplicate attempts:`);
      console.table(
        duplicateAttempts.map((d: any) => ({
          quizId: d._id.quiz?.toString(),
          studentId: d._id.student?.toString(),
          count: d.count,
          attemptIds: d.attemptIds.map((id: any) => id.toString()).join(', '),
        }))
      );
    }
  } finally {
    await mongoose.disconnect();
  }
}

runReadOnlyAudit().catch((err) => {
  console.error('Audit script failed:', err.message);
  process.exit(1);
});

