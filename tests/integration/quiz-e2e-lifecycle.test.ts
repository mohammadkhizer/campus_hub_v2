import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * End-to-End Quiz Lifecycle Test (in-memory test DB backing real src/ actions):
 * 1. Admin creates & publishes a course
 * 2. Teacher creates a timed, password-protected quiz
 * 3. Student unlocks quiz with password, starts server timer, autosaves, and submits
 * 4. Teacher views finalized attempt on leaderboard & grants extra time / resets if needed
 */

const dbState = {
  users: new Map<string, any>([
    ['admin-1', { _id: 'admin-1', role: 'administrator', email: 'admin@test.edu', firstName: 'A', lastName: 'D', passwordVersion: 0 }],
    ['teacher-1', { _id: 'teacher-1', role: 'teacher', email: 't@test.edu', firstName: 'T', lastName: 'One', passwordVersion: 0 }],
    ['student-1', { _id: 'student-1', role: 'student', email: 's@test.edu', firstName: 'S', lastName: 'One', enrollmentNumber: 'E01', passwordVersion: 0 }],
  ]),
  courses: new Map<string, any>(),
  classrooms: new Map<string, any>(),
  quizzes: new Map<string, any>(),
  attempts: new Map<string, any>(),
};

let activeSessionUserId: string | null = null;
const mockCookiesGet = vi.fn(() => (activeSessionUserId ? { value: 'jwt' } : undefined));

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
vi.mock('@/lib/mail-service', () => ({
  sendEmail: vi.fn(async () => ({ success: true })),
  generateUpdateTemplate: vi.fn(() => '<p>update</p>'),
}));
vi.mock('jsonwebtoken', () => ({
  default: { verify: vi.fn(() => ({ userId: activeSessionUserId, pv: 0 })) },
  verify: vi.fn(() => ({ userId: activeSessionUserId, pv: 0 })),
}));

vi.mock('@/models/User', () => ({
  default: {
    findById: vi.fn((id: string) => ({
      select: () => ({ lean: async () => dbState.users.get(id) || null }),
    })),
  },
}));

vi.mock('@/models/Course', () => ({
  default: {
    create: vi.fn(async (doc: any) => {
      const id = '507f1f77bcf86cd799439011';
      const saved = { _id: id, ...doc };
      dbState.courses.set(id, saved);
      return saved;
    }),
    findById: vi.fn((id: string) => ({
      select: () => ({ lean: async () => dbState.courses.get(id) || null }),
      lean: async () => dbState.courses.get(id) || null,
    })),
  },
}));

vi.mock('@/models/Classroom', () => ({
  default: {
    exists: vi.fn(async ({ courses, students }: any) => {
      for (const cls of dbState.classrooms.values()) {
        if (cls.courses.includes(courses) && cls.students.includes(students)) return true;
      }
      return false;
    }),
    find: vi.fn(() => ({ lean: async () => Array.from(dbState.classrooms.values()) })),
  },
}));

vi.mock('@/models/Quiz', () => ({
  default: {
    create: vi.fn(async (doc: any) => {
      const id = '507f1f77bcf86cd799439022';
      const saved = {
        _id: id,
        ...doc,
        questions: (doc.questions || []).map((q: any, idx: number) => ({
          _id: `q-${idx + 1}`,
          ...q,
        })),
      };
      dbState.quizzes.set(id, saved);
      return saved;
    }),
    findById: vi.fn((id: string) => ({
      select: () => ({ lean: async () => dbState.quizzes.get(id) || null }),
      lean: async () => dbState.quizzes.get(id) || null,
    })),
  },
}));

