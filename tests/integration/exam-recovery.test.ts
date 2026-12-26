import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockCookiesGet = vi.fn();
const mockLoggerSecurity = vi.fn();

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
  checkRateLimit: vi.fn(async () => ({ success: true, limit: 50, remaining: 49, reset: 60 })),
}));
vi.mock('@/lib/idempotency', () => ({
  checkIdempotency: vi.fn(async () => null),
  saveIdempotency: vi.fn(async () => undefined),
}));
vi.mock('@/lib/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    security: (...args: any[]) => mockLoggerSecurity(...args),
  },
}));

let currentMockUser: any = null;
vi.mock('jsonwebtoken', () => ({
  default: { verify: vi.fn(() => ({ userId: currentMockUser._id, pv: 0 })) },
  verify: vi.fn(() => ({ userId: currentMockUser._id, pv: 0 })),
}));

const mockUserFindById = vi.fn();
vi.mock('@/models/User', () => ({
  default: { findById: (...args: any[]) => mockUserFindById(...args) },
}));

const mockQuizFindById = vi.fn();
vi.mock('@/models/Quiz', () => ({
  default: { findById: (...args: any[]) => mockQuizFindById(...args) },
}));

const mockCourseFindById = vi.fn();
vi.mock('@/models/Course', () => ({
  default: { findById: (...args: any[]) => mockCourseFindById(...args) },
}));

vi.mock('@/models/Classroom', () => ({
  default: { exists: vi.fn(async () => true) },
}));

const mockAttemptFind = vi.fn();
const mockAttemptFindOne = vi.fn();
const mockAttemptFindById = vi.fn();
const mockAttemptFindByIdAndUpdate = vi.fn();
const mockAttemptFindByIdAndDelete = vi.fn();

vi.mock('@/models/Attempt', async () => {
  const actual = await vi.importActual<any>('@/models/Attempt');
  const ActualModel = actual.default;
  return {
    default: Object.assign(ActualModel, {
      find: (...args: any[]) => mockAttemptFind(...args),
      findOne: (...args: any[]) => mockAttemptFindOne(...args),
      findById: (...args: any[]) => mockAttemptFindById(...args),
      findByIdAndUpdate: (...args: any[]) => mockAttemptFindByIdAndUpdate(...args),
      findByIdAndDelete: (...args: any[]) => mockAttemptFindByIdAndDelete(...args),
    }),
  };
});

function setSession(user: { id: string; role: string; email?: string }) {
  currentMockUser = {
    _id: user.id,
    role: user.role,
    email: user.email || `${user.role}@test.edu`,
    passwordVersion: 0,
  };
  mockCookiesGet.mockReturnValue({ value: 'mock-jwt' });
  mockUserFindById.mockReturnValue({ select: () => ({ lean: async () => currentMockUser }) });
}

