import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockConnect = vi.fn(async () => {
  throw new Error('The `uri` parameter to `openUri()` must be a string, got "undefined".');
});

vi.mock('mongoose', () => ({
  default: {
    connect: (...args: any[]) => mockConnect(...args),
    connection: { readyState: 0 },
    models: {},
    model: vi.fn(),
    Schema: class {},
  },
}));

vi.mock('@/lib/env', () => ({
  env: {
    MONGODB_URI: undefined,
    MONGODB_BACKUP_URI: undefined,
    NODE_ENV: 'test',
  },
}));

vi.mock('@/models/SystemLog', () => ({
  default: {
    create: vi.fn(async () => ({})),
  },
}));

describe('Logger + dbConnect recursion guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (global as any).mongoose = { conn: null, promise: null, isBackup: false };
  });

  it('rejects cleanly without infinite recursion when MONGODB_URI is undefined', async () => {
    const { default: dbConnect } = await import('@/lib/mongoose');
    await expect(dbConnect()).rejects.toThrow();
    // Must not loop calling mongoose.connect or dbConnect repeatedly
    expect(mockConnect.mock.calls.length).toBeLessThanOrEqual(1);
  });
});

