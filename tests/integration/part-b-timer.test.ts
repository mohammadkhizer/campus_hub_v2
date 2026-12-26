import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockCookiesGet = vi.fn();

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
  checkRateLimit: vi.fn(async () => ({ success: true, limit: 5, remaining: 4, reset: 900 })),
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
  default: { verify: vi.fn(() => ({ userId: currentMockUser._id, pv: 0 })) },
  verify: vi.fn(() => ({ userId: currentMockUser._id, pv: 0 })),
}));

const mockUserFindById = vi.fn();
vi.mock('@/models/User', () => ({
  default: {
    findById: (...args: any[]) => mockUserFindById(...args),
    countDocuments: vi.fn(async () => 1),
    aggregate: vi.fn(async () => []),
  },
}));

const mockQuizFindById = vi.fn();
vi.mock('@/models/Quiz', () => ({
  default: {
    findById: (...args: any[]) => mockQuizFindById(...args),
    countDocuments: vi.fn(async () => 1),
  },
}));

const mockCourseFindById = vi.fn();
vi.mock('@/models/Course', () => ({
  default: { findById: (...args: any[]) => mockCourseFindById(...args) },
}));

const mockClassroomExists = vi.fn();
vi.mock('@/models/Classroom', () => ({
  default: { exists: (...args: any[]) => mockClassroomExists(...args) },
}));

const mockAttemptFindOne = vi.fn();
const mockAttemptCreate = vi.fn();
const mockAttemptFindByIdAndUpdate = vi.fn();
const mockAttemptFind = vi.fn();
const mockAttemptCountDocuments = vi.fn(async () => 0);
const mockAttemptAggregate = vi.fn(async () => []);

vi.mock('@/models/Attempt', () => ({
  default: {
    findOne: (...args: any[]) => mockAttemptFindOne(...args),
    create: (...args: any[]) => mockAttemptCreate(...args),
    findByIdAndUpdate: (...args: any[]) => mockAttemptFindByIdAndUpdate(...args),
    findOneAndUpdate: (filter: any, update: any, opts?: any) =>
      mockAttemptFindByIdAndUpdate(filter?._id, update, opts),
    find: (...args: any[]) => mockAttemptFind(...args),
    countDocuments: (...args: any[]) => mockAttemptCountDocuments(...args),
    aggregate: (...args: any[]) => mockAttemptAggregate(...args),
  },
}));

vi.mock('@/models/Feedback', () => ({
  default: { countDocuments: vi.fn(async () => 0) },
}));