describe('Part A: Exam Recovery (Auto-finalize, Extra Time, Archive Reset, Audit & RBAC)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setSession({ id: 'teacher-1', role: 'teacher', email: 't1@campushub.edu' });
    mockQuizFindById.mockReturnValue({
      select: () => ({ lean: async () => ({ _id: 'quiz-1', course: 'course-1', questions: [] }) }),
      lean: async () => ({
        _id: 'quiz-1',
        course: 'course-1',
        questions: [{ _id: 'q1', type: 'mcq', correctAnswer: 'A', points: 2 }],
      }),
    });
    mockCourseFindById.mockReturnValue({
      select: () => ({ lean: async () => ({ _id: 'course-1', faculty: 'teacher-1' }) }),
    });
  });

  it('1. Finalizes expired in_progress attempts automatically when teacher fetches quiz attempts', async () => {
    const quizzes = await import('@/app/actions/quizzes');
    const expiredDeadline = new Date(Date.now() - 120_000);

    // First find() call checks expired in_progress attempts; second returns finalized attempts
    mockAttemptFind
      .mockReturnValueOnce({
        lean: async () => [
          {
            _id: 'att-expired',
            quiz: 'quiz-1',
            student: 'student-1',
            status: 'in_progress',
            deadline: expiredDeadline,
            extraTimeMinutes: 0,
            answers: { q1: 'A' },
          },
        ],
      })
      .mockReturnValueOnce({
        populate: () => ({
          sort: () => ({
            lean: async () => [
              {
                _id: 'att-expired',
                quiz: 'quiz-1',
                student: { firstName: 'S', lastName: 'One', email: 's@test.edu' },
                score: 2,
                status: 'completed',
                answers: { q1: 'A' },
              },
            ],
          }),
        }),
      });
    mockAttemptFindByIdAndUpdate.mockResolvedValue({});

    const res: any = await quizzes.serverGetQuizAttempts('quiz-1');
    expect(res.success).toBe(true);
    expect(mockAttemptFindByIdAndUpdate).toHaveBeenCalledWith(
      'att-expired',
      expect.objectContaining({ status: 'completed', score: 2 })
    );
    expect(res.data).toHaveLength(1);
  });

  it('2. serverGrantExtraTime grants extra time (reopening auto-finalized attempts), requires reason, logs audit, and blocks other teachers', async () => {
    const quizzes: any = await import('@/app/actions/quizzes');
    expect(typeof quizzes.serverGrantExtraTime).toBe('function');

    // Missing reason -> rejected
    const noReason = await quizzes.serverGrantExtraTime({
      quizId: 'quiz-1',
      studentId: 'student-1',
      extraMinutes: 15,
      reason: '',
    });
    expect(noReason.success).toBe(false);

    // Other teacher -> FORBIDDEN
    setSession({ id: 'teacher-2', role: 'teacher' });
    const wrongTeacher = await quizzes.serverGrantExtraTime({
      quizId: 'quiz-1',
      studentId: 'student-1',
      extraMinutes: 15,
      reason: 'Server outage during exam',
    });
    expect(wrongTeacher.success).toBe(false);
    expect(wrongTeacher.code).toBe('FORBIDDEN');

    // Owning teacher grants +15m to an auto-finalized attempt whose deadline just passed 2m ago -> reopens it
    setSession({ id: 'teacher-1', role: 'teacher', email: 't1@campushub.edu' });
    const recentlyExpired = new Date(Date.now() - 120_000);
    mockAttemptFind.mockReturnValue({
      lean: async () => [
        {
          _id: 'att-1',
          quiz: 'quiz-1',
          student: 'student-1',
          status: 'completed',
          deadline: recentlyExpired,
          extraTimeMinutes: 0,
        },
      ],
    });
    mockAttemptFindByIdAndUpdate.mockResolvedValue({});

    const okRes = await quizzes.serverGrantExtraTime({
      quizId: 'quiz-1',
      studentId: 'student-1',
      extraMinutes: 15,
      reason: 'Outage recovery extension',
    });
    expect(okRes.success).toBe(true);
    expect(mockAttemptFindByIdAndUpdate).toHaveBeenCalledWith(
      'att-1',
      expect.objectContaining({
        $set: expect.objectContaining({
          extraTimeMinutes: 15,
          status: 'in_progress',
        }),
      })
    );
    expect(mockLoggerSecurity).toHaveBeenCalledWith(
      expect.stringMatching(/extra time/i),
      expect.objectContaining({
        actorId: 'teacher-1',
        reason: 'Outage recovery extension',
        oldExtraTimeMinutes: 0,
        newExtraTimeMinutes: 15,
      })
    );
  });

  it('3. serverResetAttempt archives old attempt (never deletes), keeps partial unique index, requires reason, and logs audit', async () => {
    const AttemptModel = (await import('@/models/Attempt')).default;
    const indexes = AttemptModel.schema.indexes();
    const hasPartialUnique = indexes.some(
      ([fields, opts]: [Record<string, any>, Record<string, any>]) =>
        fields.quiz === 1 &&
        fields.student === 1 &&
        opts?.unique === true &&
        opts?.partialFilterExpression?.isArchived === false
    );
    expect(hasPartialUnique).toBe(true);

    const quizzes: any = await import('@/app/actions/quizzes');
    expect(typeof quizzes.serverResetAttempt).toBe('function');

    mockAttemptFindById.mockReturnValue({
      lean: async () => ({
        _id: 'att-old',
        quiz: 'quiz-1',
        student: 'student-1',
        status: 'disqualified',
        isArchived: false,
      }),
    });
    mockAttemptFindByIdAndUpdate.mockResolvedValue({});

    const res = await quizzes.serverResetAttempt({
      attemptId: 'att-old',
      reason: 'Browser crashed during outage',
    });
    expect(res.success).toBe(true);
    expect(mockAttemptFindByIdAndDelete).not.toHaveBeenCalled();
    expect(mockAttemptFindByIdAndUpdate).toHaveBeenCalledWith(
      'att-old',
      expect.objectContaining({
        isArchived: true,
        archivedBy: 'teacher-1',
        archiveReason: 'Browser crashed during outage',
      })
    );
    expect(mockLoggerSecurity).toHaveBeenCalledWith(
      expect.stringMatching(/reset/i),
      expect.objectContaining({
        actorId: 'teacher-1',
        reason: 'Browser crashed during outage',
        oldArchived: false,
        newArchived: true,
      })
    );
  });
});

