import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockCookiesGet = vi.fn();
const mockCookiesDelete = vi.fn();

vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => ({
    set: vi.fn(),
    get: mockCookiesGet,
    delete: mockCookiesDelete,
  })),
  headers: vi.fn(async () => new Map()),
}));

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/mongoose', () => ({ default: vi.fn(async () => ({})), isUsingBackup: vi.fn(() => false) }));
vi.mock('@/lib/erasure-ledger', () => ({
  recordErasureInLedger: vi.fn(async () => ({ erasedUserIdHmac: 'hmac-hash', erasedAt: new Date().toISOString() })),
}));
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

let currentMockUser: any = null;
vi.mock('jsonwebtoken', () => ({
  default: { verify: vi.fn(() => ({ userId: currentMockUser._id, pv: currentMockUser.passwordVersion ?? 0 })) },
  verify: vi.fn(() => ({ userId: currentMockUser._id, pv: currentMockUser.passwordVersion ?? 0 })),
}));

const mockBcryptCompare = vi.fn();
const mockBcryptHash = vi.fn(async (pw: string) => `hashed:${pw}`);
vi.mock('bcryptjs', () => ({
  default: {
    compare: (...args: any[]) => mockBcryptCompare(...args),
    hash: (...args: any[]) => mockBcryptHash(...args),
  },
  compare: (...args: any[]) => mockBcryptCompare(...args),
  hash: (...args: any[]) => mockBcryptHash(...args),
}));

const mockUserFindById = vi.fn();
const mockUserFindByIdAndUpdate = vi.fn();
const mockUserFindByIdAndDelete = vi.fn();
vi.mock('@/models/User', () => ({
  default: {
    findById: (...args: any[]) => mockUserFindById(...args),
    findByIdAndUpdate: (...args: any[]) => mockUserFindByIdAndUpdate(...args),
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
vi.mock('@/models/Attempt', () => ({ default: { updateMany: vi.fn(async () => ({})) } }));
vi.mock('@/models/Complaint', () => ({ default: { updateMany: vi.fn(async () => ({})) } }));
vi.mock('@/models/Course', () => ({ default: { updateMany: vi.fn(async () => ({})) } }));

describe('Part C: Settings Actions & Re-Auth Erasure', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentMockUser = {
      _id: 'user-1',
      role: 'student',
      email: 'student@campushub.edu',
      firstName: 'Test',
      lastName: 'Student',
      password: 'hashed:CorrectPassword!',
      authProvider: 'local',
      passwordVersion: 0,
    };
    mockCookiesGet.mockReturnValue({ value: 'mock-jwt' });
    mockUserFindById.mockImplementation(() => ({
      select: () => ({ lean: async () => currentMockUser }),
      then: (resolve: any) => resolve(currentMockUser),
    }));
  });

  it('1. logoutAllDevicesAction increments passwordVersion and clears authToken cookie', async () => {
    const profileActions: any = await import('@/app/actions/profile');
    expect(typeof profileActions.logoutAllDevicesAction).toBe('function');

    mockUserFindByIdAndUpdate.mockResolvedValue({ _id: 'user-1', passwordVersion: 1 });
    const res = await profileActions.logoutAllDevicesAction();
    expect(res.success).toBe(true);
    expect(mockUserFindByIdAndUpdate).toHaveBeenCalledWith('user-1', {
      $inc: { passwordVersion: 1 },
    });
    expect(mockCookiesDelete).toHaveBeenCalledWith('authToken');
  });

  it('2. updateNotificationPrefsAction validates strict boolean toggles and rejects disabling mandatory emails', async () => {
    const profileActions: any = await import('@/app/actions/profile');
    expect(typeof profileActions.updateNotificationPrefsAction).toBe('function');

    // Attempt to pass extra/mandatory fields like quiz: false must be rejected by strict Zod schema
    const badRes = await profileActions.updateNotificationPrefsAction({
      notes: false,
      announcements: true,
      quiz: false,
    });
    expect(badRes.success).toBe(false);
    expect(mockUserFindByIdAndUpdate).not.toHaveBeenCalled();

    mockUserFindByIdAndUpdate.mockResolvedValue({});
    const okRes = await profileActions.updateNotificationPrefsAction({
      notes: false,
      announcements: true,
    });
    expect(okRes.success).toBe(true);
    expect(mockUserFindByIdAndUpdate).toHaveBeenCalledWith('user-1', {
      $set: { notificationPrefs: { notes: false, announcements: true } },
    });
  });

  it('3. updateMyProfile blocks password change for Google-only users', async () => {
    const { updateMyProfile } = await import('@/app/actions/profile');
    currentMockUser.authProvider = 'google';

    const res = await updateMyProfile({
      firstName: 'Test',
      lastName: 'Student',
      currentPassword: 'old',
      newPassword: 'NewPassword123!',
    });
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/google/i);
    expect(mockUserFindByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('4. deleteAccountAction requires re-authentication before deleting User', async () => {
    const { deleteAccountAction } = await import('@/app/actions/account-deletion');

    // Missing password for local user must fail
    const noPwRes: any = await deleteAccountAction({});
    expect(noPwRes.success).toBe(false);
    expect(mockUserFindByIdAndDelete).not.toHaveBeenCalled();

    // Wrong password must fail
    mockBcryptCompare.mockResolvedValue(false);
    const wrongPwRes: any = await deleteAccountAction({ password: 'wrong' });
    expect(wrongPwRes.success).toBe(false);
    expect(mockUserFindByIdAndDelete).not.toHaveBeenCalled();

    // Correct password succeeds
    mockBcryptCompare.mockResolvedValue(true);
    mockUserFindByIdAndDelete.mockResolvedValue({ _id: 'user-1' });
    const okRes: any = await deleteAccountAction({ password: 'CorrectPassword!' });
    expect(okRes.success).toBe(true);
    expect(mockUserFindByIdAndDelete).toHaveBeenCalledWith('user-1');
    expect(mockCookiesDelete).toHaveBeenCalledWith('authToken');
  });
});

