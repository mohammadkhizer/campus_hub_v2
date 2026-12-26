import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock Next.js server primitives and DB connection so we test real src/ action logic in-memory
const mockCookiesSet = vi.fn();
const mockCookiesGet = vi.fn();
const mockCookiesDelete = vi.fn();

vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => ({
    set: mockCookiesSet,
    get: mockCookiesGet,
    delete: mockCookiesDelete,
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

vi.mock('@/lib/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    security: vi.fn(),
  },
}));

vi.mock('@/ai/flows/generate-quiz-questions', () => ({
  generateQuizQuestions: vi.fn(async () => ({ questions: [] })),
}));

vi.mock('cloudinary', () => ({
  v2: {
    config: vi.fn(),
    uploader: {
      upload: vi.fn(async () => ({
        secure_url: 'https://res.cloudinary.com/demo/image/upload/test.png',
        public_id: 'test',
        resource_type: 'image',
        format: 'png',
      })),
    },
  },
}));

// Shared mutable session state for getSessionAction / jwt
let currentMockUser: any = null;

vi.mock('jsonwebtoken', () => ({
  default: {
    sign: vi.fn(() => 'mock-jwt-token'),
    verify: vi.fn(() => {
      if (!currentMockUser) throw new Error('Invalid token');
      return { userId: currentMockUser._id, pv: currentMockUser.passwordVersion ?? 0 };
    }),
  },
  sign: vi.fn(() => 'mock-jwt-token'),
  verify: vi.fn(() => {
    if (!currentMockUser) throw new Error('Invalid token');
    return { userId: currentMockUser._id, pv: currentMockUser.passwordVersion ?? 0 };
  }),
}));

vi.mock('bcryptjs', () => ({
  default: {
    hash: vi.fn(async (pw: string) => `hashed:${pw}`),
    compare: vi.fn(async () => true),
  },
  hash: vi.fn(async (pw: string) => `hashed:${pw}`),
  compare: vi.fn(async () => true),
}));

// Mock Mongoose models with controllable in-memory spies
const mockUserCreate = vi.fn();
const mockUserFindOne = vi.fn();
const mockUserFindById = vi.fn();
const mockUserFindByIdAndUpdate = vi.fn();

vi.mock('@/models/User', () => ({
  default: {
    create: (...args: any[]) => mockUserCreate(...args),
    findOne: (...args: any[]) => mockUserFindOne(...args),
    findById: (...args: any[]) => mockUserFindById(...args),
    findByIdAndUpdate: (...args: any[]) => mockUserFindByIdAndUpdate(...args),
    countDocuments: vi.fn(async () => 0),
    aggregate: vi.fn(async () => []),
  },
}));

const mockQuizFind = vi.fn();
const mockQuizFindById = vi.fn();
const mockQuizFindByIdAndUpdate = vi.fn();
const mockQuizFindByIdAndDelete = vi.fn();
const mockQuizCreate = vi.fn();

vi.mock('@/models/Quiz', () => ({
  default: {
    find: (...args: any[]) => mockQuizFind(...args),
    findById: (...args: any[]) => mockQuizFindById(...args),
    findByIdAndUpdate: (...args: any[]) => mockQuizFindByIdAndUpdate(...args),
    findByIdAndDelete: (...args: any[]) => mockQuizFindByIdAndDelete(...args),
    create: (...args: any[]) => mockQuizCreate(...args),
    countDocuments: vi.fn(async () => 0),
  },
}));

const mockAttemptCreate = vi.fn();
const mockAttemptFindOne = vi.fn();
const mockAttemptFind = vi.fn();
const mockAttemptFindById = vi.fn();
const mockAttemptFindByIdAndDelete = vi.fn();
const mockAttemptFindByIdAndUpdate = vi.fn();

vi.mock('@/models/Attempt', async () => {
  const actual = await vi.importActual<any>('@/models/Attempt');
  const ActualModel = actual.default;
  return {
    default: Object.assign(ActualModel, {
      create: (...args: any[]) => mockAttemptCreate(...args),
      findOne: (...args: any[]) => mockAttemptFindOne(...args),
      find: (...args: any[]) => mockAttemptFind(...args),
      findById: (...args: any[]) => mockAttemptFindById(...args),
      findByIdAndDelete: (...args: any[]) => mockAttemptFindByIdAndDelete(...args),
      findByIdAndUpdate: (...args: any[]) => mockAttemptFindByIdAndUpdate(...args),
      countDocuments: vi.fn(async () => 0),
      aggregate: vi.fn(async () => []),
    }),
  };
});

