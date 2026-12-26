import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  assertSafeLocalTestMongoUri,
  startRealTestMongo,
  stopRealTestMongo,
} from '../helpers/real-mongo';

const TEST_JWT_SECRET = 'real-mongo-test-jwt-secret-32-chars!!';
const TEST_BACKUP_KEY = 'real-mongo-test-backup-key-32-chars!';
const TEST_HMAC_SECRET = 'real-mongo-test-hmac-secret-32-chars!';

// Ensure env vars are set before importing src/ modules
process.env.JWT_SECRET = TEST_JWT_SECRET;
process.env.ENCRYPTION_KEY = 'real-mongo-test-encryption-key-32c!';
process.env.ERASURE_LEDGER_HMAC_SECRET = TEST_HMAC_SECRET;
process.env.UPSTASH_REDIS_REST_URL = 'https://local-test.upstash.io';
process.env.UPSTASH_REDIS_REST_TOKEN = 'local-test-token';

// Non-DB boundary mocks only (Next.js request store, logger, Cloudinary, Upstash Redis)
let currentCookieToken: string | undefined;
vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => ({
    get: (name: string) =>
      name === 'authToken' && currentCookieToken ? { value: currentCookieToken } : undefined,
    set: vi.fn(),
    delete: vi.fn(() => {
      currentCookieToken = undefined;
    }),
  })),
  headers: vi.fn(async () => new Map()),
}));
vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}));
vi.mock('@/lib/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    security: vi.fn(),
  },
}));
vi.mock('@/lib/cloudinary-signing', () => ({
  deleteCloudinaryAsset: vi.fn(async () => true),
  signPrivateAssetUrl: vi.fn((u: string) => u),
  extractPublicIdFromUrl: vi.fn(() => null),
}));

// In-memory Upstash Redis stub so erasure ledger & rate limiter run their real Redis logic without network
const redisHashes = new Map<string, Record<string, string>>();
vi.mock('@upstash/redis', () => ({
  Redis: class MockRedis {
    async hset(key: string, kv: Record<string, string>) {
      redisHashes.set(key, { ...(redisHashes.get(key) || {}), ...kv });
      return 1;
    }
    async hgetall(key: string) {
      return redisHashes.get(key) || {};
    }
    async incr() {
      return 1;
    }
    async pexpire() {
      return 1;
    }
    async pttl() {
      return 60000;
    }
  },
}));

// Real Mongoose connection pointing to our guarded localhost *_test database
vi.mock('@/lib/mongoose', () => ({
  default: vi.fn(async () => {
    await startRealTestMongo();
    return mongoose;
  }),
  isUsingBackup: vi.fn(() => false),
}));

