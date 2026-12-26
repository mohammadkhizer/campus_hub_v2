import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: vi.fn(async () => ({ success: true, limit: 50, remaining: 49, reset: 60 })),
}));

vi.mock('@/lib/maintenance', () => ({
  isMaintenanceMode: vi.fn(() => false),
  getMaintenanceMessage: vi.fn(() => 'Maintenance'),
}));

describe('Phase 5 P2 Hardening Tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('1. Middleware CSP removes unsafe-eval and unsafe-inline from script-src, sets nonce, and allows res.cloudinary.com in img-src', async () => {
    const { middleware } = await import('@/middleware');
    const { NextRequest } = await import('next/server');

    const req = new NextRequest('http://localhost:3000/login');
    const res = await middleware(req);
    const csp = res.headers.get('Content-Security-Policy') || '';

    const scriptSrcMatch = csp.match(/script-src\s+([^;]+)/i);
    expect(scriptSrcMatch).not.toBeNull();
    const scriptSrc = scriptSrcMatch![1];

    expect(scriptSrc).not.toContain("'unsafe-eval'");
    expect(scriptSrc).not.toContain("'unsafe-inline'");
    expect(scriptSrc).toMatch(/'nonce-[A-Za-z0-9+/=_-]+'/);

    const imgSrcMatch = csp.match(/img-src\s+([^;]+)/i);
    expect(imgSrcMatch).not.toBeNull();
    expect(imgSrcMatch![1]).toContain('https://res.cloudinary.com');
  });

  it('2. auth.ts contains no [DEBUG] console.log statements', () => {
    const authPath = path.resolve(process.cwd(), 'src/app/actions/auth.ts');
    const content = fs.readFileSync(authPath, 'utf8');
    expect(content).not.toMatch(/\[DEBUG\]/);
  });
});

