import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const mockCookiesGet = vi.fn();
const mockCheckRateLimit = vi.fn();

vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => ({
    set: vi.fn(),
    get: mockCookiesGet,
    delete: vi.fn(),
  })),
  headers: vi.fn(async () => new Map()),
}));

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/mongoose', () => ({ default: vi.fn(async () => ({})), isUsingBackup: vi.fn(() => false) }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: (...args: any[]) => mockCheckRateLimit(...args),
}));
vi.mock('@/lib/idempotency', () => ({
  checkIdempotency: vi.fn(async () => null),
  saveIdempotency: vi.fn(async () => undefined),
}));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), security: vi.fn() },
}));

let currentMockUser: any = null;
vi.mock('jsonwebtoken', () => ({
  default: {
    verify: vi.fn(() => ({ userId: currentMockUser._id, pv: 0 })),
  },
  verify: vi.fn(() => ({ userId: currentMockUser._id, pv: 0 })),
}));

const mockUserFindById = vi.fn();
vi.mock('@/models/User', () => ({ default: { findById: (...args: any[]) => mockUserFindById(...args) } }));

const mockQuizFindById = vi.fn();
vi.mock('@/models/Quiz', () => ({ default: { findById: (...args: any[]) => mockQuizFindById(...args) } }));

const mockCourseFindById = vi.fn();
vi.mock('@/models/Course', () => ({ default: { findById: (...args: any[]) => mockCourseFindById(...args) } }));

const mockClassroomExists = vi.fn();
vi.mock('@/models/Classroom', () => ({ default: { exists: (...args: any[]) => mockClassroomExists(...args) } }));

const mockAttemptFindOne = vi.fn();
const mockAttemptCreate = vi.fn();
vi.mock('@/models/Attempt', () => ({
  default: {
    findOne: (...args: any[]) => mockAttemptFindOne(...args),
    create: (...args: any[]) => mockAttemptCreate(...args),
  },
}));

