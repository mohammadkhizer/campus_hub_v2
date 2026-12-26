import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';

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

vi.mock('@/lib/mongoose', () => ({ default: vi.fn(async () => ({})) }));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), security: vi.fn() },
}));

let currentMockUser: any = null;
vi.mock('jsonwebtoken', () => ({
  default: { verify: vi.fn(() => ({ userId: currentMockUser._id, pv: 0 })) },
  verify: vi.fn(() => ({ userId: currentMockUser._id, pv: 0 })),
}));
vi.mock('@/models/User', () => ({
  default: { findById: vi.fn(() => ({ select: () => ({ lean: async () => currentMockUser }) })) },
}));

const mockComplaintFind = vi.fn();
vi.mock('@/models/Complaint', () => ({
  default: {
    find: (...args: any[]) => mockComplaintFind(...args),
  },
}));

vi.mock('cloudinary', () => ({
  v2: {
    config: vi.fn(),
    uploader: { upload: (...args: any[]) => mockCloudinaryUpload(...args) },
    utils: { private_download_url: (...args: any[]) => mockCloudinaryPrivateUrl(...args) },
  },
}));

function makePdfFile(sizeBytes: number, name: string) {
  const buf = Buffer.alloc(sizeBytes, 0x20);
  Buffer.from('%PDF-1.4\n').copy(buf, 0);
  return new File([buf], name, { type: 'application/pdf' });
}

describe('Release Part 1: Upload Size Limits (1/4/10 MB), >15m Private Re-signing & CSP Nonce', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentMockUser = { _id: 'student-1', role: 'student', email: 's@test.edu', passwordVersion: 0 };
    mockCookiesGet.mockReturnValue({ value: 'mock-jwt' });
    mockCloudinaryUpload.mockResolvedValue({
      secure_url: 'https://res.cloudinary.com/demo/raw/upload/doc.pdf',
      public_id: 'campus_hub_private/complaint_evidence/doc',
      resource_type: 'raw',
      format: 'pdf',
    });
    mockCloudinaryPrivateUrl.mockImplementation((_pid: string, _fmt: string, opts: any) =>
      `https://api.cloudinary.com/v1_1/demo/raw/download?public_id=${encodeURIComponent(_pid)}&expires_at=${opts.expires_at}&signature=fresh`
    );
  });

  it('1. Allows 1 MB and 4 MB uploads and rejects 10 MB uploads under lowered 4 MB Server Action limit', async () => {
    const { uploadFileToCloudinary } = await import('@/app/actions/upload');

    const fd1 = new FormData();
    fd1.set('file', makePdfFile(1 * 1024 * 1024, '1mb.pdf'));
    const res1: any = await uploadFileToCloudinary(fd1);
    expect(res1.success).toBe(true);

    const fd4 = new FormData();
    fd4.set('file', makePdfFile(4 * 1024 * 1024, '4mb.pdf'));
    const res4: any = await uploadFileToCloudinary(fd4);
    expect(res4.success).toBe(true);

    const fd10 = new FormData();
    fd10.set('file', makePdfFile(10 * 1024 * 1024, '10mb.pdf'));
    const res10: any = await uploadFileToCloudinary(fd10);
    expect(res10.success).toBe(false);
    expect(res10.error).toMatch(/4 MB/i);
  });

  it('2. Re-signs expired private evidence URLs so links still work after 15 minutes', async () => {
    const { getStudentComplaintsAction } = await import('@/app/actions/complaints');
    const expiredTs = Math.floor(Date.now() / 1000) - 3600; // expired 1 hour ago

    mockComplaintFind.mockReturnValue({
      sort: () => ({
        lean: async () => [
          {
            _id: 'comp-1',
            student: 'student-1',
            subject: 'Evidence test',
            evidence: [
              {
                name: 'proof.pdf',
                type: 'application/pdf',
                url: `https://api.cloudinary.com/v1_1/demo/raw/download?public_id=campus_hub_private%2Fcomplaint_evidence%2Fdoc&format=pdf&resource_type=raw&type=private&expires_at=${expiredTs}&signature=old`,
              },
            ],
          },
        ],
      }),
    });

    const complaints = await getStudentComplaintsAction();
    expect(complaints).toHaveLength(1);
    expect(complaints[0].evidence[0].url).toContain('signature=fresh');
    expect(complaints[0].evidence[0].url).not.toContain(`expires_at=${expiredTs}`);
  });

  it('3. RootLayout reads x-nonce from headers() for Next.js CSP script nonce propagation', () => {
    const layoutPath = path.resolve(process.cwd(), 'src/app/layout.tsx');
    const content = fs.readFileSync(layoutPath, 'utf8');
    expect(content).toContain("x-nonce");
    expect(content).toContain("headers");
  });
});

