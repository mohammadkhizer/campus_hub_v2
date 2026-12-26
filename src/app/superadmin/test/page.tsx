"use client";

import { RouteGuard } from '@/components/route-guard';

export default function TestPage() {
  return (
    <RouteGuard allowedRole="superadmin">
      <div>Test Route Works</div>
    </RouteGuard>
  );
}