describe('Step 2: Real MongoDB Integration Tests (no Mongoose mocks)', () => {
  let activeUri = '';
  let UserModel: any;
  let CourseModel: any;
  let ClassroomModel: any;
  let QuizModel: any;
  let AttemptModel: any;

  beforeAll(async () => {
    activeUri = await startRealTestMongo();
    UserModel = (await import('@/models/User')).default;
    CourseModel = (await import('@/models/Course')).default;
    ClassroomModel = (await import('@/models/Classroom')).default;
    QuizModel = (await import('@/models/Quiz')).default;
    AttemptModel = (await import('@/models/Attempt')).default;

    await AttemptModel.syncIndexes();
  }, 60000);

  afterAll(async () => {
    await stopRealTestMongo();
  });

  beforeEach(async () => {
    currentCookieToken = undefined;
    redisHashes.clear();
    const collections = await mongoose.connection.db!.collections();
    for (const col of collections) {
      await col.deleteMany({});
    }
    await AttemptModel.syncIndexes();
  });

  function signUserCookie(user: { _id: any; passwordVersion?: number }) {
    currentCookieToken = jwt.sign(
      { userId: user._id.toString(), pv: user.passwordVersion ?? 0 },
      TEST_JWT_SECRET,
      { expiresIn: '1h' }
    );
  }

  async function seedCourseQuizAndStudent(opts?: { timeLimit?: number; password?: string }) {
    const teacher = await UserModel.create({
      firstName: 'Prof',
      lastName: 'Ada',
      email: `teacher-${Date.now()}-${Math.random()}@test.edu`,
      password: await bcrypt.hash('TeacherPass123!', 4),
      role: 'teacher',
      authProvider: 'local',
      passwordVersion: 0,
    });
    const student = await UserModel.create({
      firstName: 'Student',
      lastName: 'One',
      email: `student-${Date.now()}-${Math.random()}@test.edu`,
      password: await bcrypt.hash('StudentPass123!', 4),
      role: 'student',
      enrollmentNumber: `ENR-${Math.floor(Math.random() * 1e6)}`,
      authProvider: 'local',
      passwordVersion: 0,
    });
    const course = await CourseModel.create({
      title: 'Algorithms',
      code: `CS-${Math.floor(Math.random() * 10000)}`,
      description: 'Test course',
      faculty: teacher._id,
      isPublished: true,
    });
    await ClassroomModel.create({
      name: 'Batch A',
      semester: 'Fall 2026',
      students: [student._id],
      courses: [course._id],
    });
    const quiz = await QuizModel.create({
      title: 'Midterm Quiz',
      course: course._id,
      timeLimit: opts?.timeLimit ?? 15,
      password: opts?.password,
      isPublished: true,
      questions: [
        {
          questionText: '2 + 2 = ?',
          type: 'mcq',
          options: ['3', '4', '5'],
          correctAnswer: '4',
          points: 1,
        },
      ],
    });
    return { teacher, student, course, quiz };
  }

  it('guard: refuses non-localhost or non-_test database URIs', () => {
    expect(() => assertSafeLocalTestMongoUri('mongodb://prod.example.com:27017/campus_hub_test')).toThrow(
      /localhost/i
    );
    expect(() => assertSafeLocalTestMongoUri('mongodb+srv://localhost/campus_hub_test')).toThrow(
      /protocol/i
    );
    expect(() => assertSafeLocalTestMongoUri('mongodb://localhost:27017/campus_hub_prod')).toThrow(
      /_test/i
    );
    expect(assertSafeLocalTestMongoUri('mongodb://localhost:27017/campus_hub_test').dbName).toBe(
      'campus_hub_test'
    );
  });

  it('1a. partial unique index: allows one active (isArchived: false) and many archived (isArchived: true) attempts', async () => {
    const { student, quiz } = await seedCourseQuizAndStudent();

    await AttemptModel.create({
      quiz: quiz._id,
      student: student._id,
      score: 1,
      totalQuestions: 1,
      status: 'completed',
      isArchived: true,
    });
    await AttemptModel.create({
      quiz: quiz._id,
      student: student._id,
      score: 0,
      totalQuestions: 1,
      status: 'completed',
      isArchived: true,
    });

    const active = await AttemptModel.create({
      quiz: quiz._id,
      student: student._id,
      score: 0,
      totalQuestions: 1,
      status: 'in_progress',
      isArchived: false,
    });
    expect(active._id).toBeDefined();

    await expect(
      AttemptModel.create({
        quiz: quiz._id,
        student: student._id,
        score: 0,
        totalQuestions: 1,
        status: 'in_progress',
        isArchived: false,
      })
    ).rejects.toMatchObject({ code: 11000 });
  });

  it('1b. 20 concurrent serverStartAttempt calls create exactly one Attempt document', async () => {
    const { student, quiz } = await seedCourseQuizAndStudent();
    signUserCookie(student);

    const { serverStartAttempt } = await import('@/app/actions/quizzes');
    const results = await Promise.all(
      Array.from({ length: 20 }, () => serverStartAttempt({ quizId: quiz._id.toString() }))
    );

    expect(results.every((r) => r.success)).toBe(true);
    const attemptIds = new Set(results.map((r: any) => r.data.attemptId));
    expect(attemptIds.size).toBe(1);

    const countInDb = await AttemptModel.countDocuments({
      quiz: quiz._id,
      student: student._id,
      isArchived: { $ne: true },
    });
    expect(countInDb).toBe(1);
  });

  it('1c. concurrent submit and autosave cannot overwrite a final result', async () => {
    const { student, quiz } = await seedCourseQuizAndStudent();
    signUserCookie(student);

    const { serverStartAttempt, serverAutosaveAttempt, serverSaveAttempt } = await import(
      '@/app/actions/quizzes'
    );
    const startRes = await serverStartAttempt({ quizId: quiz._id.toString() });
    expect(startRes.success).toBe(true);

    const qId = quiz.questions[0]._id.toString();

    // Fire submit (correct answer '4') concurrently with 10 stale autosaves (wrong answer '3')
    const [submitRes, ...autosaveResults] = await Promise.all([
      serverSaveAttempt({
        quizId: quiz._id.toString(),
        studentId: student._id.toString(),
        answers: { [qId]: '4' },
        status: 'completed',
      }),
      ...Array.from({ length: 10 }, () =>
        serverAutosaveAttempt({
          quizId: quiz._id.toString(),
          answers: { [qId]: '3' },
        })
      ),
    ]);

    expect(submitRes.success).toBe(true);
    const finalDoc = await AttemptModel.findOne({
      quiz: quiz._id,
      student: student._id,
      isArchived: { $ne: true },
    }).lean();

    expect(finalDoc).toBeTruthy();
    expect(finalDoc.status).toBe('completed');
    expect(finalDoc.score).toBe(1);
    expect(finalDoc.answers[qId] ?? finalDoc.answers?.get?.(qId)).toBe('4');
    // Any autosave that ran after submit must not have succeeded
    expect(autosaveResults.some((r) => !r.success)).toBe(true);
  });

  it('1d. attempt reset and extra time work against real MongoDB and preserve audit/archive invariants', async () => {
    const { teacher, student, quiz } = await seedCourseQuizAndStudent({ timeLimit: 10 });
    const { serverStartAttempt, serverResetAttempt, serverGrantExtraTime } = await import(
      '@/app/actions/quizzes'
    );

    // Student starts and submits/expires
    signUserCookie(student);
    const startRes: any = await serverStartAttempt({ quizId: quiz._id.toString() });
    expect(startRes.success).toBe(true);

    // Simulate expired attempt auto-finalized
    await AttemptModel.findByIdAndUpdate(startRes.data.attemptId, {
      status: 'completed',
      score: 0,
      deadline: new Date(Date.now() - 120_000),
      completedAt: new Date(Date.now() - 60_000),
    });

    // Teacher grants 15 minutes extra time -> reopens attempt because new deadline is in the future
    signUserCookie(teacher);
    const extraRes: any = await serverGrantExtraTime({
      quizId: quiz._id.toString(),
      studentId: student._id.toString(),
      extraMinutes: 15,
      reason: 'Power outage during exam',
    });
    expect(extraRes.success).toBe(true);
    expect(extraRes.data.updatedCount).toBe(1);

    const reopened = await AttemptModel.findById(startRes.data.attemptId).lean();
    expect(reopened.status).toBe('in_progress');
    expect(reopened.extraTimeMinutes).toBe(15);

    // Teacher resets attempt -> archives old one, never deletes it, allows student to start fresh
    const resetRes: any = await serverResetAttempt({
      attemptId: startRes.data.attemptId,
      reason: 'Browser crash verified by proctor',
    });
    expect(resetRes.success).toBe(true);

    const archivedDoc = await AttemptModel.findById(startRes.data.attemptId).lean();
    expect(archivedDoc.isArchived).toBe(true);
    expect(archivedDoc.archiveReason).toBe('Browser crash verified by proctor');

    signUserCookie(student);
    const freshStart: any = await serverStartAttempt({ quizId: quiz._id.toString() });
    expect(freshStart.success).toBe(true);
    expect(freshStart.data.attemptId).not.toBe(startRes.data.attemptId);

    const totalDocs = await AttemptModel.countDocuments({ quiz: quiz._id, student: student._id });
    expect(totalDocs).toBe(2);
  });

  it('1e. two deleted users on the same quiz anonymise attempts without unique index collision', async () => {
    const { teacher, student: student1, quiz } = await seedCourseQuizAndStudent();
    const student2 = await UserModel.create({
      firstName: 'Student',
      lastName: 'Two',
      email: `student2-${Date.now()}@test.edu`,
      password: await bcrypt.hash('StudentPass123!', 4),
      role: 'student',
      enrollmentNumber: 'ENR-TWO-2',
      authProvider: 'local',
      passwordVersion: 0,
    });
    await ClassroomModel.updateOne({ courses: quiz.course }, { $push: { students: student2._id } });

    const { serverStartAttempt, serverSaveAttempt } = await import('@/app/actions/quizzes');
    const { deleteAccountAction } = await import('@/app/actions/account-deletion');

    for (const s of [student1, student2]) {
      signUserCookie(s);
      await serverStartAttempt({ quizId: quiz._id.toString() });
      await serverSaveAttempt({
        quizId: quiz._id.toString(),
        studentId: s._id.toString(),
        answers: { '0': '4' },
        status: 'completed',
      });
    }

    signUserCookie(student1);
    const del1 = await deleteAccountAction({ password: 'StudentPass123!' });
    expect(del1.success).toBe(true);

    signUserCookie(student2);
    const del2 = await deleteAccountAction({ password: 'StudentPass123!' });
    expect(del2.success).toBe(true);

    const usersRemaining = await UserModel.countDocuments({
      _id: { $in: [student1._id, student2._id] },
    });
    expect(usersRemaining).toBe(0);

    const quizAttempts = await AttemptModel.find({ quiz: quiz._id }).lean();
    expect(quizAttempts).toHaveLength(2);
    expect(quizAttempts.every((a: any) => a.student.toString() !== student1._id.toString())).toBe(true);
    expect(quizAttempts.every((a: any) => a.student.toString() !== student2._id.toString())).toBe(true);
    // Teacher still exists
    expect(await UserModel.countDocuments({ _id: teacher._id })).toBe(1);
  });

  it('1f. index migration: dry run, apply, and rollback on real MongoDB attempts collection', async () => {
    const { student, quiz } = await seedCourseQuizAndStudent();
    const col = mongoose.connection.db!.collection('attempts');

    // Simulate legacy state: drop partial index, create legacy unique index, insert doc without isArchived
    await col.dropIndexes();
    await col.createIndex({ quiz: 1, student: 1 }, { unique: true, name: 'quiz_1_student_1' });
    await col.insertOne({
      quiz: quiz._id,
      student: student._id,
      score: 1,
      totalQuestions: 1,
      status: 'completed',
    });

    const { migrateAttemptIndex, PARTIAL_ATTEMPT_INDEX_NAME, LEGACY_ATTEMPT_INDEX_NAME } =
      await import('@/lib/attempt-index-migration');

    const adapter = {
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
      dropIndex: async (name: string) => {
        await col.dropIndex(name);
      },
      createIndex: async (key: Record<string, any>, options: Record<string, any>) => {
        await col.createIndex(key, options);
      },
    };

    const dryRun = await migrateAttemptIndex(adapter, { apply: false });
    expect(dryRun.mode).toBe('dry-run');
    expect(dryRun.missingIsArchivedCount).toBe(1);
    expect(dryRun.duplicates).toEqual([]);

    const applied = await migrateAttemptIndex(adapter, { apply: true });
    expect(applied.mode).toBe('apply');
    expect(applied.backfilledCount).toBe(1);
    expect(applied.droppedIndexes).toContain(LEGACY_ATTEMPT_INDEX_NAME);
    expect(applied.createdIndexes).toContain(PARTIAL_ATTEMPT_INDEX_NAME);

    const indexesAfterApply = await col.indexes();
    expect(
      indexesAfterApply.some(
        (i: any) =>
          i.name === PARTIAL_ATTEMPT_INDEX_NAME &&
          i.unique === true &&
          i.partialFilterExpression?.isArchived === false
      )
    ).toBe(true);

    const rolledBack = await migrateAttemptIndex(adapter, { rollback: true });
    expect(rolledBack.mode).toBe('rollback');
    expect(rolledBack.droppedIndexes).toContain(PARTIAL_ATTEMPT_INDEX_NAME);
    expect(rolledBack.createdIndexes).toContain(LEGACY_ATTEMPT_INDEX_NAME);
  });

  it('1g. backup, restore, then erasure replay on real MongoDB', async () => {
    const { student, quiz } = await seedCourseQuizAndStudent();
    const { serverStartAttempt, serverSaveAttempt } = await import('@/app/actions/quizzes');
    const { deleteAccountAction } = await import('@/app/actions/account-deletion');
    const { exportCollectionsToDir, restoreCollectionsFromDir } = await import(
      '@/lib/backup-restore'
    );
    const { replayErasureLedger } = await import('@/lib/erasure-ledger');

    signUserCookie(student);
    await serverStartAttempt({ quizId: quiz._id.toString() });
    await serverSaveAttempt({
      quizId: quiz._id.toString(),
      studentId: student._id.toString(),
      answers: { '0': '4' },
      status: 'completed',
    });

    const db = mongoose.connection.db!;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campushub-real-mongo-backup-'));

    try {
      // 1. Backup BEFORE student deletes account
      const manifest = await exportCollectionsToDir(
        {
          listCollections: async () => (await db.listCollections().toArray()).map((c) => c.name),
          readCollection: async (name) => db.collection(name).find({}).toArray(),
          listIndexes: async (name) => db.collection(name).indexes(),
        },
        tmpDir,
        ['users', 'courses', 'classrooms', 'quizzes', 'attempts'],
        { encryptionKey: TEST_BACKUP_KEY }
      );
      expect(manifest.collections.users.count).toBe(2);

      // 2. Student deletes account -> recorded in durable Redis HMAC ledger
      const delRes = await deleteAccountAction({ password: 'StudentPass123!' });
      expect(delRes.success).toBe(true);
      expect(await UserModel.countDocuments({ _id: student._id })).toBe(0);

      // 3. Wipe DB & restore from pre-deletion backup (simulates disaster restore)
      for (const name of ['users', 'courses', 'classrooms', 'quizzes', 'attempts']) {
        await db.collection(name).deleteMany({});
        await db.collection(name).dropIndexes();
      }

      const restoreSummary = await restoreCollectionsFromDir(
        {
          isCollectionEmpty: async (name) => (await db.collection(name).countDocuments()) === 0,
          insertCollection: async (name, docs) => {
            if (docs.length > 0) await db.collection(name).insertMany(docs);
          },
          createIndex: async (name, key, options) => {
            await db.collection(name).createIndex(key, options);
          },
        },
        tmpDir,
        {
          targetUri: activeUri,
          primaryUri: 'mongodb://other-primary.example.com:27017/campus_hub_prod',
          encryptionKey: TEST_BACKUP_KEY,
        }
      );
      expect(restoreSummary.restoredCollections).toContain('users');
      // Resurrected by restore!
      expect(await UserModel.countDocuments({ _id: student._id })).toBe(1);

      // 4. Replay erasure ledger BEFORE turning off maintenance mode
      const replay = await replayErasureLedger(
        {
          listUserIds: async () => {
            const all = await UserModel.find({}).select('_id').lean();
            return all.map((u: any) => u._id.toString());
          },
          eraseUserById: async (uid: string) => {
            await UserModel.findByIdAndDelete(uid);
            await AttemptModel.updateMany(
              { student: uid },
              { $set: { student: new mongoose.Types.ObjectId(), feedback: 'ANONYMIZED' } }
            );
          },
        },
        { hmacSecret: TEST_HMAC_SECRET }
      );
      expect(replay.ledgerCount).toBe(1);
      expect(replay.reErasedCount).toBe(1);
      expect(await UserModel.countDocuments({ _id: student._id })).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
