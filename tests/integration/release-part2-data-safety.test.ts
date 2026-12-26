import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const mockCookiesGet = vi.fn();
const mockCookiesDelete = vi.fn();

vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => ({ set: vi.fn(), get: mockCookiesGet, delete: mockCookiesDelete })),
  headers: vi.fn(async () => new Map()),
}));
vi.mock('@/lib/mongoose', () => ({ default: vi.fn(async () => ({})), isUsingBackup: vi.fn(() => false) }));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), security: vi.fn() },
}));

let currentMockUser: any = null;
vi.mock('jsonwebtoken', () => ({
  default: { verify: vi.fn(() => ({ userId: currentMockUser._id, pv: 0 })) },
  verify: vi.fn(() => ({ userId: currentMockUser._id, pv: 0 })),
}));
vi.mock('bcryptjs', () => ({
  default: { compare: vi.fn(async () => true) },
  compare: vi.fn(async () => true),
}));

const mockUserFindById = vi.fn();
const mockUserFindByIdAndDelete = vi.fn();
vi.mock('@/models/User', () => ({
  default: {
    findById: (...args: any[]) => mockUserFindById(...args),
    findByIdAndDelete: (...args: any[]) => mockUserFindByIdAndDelete(...args),
  },
}));
vi.mock('@/models/Enrollment', () => ({ default: { deleteMany: vi.fn(async () => ({})) } }));
vi.mock('@/models/Classroom', () => ({ default: { updateMany: vi.fn(async () => ({})) } }));
vi.mock('@/models/PlacementProfile', () => ({ default: { findOneAndDelete: vi.fn(async () => null) } }));
vi.mock('@/models/PlacementApplication', () => ({ default: { deleteMany: vi.fn(async () => ({})) } }));
vi.mock('@/models/Feedback', () => ({ default: { deleteMany: vi.fn(async () => ({})) } }));
vi.mock('@/models/Submission', () => ({
  default: { find: vi.fn(() => ({ lean: async () => [] })), deleteMany: vi.fn(async () => ({})) },
}));
vi.mock('@/models/Complaint', () => ({ default: { updateMany: vi.fn(async () => ({})) } }));
vi.mock('@/models/Course', () => ({ default: { updateMany: vi.fn(async () => ({})) } }));

const mockAttemptUpdateMany = vi.fn(async () => ({ modifiedCount: 1 }));
vi.mock('@/models/Attempt', () => ({
  default: { updateMany: (...args: any[]) => mockAttemptUpdateMany(...args) },
}));

