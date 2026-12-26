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

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}));

vi.mock('@/lib/mongoose', () => ({
  default: vi.fn(async () => ({})),
  isUsingBackup: vi.fn(() => false),
}));

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: vi.fn(async () => ({ success: true, limit: 100, remaining: 99, reset: 60 })),
}));

vi.mock('@/lib/idempotency', () => ({
  checkIdempotency: vi.fn(async () => null),
  saveIdempotency: vi.fn(async () => undefined),
}));

const mockLoggerInfo = vi.fn();
const mockLoggerWarn = vi.fn();
const mockLoggerError = vi.fn();
const mockLoggerSecurity = vi.fn();

vi.mock('@/lib/logger', () => ({
  logger: {
    info: (...args: any[]) => mockLoggerInfo(...args),
    warn: (...args: any[]) => mockLoggerWarn(...args),
    error: (...args: any[]) => mockLoggerError(...args),
    security: (...args: any[]) => mockLoggerSecurity(...args),
  },
}));

const mockSendEmail = vi.fn(async () => ({ success: true }));
vi.mock('@/lib/mail-service', () => ({
  sendEmail: (...args: any[]) => mockSendEmail(...args),
}));

let currentMockUser: any = null;

vi.mock('jsonwebtoken', () => ({
  default: {
    sign: vi.fn(() => 'mock-jwt'),
    verify: vi.fn(() => {
      if (!currentMockUser) throw new Error('Invalid token');
      return { userId: currentMockUser._id, pv: 0 };
    }),
  },
  sign: vi.fn(() => 'mock-jwt'),
  verify: vi.fn(() => {
    if (!currentMockUser) throw new Error('Invalid token');
    return { userId: currentMockUser._id, pv: 0 };
  }),
}));

const mockUserFindById = vi.fn();
vi.mock('@/models/User', () => ({
  default: {
    findById: (...args: any[]) => mockUserFindById(...args),
  },
}));

const mockComplaintCreate = vi.fn(async (doc: any) => ({ _id: 'comp-1', ...doc }));
vi.mock('@/models/Complaint', () => ({
  default: {
    create: (...args: any[]) => mockComplaintCreate(...args),
    find: vi.fn(() => ({ sort: () => ({ lean: async () => [] }) })),
  },
}));

const mockQuizFindById = vi.fn();
vi.mock('@/models/Quiz', () => ({
  default: {
    findById: (...args: any[]) => mockQuizFindById(...args),
  },
}));

const mockCourseFindById = vi.fn();
vi.mock('@/models/Course', () => ({
  default: {
    findById: (...args: any[]) => mockCourseFindById(...args),
  },
}));