const mockCourseFindById = vi.fn();
const mockCourseFindByIdAndUpdate = vi.fn();
vi.mock('@/models/Course', () => ({
  default: {
    find: vi.fn(() => ({ sort: () => ({ lean: async () => [] }) })),
    findById: (...args: any[]) => mockCourseFindById(...args),
    findByIdAndUpdate: (...args: any[]) => mockCourseFindByIdAndUpdate(...args),
  },
}));

const mockClassroomExists = vi.fn();
const mockClassroomFind = vi.fn();
const mockClassroomFindById = vi.fn();
const mockClassroomFindByIdAndUpdate = vi.fn();
vi.mock('@/models/Classroom', () => ({
  default: {
    exists: (...args: any[]) => mockClassroomExists(...args),
    find: (...args: any[]) => mockClassroomFind(...args),
    findById: (...args: any[]) => mockClassroomFindById(...args),
    findByIdAndUpdate: (...args: any[]) => mockClassroomFindByIdAndUpdate(...args),
  },
}));

vi.mock('@/models/Note', () => ({ default: { find: vi.fn(() => ({ lean: async () => [] })) } }));
vi.mock('@/models/Assignment', () => ({
  default: {
    find: vi.fn(() => ({ lean: async () => [] })),
    findById: vi.fn(() => ({ lean: async () => null })),
  },
}));
vi.mock('@/models/Announcement', () => ({ default: { find: vi.fn(() => ({ sort: () => ({ lean: async () => [] }) })) } }));
vi.mock('@/models/Submission', () => ({
  default: {
    find: vi.fn(() => ({ sort: () => ({ lean: async () => [] }) })),
    findById: vi.fn(() => ({ lean: async () => null })),
    findByIdAndUpdate: vi.fn(async () => ({})),
    create: vi.fn(async () => ({})),
  },
}));
vi.mock('@/models/Enrollment', () => ({
  default: {
    findOne: vi.fn(async () => null),
    find: vi.fn(() => ({ lean: async () => [] })),
    create: vi.fn(async () => ({})),
  },
}));

const mockFeedbackCreate = vi.fn();
const mockFeedbackFind = vi.fn();
const mockFeedbackFindByIdAndUpdate = vi.fn();
const mockFeedbackFindByIdAndDelete = vi.fn();
vi.mock('@/models/Feedback', () => ({
  default: {
    create: (...args: any[]) => mockFeedbackCreate(...args),
    find: (...args: any[]) => mockFeedbackFind(...args),
    findByIdAndUpdate: (...args: any[]) => mockFeedbackFindByIdAndUpdate(...args),
    findByIdAndDelete: (...args: any[]) => mockFeedbackFindByIdAndDelete(...args),
    countDocuments: vi.fn(async () => 0),
  },
}));

function setSession(user: { id: string; role: string; email?: string; firstName?: string; lastName?: string } | null) {
  if (!user) {
    currentMockUser = null;
    mockCookiesGet.mockReturnValue(undefined);
    mockUserFindById.mockReturnValue({ select: () => ({ lean: async () => null }) });
    return;
  }
  currentMockUser = {
    _id: user.id,
    role: user.role,
    email: user.email || `${user.role}@test.edu`,
    firstName: user.firstName || 'Test',
    lastName: user.lastName || 'User',
    passwordVersion: 0,
  };
  mockCookiesGet.mockReturnValue({ value: 'mock-jwt-token' });
  mockUserFindById.mockReturnValue({
    select: () => ({
      lean: async () => currentMockUser,
    }),
  });
}