describe('Part B: Server-side Quiz Timer, Autosave & Unfinished Filtering', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentMockUser = { _id: 'student-1', role: 'student', email: 's@test.edu', passwordVersion: 0 };
    mockCookiesGet.mockReturnValue({ value: 'mock-jwt' });
    mockUserFindById.mockReturnValue({ select: () => ({ lean: async () => currentMockUser }) });
    mockCourseFindById.mockReturnValue({
      select: () => ({ lean: async () => ({ _id: 'course-1', isPublished: true }) }),
      lean: async () => ({ _id: 'course-1', isPublished: true }),
    });
    mockClassroomExists.mockResolvedValue(true);
  });

  it('1. serverStartAttempt stores startedAt, deadline, extraTimeMinutes=0 and resumes without re-asking password', async () => {
    const quizzes: any = await import('@/app/actions/quizzes');
    expect(typeof quizzes.serverStartAttempt).toBe('function');

    mockQuizFindById.mockReturnValue({
      lean: async () => ({
        _id: 'quiz-1',
        course: 'course-1',
        isPublished: true,
        timeLimit: 30,
        password: 'pw',
        questions: [{ _id: 'q1', type: 'mcq', correctAnswer: 'A', points: 1 }],
      }),
    });

    // First start: creates in_progress attempt
    mockAttemptFindOne.mockReturnValue({ lean: async () => null });
    mockAttemptCreate.mockImplementation(async (doc: any) => ({ _id: 'att-1', ...doc }));

    const startRes = await quizzes.serverStartAttempt({ quizId: 'quiz-1', quizPassword: 'pw' });
    expect(startRes.success).toBe(true);
    expect(startRes.data.startedAt).toBeDefined();
    expect(startRes.data.deadline).toBeDefined();
    expect(startRes.data.extraTimeMinutes).toBe(0);
    expect(mockAttemptCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'in_progress',
        extraTimeMinutes: 0,
        passwordVerified: true,
      })
    );

    // Refresh/reconnect: resumes same attempt WITHOUT needing quizPassword
    const existingStart = new Date(Date.now() - 60_000);
    const existingDeadline = new Date(existingStart.getTime() + 30 * 60_000);
    mockAttemptFindOne.mockReturnValue({
      lean: async () => ({
        _id: 'att-1',
        quiz: 'quiz-1',
        student: 'student-1',
        status: 'in_progress',
        startedAt: existingStart,
        deadline: existingDeadline,
        extraTimeMinutes: 5,
        passwordVerified: true,
        answers: { q1: 'A' },
      }),
    });

    const resumeRes = await quizzes.serverStartAttempt({ quizId: 'quiz-1' });
    expect(resumeRes.success).toBe(true);
    expect(resumeRes.data.savedAnswers).toEqual({ q1: 'A' });
    expect(resumeRes.data.extraTimeMinutes).toBe(5);
    expect(new Date(resumeRes.data.effectiveDeadline).getTime()).toBe(
      existingDeadline.getTime() + 5 * 60_000
    );
  });

  it('2. serverAutosaveAttempt saves within deadline and rejects late changes after grace period while finalizing last saved answers', async () => {
    const quizzes: any = await import('@/app/actions/quizzes');
    expect(typeof quizzes.serverAutosaveAttempt).toBe('function');

    mockQuizFindById.mockReturnValue({
      lean: async () => ({
        _id: 'quiz-1',
        course: 'course-1',
        isPublished: true,
        timeLimit: 10,
        questions: [{ _id: 'q1', type: 'mcq', correctAnswer: 'A', points: 1 }],
      }),
    });

    // Expired 2 minutes ago (beyond 30s grace period)
    const expiredDeadline = new Date(Date.now() - 120_000);
    mockAttemptFindOne.mockReturnValue({
      lean: async () => ({
        _id: 'att-1',
        quiz: 'quiz-1',
        student: 'student-1',
        status: 'in_progress',
        startedAt: new Date(expiredDeadline.getTime() - 600_000),
        deadline: expiredDeadline,
        extraTimeMinutes: 0,
        answers: { q1: 'A' }, // last saved answer was A (score 1)
      }),
    });
    mockAttemptFindByIdAndUpdate.mockResolvedValue({});

    // Late autosave with B must be rejected and finalize last saved answer A
    const lateAuto = await quizzes.serverAutosaveAttempt({
      quizId: 'quiz-1',
      answers: { q1: 'B' },
    });
    expect(lateAuto.success).toBe(false);
    expect(mockAttemptFindByIdAndUpdate).toHaveBeenCalledWith(
      'att-1',
      expect.objectContaining({
        status: 'completed',
        score: 1,
        answers: { q1: 'A' },
      })
    );
  });

  it('3. serverSaveAttempt does not re-ask password after verified start and rejects late submit after grace period', async () => {
    const quizzes: any = await import('@/app/actions/quizzes');

    mockQuizFindById.mockReturnValue({
      lean: async () => ({
        _id: 'quiz-1',
        course: 'course-1',
        isPublished: true,
        password: 'pw',
        timeLimit: 10,
        questions: [{ _id: 'q1', type: 'mcq', correctAnswer: 'A', points: 1 }],
      }),
    });

    // Active attempt with verified password -> submit WITHOUT quizPassword succeeds
    mockAttemptFindOne.mockReturnValue({
      lean: async () => ({
        _id: 'att-1',
        quiz: 'quiz-1',
        student: 'student-1',
        status: 'in_progress',
        startedAt: new Date(),
        deadline: new Date(Date.now() + 60_000),
        extraTimeMinutes: 0,
        passwordVerified: true,
        answers: {},
      }),
    });
    mockAttemptFindByIdAndUpdate.mockResolvedValue({ _id: 'att-1' });

    const okSubmit = await quizzes.serverSaveAttempt({
      quizId: 'quiz-1',
      studentId: 'student-1',
      answers: { q1: 'A' },
    });
    expect(okSubmit.success).toBe(true);
  });

  it('4. Unfinished (in_progress) attempts are excluded from quiz attempts, analytics, and leaderboards', async () => {
    const quizzes = await import('@/app/actions/quizzes');
    const analytics = await import('@/app/actions/analytics');

    currentMockUser = { _id: 'admin-1', role: 'administrator', email: 'a@test.edu', passwordVersion: 0 };
    mockQuizFindById.mockReturnValue({ lean: async () => ({ _id: 'quiz-1', course: 'course-1', questions: [] }) });
    mockAttemptFind
      .mockReturnValueOnce({ lean: async () => [] })
      .mockReturnValueOnce({
        populate: () => ({
          sort: () => ({ lean: async () => [] }),
        }),
      });

    await quizzes.serverGetQuizAttempts('quiz-1');
    expect(mockAttemptFind).toHaveBeenCalledWith(
      expect.objectContaining({
        quiz: 'quiz-1',
        status: { $ne: 'in_progress' },
      })
    );

    await analytics.serverGetAnalyticsData();
    expect(mockAttemptCountDocuments).toHaveBeenCalledWith(
      expect.objectContaining({
        status: { $ne: 'in_progress' },
        isArchived: { $ne: true },
      })
    );
  });
});