const mockClassroomExists = vi.fn();
const mockClassroomFindById = vi.fn();
const mockClassroomFindByIdAndUpdate = vi.fn();
const mockClassroomCreate = vi.fn();
const mockClassroomFindByIdAndDelete = vi.fn();
vi.mock('@/models/Classroom', () => ({
  default: {
    exists: (...args: any[]) => mockClassroomExists(...args),
    findById: (...args: any[]) => mockClassroomFindById(...args),
    findByIdAndUpdate: (...args: any[]) => mockClassroomFindByIdAndUpdate(...args),
    create: (...args: any[]) => mockClassroomCreate(...args),
    findByIdAndDelete: (...args: any[]) => mockClassroomFindByIdAndDelete(...args),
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

const mockPlacementFindOneAndUpdate = vi.fn();
vi.mock('@/models/PlacementProfile', () => ({
  default: {
    findOneAndUpdate: (...args: any[]) => mockPlacementFindOneAndUpdate(...args),
  },
}));

function setSession(user: { id: string; role: string; firstName?: string; lastName?: string; email?: string } | null) {
  if (!user) {
    currentMockUser = null;
    mockCookiesGet.mockReturnValue(undefined);
    mockUserFindById.mockReturnValue({ select: () => ({ lean: async () => null }) });
    return;
  }
  currentMockUser = {
    _id: user.id,
    role: user.role,
    firstName: user.firstName || 'SecretName',
    lastName: user.lastName || 'SecretLast',
    email: user.email || `${user.role}@test.edu`,
    passwordVersion: 0,
  };
  mockCookiesGet.mockReturnValue({ value: 'mock-jwt' });
  mockUserFindById.mockReturnValue({
    select: () => ({ lean: async () => currentMockUser }),
  });
}

describe('Phase 1.5 Security Tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setSession(null);
  });

  it('1. Hides student identity in complaint emails when isAnonymous or anti-ragging is set', async () => {
    const { submitComplaintAction } = await import('@/app/actions/complaints');
    setSession({ id: 'student-secret-99', role: 'student', firstName: 'Alice', lastName: 'Secret' });

    const res = await submitComplaintAction({
      subject: 'Urgent ragging incident in hostel',
      category: 'anti-ragging',
      severity: 'critical',
      description: 'Detailed description of the incident exceeding twenty characters.',
      isAnonymous: true,
    });

    expect(res.success).toBe(true);
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    const emailArg = (mockSendEmail.mock.calls as any[][])[0]?.[0];
    expect(emailArg.html).not.toContain('Alice');
    expect(emailArg.html).not.toContain('Secret');
    expect(emailArg.html).not.toContain('student-secret-99');
  });

  it('2. Verifies quiz password on the server before releasing questions and before saving attempt', async () => {
    const { serverGetQuiz, serverSaveAttempt } = await import('@/app/actions/quizzes');
    setSession({ id: 'student-1', role: 'student' });

    const lockedQuiz = {
      _id: 'quiz-locked',
      course: 'course-1',
      title: 'Protected Quiz',
      isPublished: true,
      password: 'top-secret-password',
      questions: [
        { _id: 'q1', type: 'mcq', questionText: 'Secret Question?', options: ['A', 'B'], correctAnswer: 'A', points: 1 },
      ],
    };

    mockQuizFindById.mockReturnValue({ lean: async () => lockedQuiz });
    mockCourseFindById.mockReturnValue({
      select: () => ({ lean: async () => ({ _id: 'course-1', isPublished: true }) }),
      lean: async () => ({ _id: 'course-1', isPublished: true }),
    });
    mockClassroomExists.mockResolvedValue(true);

    // Without password: questions must NOT be released
    const withoutPw: any = await serverGetQuiz('quiz-locked');
    expect(withoutPw).not.toBeNull();
    expect(withoutPw.isLocked).toBe(true);
    expect(withoutPw.questions).toEqual([]);

    // With wrong password: questions must NOT be released
    const wrongPw: any = await serverGetQuiz('quiz-locked', 'wrong');
    expect(wrongPw.isLocked).toBe(true);
    expect(wrongPw.questions).toEqual([]);

    // With right password: questions ARE released (still without correctAnswer)
    const rightPw: any = await serverGetQuiz('quiz-locked', 'top-secret-password');
    expect(rightPw.isLocked).toBe(false);
    expect(rightPw.questions).toHaveLength(1);
    expect(rightPw.questions[0].correctAnswer).toBeUndefined();

    // Saving attempt without/with wrong quizPassword must fail
    mockAttemptFindOne.mockReturnValue({ lean: async () => null });
    const badSubmit: any = await serverSaveAttempt({
      quizId: 'quiz-locked',
      studentId: 'student-1',
      answers: { q1: 'A' },
      quizPassword: 'wrong',
    });
    expect(badSubmit.success).toBe(false);
    expect(mockAttemptCreate).not.toHaveBeenCalled();
  });

  it('3. Restricts classroom create/update/student/course mutations to administrator and superadmin', async () => {
    const classrooms = await import('@/app/actions/classrooms');
    setSession({ id: 'teacher-1', role: 'teacher' });

    mockClassroomFindById.mockReturnValue({ lean: async () => ({ _id: 'cls-1' }) });

    const saveRes: any = await classrooms.saveClassroom({ id: 'cls-1', studentIds: ['s1'], courseIds: ['c1'] });
    expect(saveRes.error).toMatch(/unauthorized|forbidden|administrator/i);
    expect(mockClassroomFindByIdAndUpdate).not.toHaveBeenCalled();

    const addRes: any = await classrooms.addStudentToClassroom('cls-1', 's1');
    expect(addRes.error).toMatch(/unauthorized|forbidden|administrator/i);

    const remRes: any = await classrooms.removeStudentFromClassroom('cls-1', 's1');
    expect(remRes.error).toMatch(/unauthorized|forbidden|administrator/i);

    const assignRes: any = await classrooms.assignCoursesToClassroom('cls-1', ['c1']);
    expect(assignRes.error).toMatch(/unauthorized|forbidden|administrator/i);
  });

  it('4. updatePlacementProfileAction enforces strict Zod schema and blocks tampering with academicMetrics.isVerified', async () => {
    const { updatePlacementProfileAction } = await import('@/app/actions/placements');
    setSession({ id: 'student-1', role: 'student' });

    // Invalid types or forged privileged fields must be rejected
    const badRes: any = await updatePlacementProfileAction({
      academicMetrics: {
        currentCGPA: 15, // > 10 invalid
        isVerified: true,
      },
      student: 'other-student-id',
    });

    expect(badRes.success).toBe(false);
    expect(mockPlacementFindOneAndUpdate).not.toHaveBeenCalled();
  });
});

