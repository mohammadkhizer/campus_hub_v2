import { describe, it, expect, vi, beforeEach } from 'vitest';
import { getDashboardHref, getNavItemsForRole } from '@/config/navigation';
import { USER_ROLES } from '@/lib/constants';

const mockCookiesSet = vi.fn();
const mockCookiesDelete = vi.fn();

vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => ({
    set: mockCookiesSet,
    get: vi.fn(),
    delete: mockCookiesDelete,
  })),
  headers: vi.fn(async () => new Map()),
}));

vi.mock('@/lib/mongoose', () => ({ default: vi.fn(async () => ({})) }));
vi.mock('@/lib/env', () => ({
  env: {
    JWT_SECRET: 'test-jwt-secret-at-least-32-chars-long',
    NODE_ENV: 'test',
  },
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: vi.fn(async () => ({ success: true, limit: 20, remaining: 19, reset: 60 })),
}));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), security: vi.fn() },
}));

const mockUserFindOne = vi.fn();
vi.mock('@/models/User', () => ({
  default: { findOne: (...args: any[]) => mockUserFindOne(...args) },
}));

const mockBcryptCompare = vi.fn();
vi.mock('bcryptjs', () => ({
  default: { compare: (...args: any[]) => mockBcryptCompare(...args) },
  compare: (...args: any[]) => mockBcryptCompare(...args),
}));

vi.mock('jsonwebtoken', () => ({
  default: { sign: vi.fn(() => 'signed-jwt-token') },
  sign: vi.fn(() => 'signed-jwt-token'),
}));

describe('Auth & Navigation (Real src/ imports)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('maps user roles to dashboard routes via getDashboardHref', () => {
    expect(getDashboardHref(USER_ROLES.STUDENT)).toBe('/student/dashboard');
    expect(getDashboardHref(USER_ROLES.TEACHER)).toBe('/teacher/dashboard');
    expect(getDashboardHref(USER_ROLES.ADMINISTRATOR)).toBe('/admin/dashboard');
    expect(getDashboardHref(USER_ROLES.SUPERADMIN)).toBe('/superadmin/dashboard');
    expect(getDashboardHref(undefined)).toBe('/login');
  });

  it('filters navigation items strictly by role via getNavItemsForRole', () => {
    const studentHrefs = getNavItemsForRole('student').map((i) => i.href);
    expect(studentHrefs).toContain('/settings');
    expect(studentHrefs).not.toContain('/superadmin/logs');
    expect(studentHrefs).not.toContain('/admin/classrooms');
  });

  it('loginAction sets HttpOnly SameSite=Strict cookie on valid credentials and rejects invalid password', async () => {
    const { loginAction, logoutAction } = await import('@/app/actions/auth');
    mockUserFindOne.mockResolvedValue({
      _id: 'u-1',
      email: 'student@campushub.edu',
      password: 'hashed-password',
      passwordVersion: 0,
    });

    mockBcryptCompare.mockResolvedValue(false);
    const badFd = new FormData();
    badFd.set('email', 'student@campushub.edu');
    badFd.set('password', 'wrongpass');
    const badRes = await loginAction(badFd);
    expect(badRes.error).toMatch(/invalid credentials/i);
    expect(mockCookiesSet).not.toHaveBeenCalled();

    mockBcryptCompare.mockResolvedValue(true);
    const okFd = new FormData();
    okFd.set('email', 'student@campushub.edu');
    okFd.set('password', 'correctpass');
    const okRes = await loginAction(okFd);
    expect(okRes).toEqual({ success: true });
    expect(mockCookiesSet).toHaveBeenCalledWith(
      'authToken',
      'signed-jwt-token',
      expect.objectContaining({ httpOnly: true, sameSite: 'strict' })
    );

    await logoutAction();
    expect(mockCookiesDelete).toHaveBeenCalledWith('authToken');
  });
});
