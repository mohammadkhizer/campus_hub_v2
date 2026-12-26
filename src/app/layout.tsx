
import type { Metadata } from 'next';
import './globals.css';
import { Toaster } from "@/components/ui/toaster";
import { AuthProvider } from "@/context/auth-context";

import { headers } from 'next/headers';
import { getSessionAction } from '@/app/actions/auth';

export const metadata: Metadata = {
  title: 'Campus Hub | Academic Excellence Platform',
  description: 'The next-generation LMS for institutional excellence — AI-driven assessments, role-based governance, and scholarly progress tracking.',
};

import { Footer } from "@/components/footer";
import { CookieBanner } from "@/components/cookie-banner";
import { SkipToContent } from "@/components/skip-to-content";
import { LocaleProvider } from "@/context/locale-context";

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // SSR Hydration point: Read CSP nonce & fetch session on the server before client paints
  const nonce = (await headers()).get('x-nonce') || undefined;
  const session = await getSessionAction() as any;

  return (
    <html lang="en" data-csp-nonce={nonce}>
      <head>
        {/* Fraunces — distinctive optical-size variable serif for headlines */}
        {/* JetBrains Mono — premium monospace for UI/body text */}
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          href="https://fonts.googleapis.com/css2?family=Fraunces:ital,opsz,wght@0,9..144,300..900;1,9..144,300..900&family=JetBrains+Mono:ital,wght@0,100..800;1,100..800&display=swap"
          rel="stylesheet"
        />
      </head>
      <body className="font-body antialiased bg-background min-h-screen">
        <SkipToContent />
        <LocaleProvider>
          <AuthProvider initialProfile={session}>
            <div className="flex flex-col min-h-screen">
              <main id="main-content" className="flex-grow">
                {children}
              </main>
              <Footer />
            </div>
            <Toaster />
            <CookieBanner />
          </AuthProvider>
        </LocaleProvider>
      </body>
    </html>
  );
}