describe('Phase 1 P0 Security Tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setSession(null);
  });

  it('P0-1: signupAction forces role="student" even when role="superadmin" is submitted', async () => {
    const { signupAction } = await import('@/app/actions/auth');
    mockUserFindOne.mockResolvedValue(null);
    mockUserCreate.mockImplementation(async (doc: any) => ({ _id: 'new-user-1', ...doc }));

    const fd = new FormData();
    fd.set('email', 'attacker@test.edu');
    fd.set('password', 'Password123!');
    fd.set('firstName', 'Evil');
    fd.set('lastName', 'Hacker');
    fd.set('role', 'superadmin');

    const res = await signupAction(fd);
    expect(res).toEqual({ success: true });
    expect(mockUserCreate).toHaveBeenCalledTimes(1);
    expect(mockUserCreate.mock.calls[0][0].role).toBe('student');
  });

  it('P0-2: unauthenticated calls to protected actions return UNAUTHORIZED', async () => {
    const quizzes = await import('@/app/actions/quizzes');
    const feedback = await import('@/app/actions/feedback');
    const analytics = await import('@/app/actions/analytics');
    const ai = await import('@/app/actions/ai');
    const upload = await import('@/app/actions/upload');

    setSession(null);

    const delQuizRes: any = await quizzes.serverDeleteQuiz('quiz-1');
    expect(delQuizRes.success).toBe(false);
    expect(delQuizRes.code).toBe('UNAUTHORIZED');
    expect(mockQuizFindByIdAndDelete).not.toHaveBeenCalled();

    const getAttemptsRes: any = await quizzes.serverGetAttempts('student-1');
    expect(getAttemptsRes.success).toBe(false);
    expect(getAttemptsRes.code).toBe('UNAUTHORIZED');

    const getAllAttemptsRes: any = await quizzes.serverGetAllAttempts();
    expect(getAllAttemptsRes.success).toBe(false);
    expect(getAllAttemptsRes.code).toBe('UNAUTHORIZED');

    const getFeedbacksRes: any = await feedback.serverGetFeedbacks();
    expect(getFeedbacksRes.success).toBe(false);
    expect(getFeedbacksRes.code).toBe('UNAUTHORIZED');

    const delFeedbackRes: any = await feedback.serverDeleteFeedback('fb-1');
    expect(delFeedbackRes.success).toBe(false);
    expect(delFeedbackRes.code).toBe('UNAUTHORIZED');

    const analyticsRes: any = await analytics.serverGetAnalyticsData();
    expect(analyticsRes.success).toBe(false);
    expect(analyticsRes.code).toBe('UNAUTHORIZED');

    const aiRes: any = await ai.generateQuizQuestionsAction({
      contextText: 'Test context',
      topicKeywords: ['math'],
      numQuestions: 2,
      difficulty: 'easy',
    });
    expect(aiRes.success).toBe(false);
    expect(aiRes.code).toBe('UNAUTHORIZED');

    const fd = new FormData();
    const uploadRes: any = await upload.uploadFileToCloudinary(fd);
    expect(uploadRes.success).toBe(false);
    expect(uploadRes.code).toBe('UNAUTHORIZED');
  });

  it('P0-3: Student A cannot read Student B attempts, and Teacher A cannot delete Teacher B quiz', async () => {
    const quizzes = await import('@/app/actions/quizzes');

    // Student A trying to read Student B's attempts
    setSession({ id: 'student-a', role: 'student' });
    const attemptsRes: any = await quizzes.serverGetAttempts('student-b');
    expect(attemptsRes.success).toBe(false);
    expect(attemptsRes.code).toBe('FORBIDDEN');

    // Student A trying to read Student B's specific attempt
    mockAttemptFindById.mockReturnValue({
      populate: () => ({
        lean: async () => ({ _id: 'att-1', student: { _id: 'student-b' }, quiz: 'quiz-1' }),
      }),
    });
    const singleAttemptRes: any = await quizzes.serverGetAttempt('att-1');
    expect(singleAttemptRes.success).toBe(false);
    expect(singleAttemptRes.code).toBe('FORBIDDEN');

    // Teacher A trying to delete Teacher B's quiz
    setSession({ id: 'teacher-a', role: 'teacher' });
    mockQuizFindById.mockReturnValue({
      lean: async () => ({ _id: 'quiz-b', course: 'course-b' }),
    });
    mockCourseFindById.mockReturnValue({
      select: () => ({ lean: async () => ({ _id: 'course-b', faculty: 'teacher-b' }) }),
      lean: async () => ({ _id: 'course-b', faculty: 'teacher-b' }),
    });
    const delRes: any = await quizzes.serverDeleteQuiz('quiz-b');
    expect(delRes.success).toBe(false);
    expect(delRes.code).toBe('FORBIDDEN');
    expect(mockQuizFindByIdAndDelete).not.toHaveBeenCalled();
  });

  it('P0-4: Quiz answers, explanations, and passwords are NEVER returned to anonymous callers or students (including getCourseDetail)', async () => {
    const quizzes = await import('@/app/actions/quizzes');
    const courses = await import('@/app/actions/courses');

    const rawQuiz = {
      _id: 'quiz-1',
      course: 'course-1',
      title: 'Midterm',
      isPublished: true,
      password: 'secret-quiz-password',
      questions: [
        {
          _id: 'q1',
          type: 'mcq',
          questionText: '2+2?',
          options: ['3', '4'],
          correctAnswer: '4',
          explanation: 'Basic math',
          points: 1,
        },
      ],
    };

    // Anonymous caller on serverGetQuiz should be denied or stripped
    setSession(null);
    mockQuizFindById.mockReturnValue({ lean: async () => rawQuiz });
    const anonQuiz = await quizzes.serverGetQuiz('quiz-1');
    if (anonQuiz) {
      expect(anonQuiz.password).toBeUndefined();
      expect(anonQuiz.questions?.[0]?.correctAnswer).toBeUndefined();
      expect(anonQuiz.questions?.[0]?.explanation).toBeUndefined();
    }

    // Student caller on getCourseDetail must not receive quiz answers, explanations, or password
    setSession({ id: 'student-1', role: 'student' });
    mockCourseFindById.mockReturnValue({
      lean: async () => ({ _id: 'course-1', title: 'Math', isPublished: true, faculty: 'teacher-1' }),
    });
    mockClassroomExists.mockResolvedValue(true);
    mockQuizFind.mockReturnValue({ lean: async () => [rawQuiz] });

    const detail = await courses.getCourseDetail('course-1');
    expect(detail).not.toBeNull();
    expect(detail.quizzes[0].password).toBeUndefined();
    expect(detail.quizzes[0].questions[0].correctAnswer).toBeUndefined();
    expect(detail.quizzes[0].questions[0].explanation).toBeUndefined();
  });

  it('P0-5: Unenrolled student or unpublished course is refused in getCourseDetail and serverGetQuiz', async () => {
    const courses = await import('@/app/actions/courses');
    const quizzes = await import('@/app/actions/quizzes');

    setSession({ id: 'student-unenrolled', role: 'student' });

    // Unpublished course -> refused
    mockCourseFindById.mockReturnValue({
      lean: async () => ({ _id: 'course-unpub', isPublished: false, faculty: 'teacher-1' }),
    });
    mockClassroomExists.mockResolvedValue(true);
    const unpubDetail = await courses.getCourseDetail('course-unpub');
    expect(unpubDetail).toBeNull();

    // Unenrolled student -> refused on serverGetQuiz
    mockQuizFindById.mockReturnValue({
      lean: async () => ({ _id: 'quiz-1', course: 'course-1', isPublished: true, questions: [] }),
    });
    mockCourseFindById.mockReturnValue({
      select: () => ({ lean: async () => ({ _id: 'course-1', isPublished: true, faculty: 'teacher-1' }) }),
      lean: async () => ({ _id: 'course-1', isPublished: true, faculty: 'teacher-1' }),
    });
    mockClassroomExists.mockResolvedValue(false);
    const quizRes = await quizzes.serverGetQuiz('quiz-1');
    expect(quizRes).toBeNull();
  });

  it('P0-6: AttemptSchema has unique index { quiz: 1, student: 1 } and serverSaveAttempt handles duplicate attempts cleanly', async () => {
    const AttemptModule = await import('@/models/Attempt');
    const AttemptModel = AttemptModule.default;
    const indexes = AttemptModel.schema.indexes();
    const hasUniqueIndex = indexes.some(
      ([fields, options]: [Record<string, any>, Record<string, any>]) =>
        fields.quiz === 1 && fields.student === 1 && options?.unique === true
    );
    expect(hasUniqueIndex).toBe(true);

    // Duplicate key error (11000) in serverSaveAttempt returns clean failure, not crash
    const quizzes = await import('@/app/actions/quizzes');
    setSession({ id: 'student-1', role: 'student' });
    mockQuizFindById.mockReturnValue({
      lean: async () => ({
        _id: 'quiz-1',
        course: 'course-1',
        isPublished: true,
        questions: [{ _id: 'q1', type: 'mcq', correctAnswer: 'A', points: 1 }],
      }),
    });
    mockCourseFindById.mockReturnValue({
      select: () => ({ lean: async () => ({ _id: 'course-1', isPublished: true }) }),
      lean: async () => ({ _id: 'course-1', isPublished: true }),
    });
    mockClassroomExists.mockResolvedValue(true);
    mockAttemptFindOne.mockReturnValue({ lean: async () => null });
    mockAttemptCreate.mockRejectedValue(Object.assign(new Error('E11000 duplicate key'), { code: 11000 }));

    const dupRes = await quizzes.serverSaveAttempt({
      quizId: 'quiz-1',
      studentId: 'student-1',
      answers: { q1: 'A' },
    });
    expect(dupRes.success).toBe(false);
    expect(dupRes.error).toMatch(/already/i);
  });
});
