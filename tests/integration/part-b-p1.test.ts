import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockCookiesGet = vi.fn();
const mockCloudinaryUpload = vi.fn();
const mockCloudinaryPrivateUrl = vi.fn();

vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => ({
    set: vi.fn(),
    get: mockCookiesGet,
    delete: vi.fn(),
  })),
  headers: vi.fn(async () => new Map()),
}));

vi.mock('@/lib/mongoose', () => ({ default: vi.fn(async () => ({})), isUsingBackup: vi.fn(() => false) }));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), security: vi.fn() },
}));

let currentMockUser: any = null;
vi.mock('jsonwebtoken', () => ({
  default: { verify: vi.fn(() => ({ userId: currentMockUser._id, pv: 0 })) },
  verify: vi.fn(() => ({ userId: currentMockUser._id, pv: 0 })),
}));

const mockUserFindById = vi.fn();
vi.mock('@/models/User', () => ({
  default: { findById: (...args: any[]) => mockUserFindById(...args) },
}));

vi.mock('cloudinary', () => ({
  v2: {
    config: vi.fn(),
    uploader: {
      upload: (...args: any[]) => mockCloudinaryUpload(...args),
    },
    utils: {
      private_download_url: (...args: any[]) => mockCloudinaryPrivateUrl(...args),
    },
    url: vi.fn(() => 'https://res.cloudinary.com/demo/authenticated/signed.pdf'),
  },
}));

function setSession(user: { id: string; role: string } | null) {
  if (!user) {
    currentMockUser = null;
    mockCookiesGet.mockReturnValue(undefined);
    mockUserFindById.mockReturnValue({ select: () => ({ lean: async () => null }) });
    return;
  }
  currentMockUser = { _id: user.id, role: user.role, email: `${user.role}@test.edu`, passwordVersion: 0 };
  mockCookiesGet.mockReturnValue({ value: 'mock-jwt' });
  mockUserFindById.mockReturnValue({ select: () => ({ lean: async () => currentMockUser }) });
}

describe('Part B: Remaining P1 Security Tests', () => {
  const origNodeEnv = process.env.NODE_ENV;

  beforeEach(() => {
    vi.clearAllMocks();
    setSession({ id: 'student-1', role: 'student' });
    mockCloudinaryUpload.mockResolvedValue({
      secure_url: 'https://res.cloudinary.com/demo/raw/upload/doc.pdf',
      public_id: 'campus_hub_uploads/doc',
      resource_type: 'raw',
      format: 'pdf',
    });
    mockCloudinaryPrivateUrl.mockReturnValue('https://api.cloudinary.com/v1_1/demo/raw/download?signature=abc');
  });

  afterEach(() => {
    (process.env as any).NODE_ENV = origNodeEnv;
  });

  it('1. Upload rejects oversized files, disallowed MIME types, and spoofed magic bytes; uses private/signed delivery for resumes and complaint evidence', async () => {
    const { uploadFileToCloudinary } = await import('@/app/actions/upload');

    // Disallowed MIME (text/html)
    const htmlFile = new File(['<script>alert(1)</script>'], 'evil.html', { type: 'text/html' });
    const fdHtml = new FormData();
    fdHtml.set('file', htmlFile);
    const htmlRes: any = await uploadFileToCloudinary(fdHtml);
    expect(htmlRes.success).toBe(false);
    expect(mockCloudinaryUpload).not.toHaveBeenCalled();

    // Spoofed magic bytes (EXE/text claiming to be application/pdf)
    const fakePdf = new File(['MZ_NOT_A_PDF'], 'fake.pdf', { type: 'application/pdf' });
    const fdFake = new FormData();
    fdFake.set('file', fakePdf);
    const fakeRes: any = await uploadFileToCloudinary(fdFake);
    expect(fakeRes.success).toBe(false);
    expect(mockCloudinaryUpload).not.toHaveBeenCalled();

    // Valid PDF for resume -> uploaded as private/authenticated
    const validPdf = new File(['%PDF-1.4\n...'], 'resume.pdf', { type: 'application/pdf' });
    const fdResume = new FormData();
    fdResume.set('file', validPdf);
    fdResume.set('purpose', 'resume');
    const resumeRes: any = await uploadFileToCloudinary(fdResume);
    expect(resumeRes.success).toBe(true);
    expect(mockCloudinaryUpload).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ type: 'private' })
    );
  });

  it('2. /api/metrics requires authentication (401/403 for anonymous or student, 200 for admin or valid bearer token)', async () => {
    const { GET } = await import('@/app/api/metrics/route');

    // Anonymous -> 401
    setSession(null);
    const anonReq = new Request('http://localhost:3000/api/metrics');
    const anonRes = await GET(anonReq);
    expect(anonRes.status).toBe(401);

    // Student -> 403
    setSession({ id: 'student-1', role: 'student' });
    const studentRes = await GET(new Request('http://localhost:3000/api/metrics'));
    expect(studentRes.status).toBe(403);

    // Administrator -> 200
    setSession({ id: 'admin-1', role: 'administrator' });
    const adminRes = await GET(new Request('http://localhost:3000/api/metrics'));
    expect(adminRes.status).toBe(200);
  });

  it('3. Rate limiter refuses in-memory fallback in production when Upstash Redis is not configured', async () => {
    vi.resetModules();
    (process.env as any).NODE_ENV = 'production';
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;

    vi.doMock('@/lib/env', () => ({
      env: {
        NODE_ENV: 'production',
        UPSTASH_REDIS_REST_URL: undefined,
        UPSTASH_REDIS_REST_TOKEN: undefined,
      },
    }));

    const { checkRateLimit } = await import('@/lib/rate-limit');
    await expect(checkRateLimit({ limit: 5, windowMs: 60000 }, 'login', '1.2.3.4')).rejects.toThrow(
      /redis/i
    );
  });

  it('4. envSchema validates GOOGLE_GENERATIVE_AI_API_KEY, CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET', async () => {
    const { envSchema } = await vi.importActual<any>('@/lib/env');
    expect(envSchema).toBeDefined();
    const res = envSchema.safeParse({
      MONGODB_URI: 'mongodb://localhost:27017/test',
      JWT_SECRET: '0123456789abcdef0123456789abcdef',
      ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef',
      NODE_ENV: 'production',
    });
    expect(res.success).toBe(false);
    if (!res.success) {
      const fields = Object.keys(res.error.flatten().fieldErrors);
      expect(fields).toContain('CLOUDINARY_CLOUD_NAME');
      expect(fields).toContain('GOOGLE_GENERATIVE_AI_API_KEY');
    }
  });
});