vi.mock('@/models/Attempt', () => ({
  default: {
    findOne: vi.fn(({ quiz, student, isArchived }: any) => ({
      lean: async () => {
        for (const att of dbState.attempts.values()) {
          if (att.quiz === quiz && att.student === student && (!isArchived || !att.isArchived)) {
            return att;
          }
        }
        return null;
      },
    })),
    create: vi.fn(async (doc: any) => {
      const id = `att-${dbState.attempts.size + 1}`;
      const saved = { _id: id, ...doc };
      dbState.attempts.set(id, saved);
      return saved;
    }),
    findByIdAndUpdate: vi.fn(async (id: string, update: any) => {
      const existing = dbState.attempts.get(id);
      if (!existing) return null;
      const patch = update.$set ? update.$set : update;
      const updated = { ...existing, ...patch };
      dbState.attempts.set(id, updated);
      return updated;
    }),
    findOneAndUpdate: vi.fn(async (filter: any, update: any) => {
      const existing = dbState.attempts.get(filter?._id);
      if (!existing) return null;
      if (filter?.status && existing.status !== filter.status) return null;
      const patch = update.$set ? update.$set : update;
      const updated = { ...existing, ...patch };
      dbState.attempts.set(existing._id, updated);
      return updated;
    }),
    find: vi.fn((query: any) => ({
      lean: async () =>
        Array.from(dbState.attempts.values()).filter((a) => {
          if (query.quiz && a.quiz !== query.quiz) return false;
          if (query.status === 'in_progress' && a.status !== 'in_progress') return false;
          if (query.isArchived?.$ne === true && a.isArchived) return false;
          return true;
        }),
      populate: () => ({
        sort: () => ({
          lean: async () =>
            Array.from(dbState.attempts.values())
              .filter((a) => a.quiz === query.quiz && a.status !== 'in_progress' && !a.isArchived)
              .map((a) => ({ ...a, student: dbState.users.get(a.student) })),
        }),
      }),
    })),
  },
}));

describe('End-to-End Quiz Lifecycle on In-Memory Test DB', () => {
  beforeEach(() => {
    dbState.courses.clear();
    dbState.classrooms.clear();
    dbState.quizzes.clear();
    dbState.attempts.clear();
    activeSessionUserId = null;
  });

  it('completes full course -> quiz -> start -> autosave -> submit -> leaderboard flow', async () => {
    const { createCourse } = await import('@/app/actions/courses');
    const {
      serverSaveQuiz,
      serverGetQuiz,
      serverStartAttempt,
      serverAutosaveAttempt,
      serverSaveAttempt,
      serverGetQuizAttempts,
    } = await import('@/app/actions/quizzes');

    // 1. Admin creates course and assigns student to classroom
    activeSessionUserId = 'admin-1';
    const courseRes = await createCourse({
      title: 'Security 101',
      code: 'SEC101',
      description: 'Application security fundamentals',
      faculty: '507f1f77bcf86cd799439099',
      targetLectures: 5,
      targetAssessments: 1,
      isPublished: true,
    });
    expect(courseRes.success).toBe(true);
    const courseId = courseRes.id!;
    dbState.courses.get(courseId).faculty = 'teacher-1';
    dbState.classrooms.set('cls-1', {
      _id: 'cls-1',
      courses: [courseId],
      students: ['student-1'],
    });

    // 2. Teacher creates a timed, password-protected quiz
    activeSessionUserId = 'teacher-1';
    const saveQuizRes = await serverSaveQuiz({
      courseId,
      title: 'Final Exam',
      description: 'Timed exam',
      timeLimitMinutes: 30,
      password: 'exam-secret',
      published: true,
      questions: [
        {
          type: 'mcq',
          questionText: 'Best cookie flag for JWT?',
          options: ['HttpOnly', 'None'],
          correctAnswer: 'HttpOnly',
          points: 10,
        },
      ],
    });
    expect(saveQuizRes.success).toBe(true);
    const quizId = Array.from(dbState.quizzes.keys())[0];

    // 3. Student loads locked quiz -> unlocks -> starts timer -> autosaves -> submits
    activeSessionUserId = 'student-1';
    const locked = await serverGetQuiz(quizId);
    expect(locked.isLocked).toBe(true);
    expect(locked.questions).toEqual([]);

    const unlocked = await serverGetQuiz(quizId, 'exam-secret');
    expect(unlocked.isLocked).toBe(false);
    expect(unlocked.questions[0].correctAnswer).toBeUndefined();

    const startRes: any = await serverStartAttempt({ quizId, quizPassword: 'exam-secret' });
    expect(startRes.success).toBe(true);
    expect(startRes.data.status).toBe('in_progress');

    const autoRes: any = await serverAutosaveAttempt({
      quizId,
      answers: { 'q-1': 'HttpOnly' },
    });
    expect(autoRes.success).toBe(true);

    const submitRes: any = await serverSaveAttempt({
      quizId,
      studentId: 'student-1',
      answers: { 'q-1': 'HttpOnly' },
    });
    expect(submitRes.success).toBe(true);
    expect(submitRes.data.score).toBe(10);

    // 4. Teacher views finalized attempt on leaderboard
    activeSessionUserId = 'teacher-1';
    const lbRes: any = await serverGetQuizAttempts(quizId);
    expect(lbRes.success).toBe(true);
    expect(lbRes.data).toHaveLength(1);
    expect(lbRes.data[0].score).toBe(10);
  });
});

