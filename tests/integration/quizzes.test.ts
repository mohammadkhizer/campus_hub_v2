import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockCookiesGet = vi.fn();
vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => ({ set: vi.fn(), get: mockCookiesGet, delete: vi.fn() })),
  headers: vi.fn(async () => new Map()),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/mongoose', () => ({ default: vi.fn(async () => ({})) }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: vi.fn(async () => ({ success: true, limit: 50, remaining: 49, reset: 60 })),
}));
vi.mock('@/lib/idempotency', () => ({
  checkIdempotency: vi.fn(async () => null),
  saveIdempotency: vi.fn(async () => undefined),
}));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), security: vi.fn() },
}));

let currentUser: any = null;
vi.mock('jsonwebtoken', () => ({
  default: { verify: vi.fn(() => ({ userId: currentUser._id, pv: 0 })) },
  verify: vi.fn(() => ({ userId: currentUser._id, pv: 0 })),
}));
vi.mock('@/models/User', () => ({
  default: { findById: vi.fn(() => ({ select: () => ({ lean: async () => currentUser }) })) },
}));

vi.mock('@/models/Course', () => ({
  default: {
    findById: vi.fn(() => ({
      select: () => ({ lean: async () => ({ _id: 'c1', isPublished: true, faculty: 'teacher-1' }) }),
      lean: async () => ({ _id: 'c1', isPublished: true, faculty: 'teacher-1' }),
    })),
  },
}));
vi.mock('@/models/Classroom', () => ({
  default: { exists: vi.fn(async () => true) },
}));
vi.mock('@/models/Quiz', () => ({
  default: {
    findById: vi.fn(() => ({
      lean: async () => ({
        _id: 'quiz-1',
        course: 'c1',
        title: 'Unit Quiz',
        isPublished: true,
        questions: [
          { _id: 'q1', type: 'mcq', options: ['A', 'B'], correctAnswer: 'A', points: 2 },
          { _id: 'q2', type: 'fill-in-the-blanks', correctAnswer: 'Paris', points: 3 },
        ],
      }),
    })),
  },
}));

const mockAttemptFindOne = vi.fn();
const mockAttemptCreate = vi.fn();
vi.mock('@/models/Attempt', () => ({
  default: {
    findOne: (...args: any[]) => mockAttemptFindOne(...args),
    create: (...args: any[]) => mockAttemptCreate(...args),
  },
}));

describe('Quizzes Server-Side Scoring (Real src/ imports)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentUser = { _id: 'student-1', role: 'student', email: 's@test.edu', passwordVersion: 0 };
    mockCookiesGet.mockReturnValue({ value: 'jwt' });
  });

  it('calculates objective scores on the server (ignoring case/whitespace) and ignores client score', async () => {
    const { serverSaveAttempt } = await import('@/app/actions/quizzes');
    mockAttemptFindOne.mockReturnValue({ lean: async () => null });
    mockAttemptCreate.mockImplementation(async (doc: any) => ({ _id: 'att-1', ...doc }));

    const res: any = await serverSaveAttempt({
      quizId: 'quiz-1',
      studentId: 'student-1',
      answers: { q1: ' a ', q2: 'paris' },
      score: 999, // client-supplied score must be ignored
    });

    expect(res.success).toBe(true);
    expect(res.data.score).toBe(5);
    expect(mockAttemptCreate).toHaveBeenCalledWith(
      expect.objectContaining({ score: 5, status: 'completed' })
    );
  });
});
