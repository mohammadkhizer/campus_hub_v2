import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { checkRateLimit } from './lib/rate-limit';
import { isMaintenanceMode, getMaintenanceMessage } from './lib/maintenance';

export async function middleware(request: NextRequest) {
  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);

  const cspHeader = `
    default-src 'self';
    script-src 'self' 'nonce-${nonce}' 'strict-dynamic' https://accounts.google.com https://www.gstatic.com;
    style-src 'self' 'unsafe-inline' https://fonts.googleapis.com;
    img-src 'self' blob: data: https://placehold.co https://images.unsplash.com https://picsum.photos https://lh3.googleusercontent.com https://res.cloudinary.com;
    font-src 'self' data: https://fonts.gstatic.com;
    frame-src 'self' https://accounts.google.com;
    connect-src 'self' https://accounts.google.com;
    object-src 'none';
    base-uri 'self';
    form-action 'self' https://accounts.google.com;
    frame-ancestors 'none';
    upgrade-insecure-requests;
  `.replace(/\s{2,}/g, ' ').trim();

  requestHeaders.set('Content-Security-Policy', cspHeader);

  // Maintenance Mode & Global Rate Limiting for API and Actions (Health check is bypassed)
  const isApiRequest = request.nextUrl.pathname.startsWith('/api');
  const isHealthCheck = request.nextUrl.pathname === '/api/health';
  const isNextAction = !!request.headers.get('next-action');

  if (isMaintenanceMode() && (isNextAction || (isApiRequest && !isHealthCheck && request.method !== 'GET'))) {
    return NextResponse.json(
      { error: getMaintenanceMessage(), code: 'MAINTENANCE_MODE' },
      { status: 503, headers: { 'Retry-After': '300' } }
    );
  }

  if ((isApiRequest && !isHealthCheck) || isNextAction) {
    const ip =
      request.headers.get('x-forwarded-for')?.split(',')[0] ||
      (request as any).ip ||
      'anonymous';
    const rateLimit = await checkRateLimit({ limit: 50, windowMs: 60 * 1000 }, ip);
    if (!rateLimit.success) {
      return new NextResponse('Too Many Requests', {
        status: 429,
        headers: {
          'Retry-After': rateLimit.reset.toString(),
        },
      });
    }
  }

  const response = NextResponse.next({
    request: {
      headers: requestHeaders,
    },
  });

  response.headers.set('Content-Security-Policy', cspHeader);
  response.headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
  response.headers.set('X-Frame-Options', 'DENY');
  response.headers.set('X-Content-Type-Options', 'nosniff');
  response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  response.headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');

  return response;
}

export const config = {
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico).*)',
  ],
};
