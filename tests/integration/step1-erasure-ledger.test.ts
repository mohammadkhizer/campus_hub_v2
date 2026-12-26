import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const mockCookiesGet = vi.fn();
const mockCookiesDelete = vi.fn();

vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => ({ set: vi.fn(), get: mockCookiesGet, delete: mockCookiesDelete })),
  headers: vi.fn(async () => new Map()),
}));
vi.mock('@/lib/mongoose', () => ({ default: vi.fn(async () => ({})), isUsingBackup: vi.fn(() => false) }));
vi.mock('@/lib/rate-limit', () => ({ rateLimit: vi.fn(async () => ({ success: true })) }));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), security: vi.fn() },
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

describe('Step 1: Durable HMAC Upstash Redis Erasure Ledger', () => {
  const origProd = process.env.NODE_ENV;
  const origVercelEnv = process.env.VERCEL_ENV;
  const origHmac = process.env.ERASURE_LEDGER_HMAC_SECRET;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.ERASURE_LEDGER_HMAC_SECRET = '0123456789abcdef0123456789abcdef';
    currentMockUser = {
      _id: 'user-target-1',
      role: 'student',
      email: 'target@test.edu',
      password: 'h',
      authProvider: 'local',
      passwordVersion: 0,
    };
    mockCookiesGet.mockReturnValue({ value: 'jwt' });
    mockUserFindById.mockImplementation(() => ({
      select: () => ({ lean: async () => currentMockUser }),
      then: (r: any) => r(currentMockUser),
    }));
  });

  afterEach(() => {
    (process.env as any).NODE_ENV = origProd;
    process.env.VERCEL_ENV = origVercelEnv;
    process.env.ERASURE_LEDGER_HMAC_SECRET = origHmac;
  });

  it('1. Aborts account deletion if durable ledger write fails (nothing is deleted)', async () => {
    const { deleteAccountAction } = await import('@/app/actions/account-deletion');

    // In production without Redis configured, recordErasureInLedger throws BEFORE any deletion
    (process.env as any).NODE_ENV = 'production';
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;

    const res = await deleteAccountAction({ password: 'pw' });

    expect(res.success).toBe(false);
    expect(res.error).toMatch(/redis/i);
    expect(mockUserFindByIdAndDelete).not.toHaveBeenCalled();
  });

  it('2. Separates Preview and Production Redis keys, stores only HMAC + timestamp with no TTL, and exports encrypted ledger', async () => {
    const {
      getErasureLedgerRedisKey,
      recordErasureInLedger,
      exportEncryptedLedgerToDir,
    } = await import('@/lib/erasure-ledger');

    expect(getErasureLedgerRedisKey('preview')).toBe('erasure_ledger:preview:entries');
    expect(getErasureLedgerRedisKey('production')).toBe('erasure_ledger:production:entries');
    expect(getErasureLedgerRedisKey('preview')).not.toBe(getErasureLedgerRedisKey('production'));

    const store = new Map<string, Record<string, string>>();
    const mockRedis = {
      hset: vi.fn(async (key: string, kv: Record<string, string>) => {
        store.set(key, { ...(store.get(key) || {}), ...kv });
        return 1;
      }),
      hgetall: vi.fn(async (key: string) => store.get(key) || {}),
    };

    const entry = await recordErasureInLedger('user-raw-id-99', {
      redisClient: mockRedis,
      envScope: 'production',
      hmacSecret: '0123456789abcdef0123456789abcdef',
    });

    // Only HMAC + timestamp stored (never raw userId)
    expect(entry.erasedUserIdHmac).not.toContain('user-raw-id-99');
    expect(entry.erasedUserIdHmac).toMatch(/^[a-f0-9]{64}$/);
    expect(mockRedis.hset).toHaveBeenCalledTimes(1);

    // Export encrypted ledger off-account
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campushub-ledger-export-'));
    try {
      const exported = await exportEncryptedLedgerToDir(
        tmpDir,
        '0123456789abcdef0123456789abcdef',
        { redisClient: mockRedis, envScope: 'production' }
      );
      expect(exported.count).toBe(1);
      const rawEnc = fs.readFileSync(path.join(tmpDir, exported.file), 'utf8');
      expect(rawEnc).not.toContain(entry.erasedUserIdHmac);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('3. User deleted then restored -> replay re-erases user; running replay twice is idempotent', async () => {
    const { recordErasureInLedger, replayErasureLedger } = await import('@/lib/erasure-ledger');
    const store = new Map<string, Record<string, string>>();
    const mockRedis = {
      hset: vi.fn(async (key: string, kv: Record<string, string>) => {
        store.set(key, { ...(store.get(key) || {}), ...kv });
        return 1;
      }),
      hgetall: vi.fn(async (key: string) => store.get(key) || {}),
    };

    const hmacSecret = '0123456789abcdef0123456789abcdef';
    await recordErasureInLedger('user-erased-1', {
      redisClient: mockRedis,
      envScope: 'production',
      hmacSecret,
    });

    // Simulated restored DB initially contains user-erased-1 and user-active-2
    const dbUsers = new Set(['user-erased-1', 'user-active-2']);
    const dbAdapter = {
      listUserIds: async () => Array.from(dbUsers),
      eraseUserById: vi.fn(async (uid: string) => {
        dbUsers.delete(uid);
      }),
    };

    // First replay re-erases user-erased-1
    const first = await replayErasureLedger(dbAdapter, {
      redisClient: mockRedis,
      envScope: 'production',
      hmacSecret,
    });
    expect(first).toEqual({ ledgerCount: 1, reErasedCount: 1 });
    expect(dbUsers.has('user-erased-1')).toBe(false);
    expect(dbUsers.has('user-active-2')).toBe(true);

    // Second replay is safe & idempotent (0 more users erased)
    const second = await replayErasureLedger(dbAdapter, {
      redisClient: mockRedis,
      envScope: 'production',
      hmacSecret,
    });
    expect(second).toEqual({ ledgerCount: 1, reErasedCount: 0 });
  });

  it('4. Ledger unavailable or empty throws and refuses to silently count as success', async () => {
    const { readDurableErasureLedger } = await import('@/lib/erasure-ledger');

    // Redis throws (unavailable)
    await expect(
      readDurableErasureLedger({
        redisClient: {
          hset: vi.fn(),
          hgetall: async () => {
            throw new Error('Redis connection refused');
          },
        },
        envScope: 'production',
      })
    ).rejects.toThrow(/redis/i);

    // Empty ledger must NOT silently count as success
    await expect(
      readDurableErasureLedger({
        redisClient: {
          hset: vi.fn(),
          hgetall: async () => ({}),
        },
        envScope: 'production',
      })
    ).rejects.toThrow(/empty/i);
  });
});