describe('Release Part 2: Data Safety (Migration, Dual Erasure, Restore, Ledger)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('1. Attempt index migration is dry-run-first, blocks on duplicates, backfills isArchived, and supports rollback', async () => {
    const { migrateAttemptIndex, PARTIAL_ATTEMPT_INDEX_NAME, LEGACY_ATTEMPT_INDEX_NAME } = await import(
      '@/lib/attempt-index-migration'
    );

    const dropIndex = vi.fn(async () => undefined);
    const createIndex = vi.fn(async () => undefined);
    const backfillIsArchivedFalse = vi.fn(async () => 5);

    const adapter = {
      countMissingIsArchived: async () => 5,
      backfillIsArchivedFalse,
      findDuplicateActiveAttempts: async () => [],
      listIndexes: async () => [
        { name: '_id_', key: { _id: 1 } },
        { name: LEGACY_ATTEMPT_INDEX_NAME, key: { quiz: 1, student: 1 }, unique: true },
      ],
      dropIndex,
      createIndex,
    };

    // Dry-run makes zero mutations
    const dryRes = await migrateAttemptIndex(adapter);
    expect(dryRes.mode).toBe('dry-run');
    expect(dryRes.missingIsArchivedCount).toBe(5);
    expect(backfillIsArchivedFalse).not.toHaveBeenCalled();
    expect(dropIndex).not.toHaveBeenCalled();
    expect(createIndex).not.toHaveBeenCalled();

    // Apply refuses if duplicates exist
    await expect(
      migrateAttemptIndex(
        {
          ...adapter,
          findDuplicateActiveAttempts: async () => [{ quiz: 'q1', student: 's1', count: 2 }],
        },
        { apply: true }
      )
    ).rejects.toThrow(/duplicate/i);

    // Apply succeeds cleanly
    const applyRes = await migrateAttemptIndex(adapter, { apply: true });
    expect(applyRes.mode).toBe('apply');
    expect(applyRes.backfilledCount).toBe(5);
    expect(applyRes.droppedIndexes).toEqual([LEGACY_ATTEMPT_INDEX_NAME]);
    expect(applyRes.createdIndexes).toEqual([PARTIAL_ATTEMPT_INDEX_NAME]);
    expect(createIndex).toHaveBeenCalledWith(
      { quiz: 1, student: 1 },
      expect.objectContaining({
        unique: true,
        partialFilterExpression: { isArchived: false },
      })
    );

    // Rollback drops partial index and restores legacy index
    const rollbackRes = await migrateAttemptIndex(
      {
        ...adapter,
        listIndexes: async () => [
          { name: '_id_', key: { _id: 1 } },
          {
            name: PARTIAL_ATTEMPT_INDEX_NAME,
            key: { quiz: 1, student: 1 },
            unique: true,
            partialFilterExpression: { isArchived: false },
          },
        ],
      },
      { rollback: true }
    );
    expect(rollbackRes.mode).toBe('rollback');
    expect(rollbackRes.droppedIndexes).toEqual([PARTIAL_ATTEMPT_INDEX_NAME]);
    expect(rollbackRes.createdIndexes).toEqual([LEGACY_ATTEMPT_INDEX_NAME]);
  });

  it('2. Two users who attempted the same quiz both delete their accounts without unique index collision', async () => {
    const tmpLedger = path.join(os.tmpdir(), `erasure-dual-${Date.now()}.jsonl`);
    process.env.ERASURE_LEDGER_PATH = tmpLedger;

    try {
      const { deleteAccountAction } = await import('@/app/actions/account-deletion');

      // User 1 deletes
      currentMockUser = { _id: 'user-A', role: 'student', email: 'a@test.edu', password: 'h', authProvider: 'local', passwordVersion: 0 };
      mockCookiesGet.mockReturnValue({ value: 'jwt' });
      mockUserFindById.mockImplementation(() => ({
        select: () => ({ lean: async () => currentMockUser }),
        then: (r: any) => r(currentMockUser),
      }));
      mockUserFindByIdAndDelete.mockResolvedValue({ _id: 'user-A' });
      const resA = await deleteAccountAction({ password: 'pw' });
      expect(resA.success).toBe(true);

      // User 2 deletes
      currentMockUser = { _id: 'user-B', role: 'student', email: 'b@test.edu', password: 'h', authProvider: 'local', passwordVersion: 0 };
      mockUserFindByIdAndDelete.mockResolvedValue({ _id: 'user-B' });
      const resB = await deleteAccountAction({ password: 'pw' });
      expect(resB.success).toBe(true);

      const anonIdA = (mockAttemptUpdateMany.mock.calls as any[][])[0][1].$set.student.toString();
      const anonIdB = (mockAttemptUpdateMany.mock.calls as any[][])[1][1].$set.student.toString();
      expect(anonIdA).not.toBe(anonIdB);
    } finally {
      delete process.env.ERASURE_LEDGER_PATH;
      if (fs.existsSync(tmpLedger)) fs.rmSync(tmpLedger, { force: true });
    }
  });

  it('3. Restore keeps archived attempts AND recreates the partial unique index', async () => {
    const { exportCollectionsToDir, restoreCollectionsFromDir } = await import('@/lib/backup-restore');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campushub-partial-restore-'));
    const encryptionKey = '0123456789abcdef0123456789abcdef';

    try {
      const attemptsData = [
        { _id: 'att-archived', quiz: 'q1', student: 's1', isArchived: true, status: 'disqualified' },
        { _id: 'att-active', quiz: 'q1', student: 's1', isArchived: false, status: 'completed' },
      ];

      await exportCollectionsToDir(
        {
          listCollections: async () => ['attempts'],
          readCollection: async () => attemptsData,
          listIndexes: async () => [
            { key: { _id: 1 }, name: '_id_' },
            {
              key: { quiz: 1, student: 1 },
              name: 'quiz_1_student_1_active',
              unique: true,
              partialFilterExpression: { isArchived: false },
            },
          ],
        },
        tmpDir,
        undefined,
        { encryptionKey }
      );

      const restoredDocs: any[] = [];
      const recreatedIndexes: any[] = [];
      await restoreCollectionsFromDir(
        {
          isCollectionEmpty: async () => true,
          insertCollection: async (_n, docs) => { restoredDocs.push(...docs); },
          createIndex: async (_n, key, opts) => { recreatedIndexes.push({ key, opts }); },
        },
        tmpDir,
        {
          targetUri: 'mongodb://restore-test:27017/test_db',
          primaryUri: 'mongodb://prod:27017/prod_db',
          encryptionKey,
        }
      );

      expect(restoredDocs).toHaveLength(2);
      expect(restoredDocs.some((d) => d.isArchived === true)).toBe(true);
      expect(restoredDocs.some((d) => d.isArchived === false)).toBe(true);
      expect(recreatedIndexes[0].opts.partialFilterExpression).toEqual({ isArchived: false });
      expect(recreatedIndexes[0].opts.unique).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('4. Durable erasure ledger survives DB restore and replays erasures idempotently', async () => {
    const { recordErasureInLedger, readDurableErasureLedger, replayErasureLedger } = await import('@/lib/erasure-ledger');
    const tmpLedger = path.join(os.tmpdir(), `erasure-survive-${Date.now()}.jsonl`);

    try {
      await recordErasureInLedger('user-erased-post-backup', {
        ledgerPath: tmpLedger,
        hmacSecret: '0123456789abcdef0123456789abcdef',
      });

      expect(await readDurableErasureLedger({ ledgerPath: tmpLedger })).toHaveLength(1);

      const reErasedIds: string[] = [];
      const res = await replayErasureLedger(
        {
          listUserIds: async () => ['user-erased-post-backup', 'user-kept'],
          eraseUserById: async (uid) => { reErasedIds.push(uid); },
        },
        { ledgerPath: tmpLedger, hmacSecret: '0123456789abcdef0123456789abcdef' }
      );

      expect(res).toEqual({ ledgerCount: 1, reErasedCount: 1 });
      expect(reErasedIds).toEqual(['user-erased-post-backup']);
    } finally {
      if (fs.existsSync(tmpLedger)) fs.rmSync(tmpLedger, { force: true });
    }
  });
});