describe('Part 1: Quiz Password Rate Limit & Encrypted Backup/Restore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentMockUser = { _id: 'student-1', role: 'student', email: 's@test.edu', passwordVersion: 0 };
    mockCookiesGet.mockReturnValue({ value: 'mock-jwt' });
    mockUserFindById.mockReturnValue({ select: () => ({ lean: async () => currentMockUser }) });
    mockCheckRateLimit.mockResolvedValue({ success: true, limit: 5, remaining: 4, reset: 900 });
  });

  it('1. Counts only FAILED quiz password attempts; correct password is never blocked on reload or submit', async () => {
    const { serverGetQuiz, serverSaveAttempt } = await import('@/app/actions/quizzes');

    mockQuizFindById.mockReturnValue({
      lean: async () => ({
        _id: 'quiz-pw-1',
        course: 'course-1',
        isPublished: true,
        password: 'secret',
        questions: [{ _id: 'q1', type: 'mcq', correctAnswer: 'A', points: 1 }],
      }),
    });
    mockCourseFindById.mockReturnValue({
      select: () => ({ lean: async () => ({ _id: 'course-1', isPublished: true }) }),
      lean: async () => ({ _id: 'course-1', isPublished: true }),
    });
    mockClassroomExists.mockResolvedValue(true);
    mockAttemptFindOne.mockReturnValue({ lean: async () => null });
    mockAttemptCreate.mockResolvedValue({ _id: 'att-1' });

    // Even if rate limiter is exhausted from prior failures, CORRECT password must NOT be blocked or counted
    mockCheckRateLimit.mockResolvedValue({ success: false, limit: 5, remaining: 0, reset: 600 });

    const reloadRes: any = await serverGetQuiz('quiz-pw-1', 'secret');
    expect(reloadRes.isLocked).toBe(false);
    expect(reloadRes.questions).toHaveLength(1);
    expect(mockCheckRateLimit).not.toHaveBeenCalled();

    const submitOkRes: any = await serverSaveAttempt({
      quizId: 'quiz-pw-1',
      studentId: 'student-1',
      answers: { q1: 'A' },
      quizPassword: 'secret',
    });
    expect(submitOkRes.success).toBe(true);
    expect(mockCheckRateLimit).not.toHaveBeenCalled();

    // WRONG password MUST be counted and blocked when rate limit is exceeded
    const wrongGetRes: any = await serverGetQuiz('quiz-pw-1', 'wrong-pw');
    expect(wrongGetRes.isLocked).toBe(true);
    expect(wrongGetRes.rateLimited).toBe(true);
    expect(mockCheckRateLimit).toHaveBeenCalledWith(
      expect.objectContaining({ limit: expect.any(Number) }),
      'quiz-password',
      'student-1:quiz-pw-1'
    );

    const wrongSaveRes: any = await serverSaveAttempt({
      quizId: 'quiz-pw-1',
      studentId: 'student-1',
      answers: { q1: 'A' },
      quizPassword: 'wrong-pw',
    });
    expect(wrongSaveRes.success).toBe(false);
    expect(wrongSaveRes.error).toMatch(/too many|rate limit/i);
  });

  it('2. Encrypts backup files on disk, recreates indexes on restore, and blocks differently-written production URIs', async () => {
    const { exportCollectionsToDir, restoreCollectionsFromDir } = await import('@/lib/backup-restore');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campushub-enc-backup-'));
    const encryptionKey = '0123456789abcdef0123456789abcdef';

    try {
      const sourceClient = {
        listCollections: async () => ['attempts'],
        readCollection: async () => [{ _id: 'attempt-unique-999', quiz: 'quiz-secret-title', student: 'student-secret-42', score: 1 }],
        listIndexes: async () => [
          { key: { _id: 1 }, name: '_id_' },
          { key: { quiz: 1, student: 1 }, name: 'quiz_1_student_1', unique: true },
        ],
      };

      const manifest = await exportCollectionsToDir(sourceClient, tmpDir, undefined, { encryptionKey });
      expect(manifest.encrypted).toBe(true);
      const encFile = path.join(tmpDir, manifest.collections.attempts.file);
      const rawDisk = fs.readFileSync(encFile, 'utf8');
      // Must NOT contain plaintext student/quiz values on disk
      expect(rawDisk).not.toContain('attempt-unique-999');
      expect(rawDisk).not.toContain('quiz-secret-title');
      expect(rawDisk).not.toContain('student-secret-42');

      // Differently written URI pointing to the same production host+db must be rejected
      await expect(
        restoreCollectionsFromDir(
          {
            isCollectionEmpty: async () => true,
            insertCollection: vi.fn(),
            createIndex: vi.fn(),
          },
          tmpDir,
          {
            targetUri: 'mongodb+srv://otheruser:otherpass@prod.cluster.mongodb.net/campushub?retryWrites=true&w=majority',
            primaryUri: 'mongodb+srv://admin:pass@prod.cluster.mongodb.net/campushub/?appName=app',
            encryptionKey,
          }
        )
      ).rejects.toThrow(/primary/i);

      // Restore to separate test target recreates unique index
      const createdIndexes: any[] = [];
      const inserted: any[] = [];
      await restoreCollectionsFromDir(
        {
          isCollectionEmpty: async () => true,
          insertCollection: async (_name, docs) => { inserted.push(...docs); },
          createIndex: async (name, key, opts) => { createdIndexes.push({ name, key, opts }); },
        },
        tmpDir,
        {
          targetUri: 'mongodb+srv://admin:pass@test-restore.cluster.mongodb.net/campushub_test',
          primaryUri: 'mongodb+srv://admin:pass@prod.cluster.mongodb.net/campushub',
          encryptionKey,
        }
      );

      expect(inserted).toHaveLength(1);
      expect(createdIndexes).toEqual([
        {
          name: 'attempts',
          key: { quiz: 1, student: 1 },
          opts: expect.objectContaining({ unique: true, name: 'quiz_1_student_1' }),
        },
      ]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

