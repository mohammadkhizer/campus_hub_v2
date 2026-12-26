import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockCookiesGet = vi.fn();
const mockCookiesDelete = vi.fn();
const mockLoggerSecurity = vi.fn();

vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => ({
    set: vi.fn(),
    get: mockCookiesGet,
    delete: mockCookiesDelete,
  })),
  headers: vi.fn(async () => new Map()),
}));

vi.mock('@/lib/mongoose', () => ({ default: vi.fn(async () => ({})), isUsingBackup: vi.fn(() => false) }));
vi.mock('@/lib/erasure-ledger', () => ({
  recordErasureInLedger: vi.fn(async () => ({ erasedUserIdHmac: 'hmac-hash', erasedAt: new Date().toISOString() })),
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

const mockEnrollmentDeleteMany = vi.fn(async () => ({ deletedCount: 2 }));
vi.mock('@/models/Enrollment', () => ({
  default: { deleteMany: (...args: any[]) => mockEnrollmentDeleteMany(...args) },
}));

const mockClassroomUpdateMany = vi.fn(async () => ({ modifiedCount: 1 }));
vi.mock('@/models/Classroom', () => ({
  default: { updateMany: (...args: any[]) => mockClassroomUpdateMany(...args) },
}));

const mockPlacementProfileFindOneAndDelete = vi.fn(async () => null);
vi.mock('@/models/PlacementProfile', () => ({
  default: { findOneAndDelete: (...args: any[]) => mockPlacementProfileFindOneAndDelete(...args) },
}));

const mockPlacementAppDeleteMany = vi.fn(async () => ({ deletedCount: 1 }));
vi.mock('@/models/PlacementApplication', () => ({
  default: { deleteMany: (...args: any[]) => mockPlacementAppDeleteMany(...args) },
}));

const mockFeedbackDeleteMany = vi.fn(async () => ({ deletedCount: 1 }));
vi.mock('@/models/Feedback', () => ({
  default: { deleteMany: (...args: any[]) => mockFeedbackDeleteMany(...args) },
}));

const mockSubmissionFind = vi.fn(() => ({ lean: async () => [] }));
const mockSubmissionDeleteMany = vi.fn(async () => ({ deletedCount: 1 }));
vi.mock('@/models/Submission', () => ({
  default: {
    find: () => mockSubmissionFind(),
    deleteMany: (...args: any[]) => mockSubmissionDeleteMany(...args),
  },
}));

const mockAttemptUpdateMany = vi.fn(async () => ({ modifiedCount: 3 }));
vi.mock('@/models/Attempt', () => ({
  default: { updateMany: (...args: any[]) => mockAttemptUpdateMany(...args) },
}));

const mockComplaintUpdateMany = vi.fn(async () => ({ modifiedCount: 1 }));
vi.mock('@/models/Complaint', () => ({
  default: { updateMany: (...args: any[]) => mockComplaintUpdateMany(...args) },
}));

const mockCourseUpdateMany = vi.fn(async () => ({ modifiedCount: 0 }));
vi.mock('@/models/Course', () => ({
  default: { updateMany: (...args: any[]) => mockCourseUpdateMany(...args) },
}));

describe('Part C: Full Account Erasure (Delete / Anonymise / Retain)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentMockUser = {
      _id: 'user-erase-1',
      role: 'student',
      email: 'erase@campushub.edu',
      password: 'hashed:pw',
      authProvider: 'local',
      passwordVersion: 0,
    };
    mockCookiesGet.mockReturnValue({ value: 'mock-jwt' });
    mockUserFindById.mockImplementation(() => ({
      select: () => ({ lean: async () => currentMockUser }),
      then: (resolve: any) => resolve(currentMockUser),
    }));
    mockUserFindByIdAndDelete.mockResolvedValue({ _id: 'user-erase-1' });
  });

  it('deletes personal records, anonymises attempts & complaints, unsets course faculty, and logs hashed erasure ledger without plaintext email', async () => {
    const { deleteAccountAction } = await import('@/app/actions/account-deletion');
    const res = await deleteAccountAction({ password: 'pw' });

    expect(res.success).toBe(true);
    expect(mockUserFindByIdAndDelete).toHaveBeenCalledWith('user-erase-1');
    expect(mockEnrollmentDeleteMany).toHaveBeenCalledWith({ student: 'user-erase-1' });
    expect(mockClassroomUpdateMany).toHaveBeenCalledWith(
      { students: 'user-erase-1' },
      { $pull: { students: 'user-erase-1' } }
    );
    expect(mockPlacementProfileFindOneAndDelete).toHaveBeenCalledWith({ student: 'user-erase-1' });
    expect(mockPlacementAppDeleteMany).toHaveBeenCalledWith({ student: 'user-erase-1' });
    expect(mockFeedbackDeleteMany).toHaveBeenCalledWith({ student: 'user-erase-1' });
    expect(mockSubmissionDeleteMany).toHaveBeenCalledWith({ student: 'user-erase-1' });

    // Anonymise attempts & complaints
    expect(mockAttemptUpdateMany).toHaveBeenCalledWith(
      { student: 'user-erase-1' },
      expect.objectContaining({ $set: expect.objectContaining({ student: expect.anything() }) })
    );
    expect(mockComplaintUpdateMany).toHaveBeenCalledWith(
      { student: 'user-erase-1' },
      expect.objectContaining({
        $set: expect.objectContaining({
          studentName: 'DELETED USER',
          isAnonymous: true,
        }),
      })
    );

    // Retain courses, unset faculty
    expect(mockCourseUpdateMany).toHaveBeenCalledWith(
      { faculty: 'user-erase-1' },
      { $unset: { faculty: 1 } }
    );

    // Erasure ledger must NOT contain plaintext email
    expect(mockLoggerSecurity).toHaveBeenCalledWith(
      expect.stringMatching(/erasure/i),
      expect.objectContaining({
        erasedUserIdHash: expect.any(String),
      })
    );
    const logCtx = mockLoggerSecurity.mock.calls[0][1];
    expect(logCtx.email).toBeUndefined();
  });
});

