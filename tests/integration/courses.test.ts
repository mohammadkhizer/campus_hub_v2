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

const mockCourseCreate = vi.fn();
const mockCourseFind = vi.fn();
const mockCourseFindById = vi.fn();
const mockCourseFindByIdAndUpdate = vi.fn();
vi.mock('@/models/Course', () => ({
  default: {
    create: (...args: any[]) => mockCourseCreate(...args),
    find: (...args: any[]) => mockCourseFind(...args),
    findById: (...args: any[]) => mockCourseFindById(...args),
    findByIdAndUpdate: (...args: any[]) => mockCourseFindByIdAndUpdate(...args),
  },
}));
vi.mock('@/models/Classroom', () => ({
  default: {
    find: vi.fn(() => ({ lean: async () => [{ courses: ['c1'] }] })),
    exists: vi.fn(async () => true),
  },
}));
vi.mock('@/models/Note', () => ({ default: { find: vi.fn(() => ({ lean: async () => [] })) } }));
vi.mock('@/models/Quiz', () => ({ default: { find: vi.fn(() => ({ lean: async () => [] })) } }));
vi.mock('@/models/Assignment', () => ({ default: { find: vi.fn(() => ({ lean: async () => [] })) } }));
vi.mock('@/models/Announcement', () => ({
  default: { find: vi.fn(() => ({ sort: () => ({ lean: async () => [] }) })) },
}));

describe('Courses Server Actions (Real src/ imports)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('allows administrators to create courses and blocks teachers/students', async () => {
    const { createCourse } = await import('@/app/actions/courses');

    currentUser = { _id: 'student-1', role: 'student', email: 's@test.edu', passwordVersion: 0 };
    mockCookiesGet.mockReturnValue({ value: 'jwt' });
    const studentRes = await createCourse({
      title: 'Algorithms',
      code: 'CS301',
      description: 'Core algorithms course',
      targetLectures: 10,
      targetAssessments: 4,
    });
    expect(studentRes.success).toBe(false);
    expect(mockCourseCreate).not.toHaveBeenCalled();

    currentUser = { _id: 'admin-1', role: 'administrator', email: 'a@test.edu', passwordVersion: 0 };
    mockCourseCreate.mockResolvedValue({ _id: 'course-1' });
    const adminRes = await createCourse({
      title: 'Algorithms',
      code: 'CS301',
      description: 'Core algorithms course',
      targetLectures: 10,
      targetAssessments: 4,
    });
    expect(adminRes.success).toBe(true);
    expect(mockCourseCreate).toHaveBeenCalledTimes(1);
  });

  it('scopes getCourses to faculty for teachers and published classroom courses for students', async () => {
    const { getCourses } = await import('@/app/actions/courses');
    mockCourseFind.mockReturnValue({ sort: () => ({ lean: async () => [] }) });

    currentUser = { _id: 'teacher-1', role: 'teacher', email: 't@test.edu', passwordVersion: 0 };
    mockCookiesGet.mockReturnValue({ value: 'jwt' });
    await getCourses();
    expect(mockCourseFind).toHaveBeenCalledWith({ faculty: 'teacher-1' });

    currentUser = { _id: 'student-1', role: 'student', email: 's@test.edu', passwordVersion: 0 };
    await getCourses();
    expect(mockCourseFind).toHaveBeenCalledWith({ _id: { $in: ['c1'] }, isPublished: true });
  });
});
