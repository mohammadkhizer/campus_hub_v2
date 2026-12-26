import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const mockConnect = vi.fn();
const mockDeleteMany = vi.fn(async () => ({ deletedCount: 1 }));
const mockInsertMany = vi.fn(async () => []);
const mockFindToArray = vi.fn(async () => [{ _id: '1', name: 'Test' }]);

vi.mock('mongoose', () => ({
  default: {
    connect: (...args: any[]) => mockConnect(...args),
    createConnection: vi.fn(() => ({
      asPromise: async () => ({
        collection: () => ({
          find: () => ({ toArray: mockFindToArray }),
          deleteMany: mockDeleteMany,
          insertMany: mockInsertMany,
        }),
        close: async () => undefined,
      }),
    })),
    connection: { readyState: 0 },
    models: {},
    model: vi.fn(),
    Schema: class {},
  },
}));

vi.mock('@/lib/env', () => ({
  env: {
    MONGODB_URI: 'mongodb://primary-host:27017/app',
    MONGODB_BACKUP_URI: 'mongodb://backup-host:27017/app',
    JWT_SECRET: 'test-secret-at-least-32-characters-long',
    ENCRYPTION_KEY: 'test-encryption-key-at-least-32-chars',
    NODE_ENV: 'test',
  },
}));

vi.mock('@/lib/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    security: vi.fn(),
  },
}));

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: vi.fn(async () => ({ success: true, limit: 50, remaining: 49, reset: 60 })),
}));

describe('Phase 2 Disaster Safety Tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (global as any).mongoose = { conn: null, promise: null, isBackup: false };
    delete process.env.MAINTENANCE_MODE;
  });

  afterEach(() => {
    delete process.env.MAINTENANCE_MODE;
  });

  it('1. Disables automatic failover to MONGODB_BACKUP_URI when primary fails', async () => {
    mockConnect.mockRejectedValue(new Error('Primary unreachable'));
    const { default: dbConnect, isUsingBackup } = await import('@/lib/mongoose');

    await expect(dbConnect()).rejects.toThrow('Primary unreachable');
    expect(mockConnect).toHaveBeenCalledTimes(1);
    expect(mockConnect).toHaveBeenCalledWith('mongodb://primary-host:27017/app', expect.any(Object));
    expect(isUsingBackup()).toBe(false);
  });

  it('2. Disables destructive syncToBackup (never calls deleteMany)', async () => {
    const { syncToBackup } = await import('@/lib/backup');
    await expect(syncToBackup(['users'])).rejects.toThrow(/disabled/i);
    expect(mockDeleteMany).not.toHaveBeenCalled();
    expect(mockInsertMany).not.toHaveBeenCalled();
  });

  it('3. Maintenance mode blocks next-action requests with 503 while keeping /api/health open', async () => {
    process.env.MAINTENANCE_MODE = 'true';
    const { middleware } = await import('@/middleware');
    const { NextRequest } = await import('next/server');

    const actionReq = new NextRequest('http://localhost:3000/courses', {
      method: 'POST',
      headers: { 'next-action': 'some-action-id' },
    });
    const actionRes = await middleware(actionReq);
    expect(actionRes.status).toBe(503);

    const healthReq = new NextRequest('http://localhost:3000/api/health', {
      method: 'GET',
    });
    const healthRes = await middleware(healthReq);
    expect(healthRes.status).not.toBe(503);
  });

  it('4. Backup & restore round-trip on test data verifies checksums and blocks restoring over primary URI', async () => {
    const { exportCollectionsToDir, restoreCollectionsFromDir } = await import('@/lib/backup-restore');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campushub-backup-test-'));
    const encryptionKey = 'test-backup-encryption-key-32-chars';

    try {
      const testData: Record<string, any[]> = {
        users: [{ _id: 'u1', email: 'test@campushub.edu', role: 'student' }],
        attempts: [{ _id: 'a1', quiz: 'q1', student: 'u1', score: 5 }],
      };

      const sourceClient = {
        listCollections: async () => Object.keys(testData),
        readCollection: async (name: string) => testData[name] || [],
      };

      const manifest = await exportCollectionsToDir(sourceClient, tmpDir, undefined, { encryptionKey });
      expect(manifest.collections.users.count).toBe(1);
      expect(manifest.collections.attempts.count).toBe(1);
      expect(fs.existsSync(path.join(tmpDir, 'manifest.json'))).toBe(true);

      // Refuses restoring over the primary URI
      await expect(
        restoreCollectionsFromDir(
          { insertCollection: vi.fn(), isCollectionEmpty: async () => true },
          tmpDir,
          { targetUri: 'mongodb://primary-host:27017/app', primaryUri: 'mongodb://primary-host:27017/app', encryptionKey }
        )
      ).rejects.toThrow(/primary/i);

      // Restores cleanly to an empty test target
      const restored: Record<string, any[]> = {};
      const targetClient = {
        isCollectionEmpty: async () => true,
        insertCollection: async (name: string, docs: any[]) => {
          restored[name] = docs;
        },
      };

      const result = await restoreCollectionsFromDir(targetClient, tmpDir, {
        targetUri: 'mongodb://test-restore:27017/restore_test',
        primaryUri: 'mongodb://primary-host:27017/app',
        encryptionKey,
      });
      expect(result.restoredCollections).toEqual(['users', 'attempts']);
      expect(restored.users).toEqual(testData.users);
      expect(restored.attempts).toEqual(testData.attempts);

      // Detects tampered backup file via SHA-256 checksum
      fs.writeFileSync(path.join(tmpDir, 'users.json.enc'), JSON.stringify([{ _id: 'tampered' }]));
      await expect(
        restoreCollectionsFromDir(targetClient, tmpDir, {
          targetUri: 'mongodb://test-restore:27017/restore_test',
          primaryUri: 'mongodb://primary-host:27017/app',
          encryptionKey,
        })
      ).rejects.toThrow(/checksum/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

