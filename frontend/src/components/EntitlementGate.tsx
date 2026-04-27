'use client';

import { useEffect, useState } from 'react';
import { useRouter, usePathname } from 'next/navigation';
import { Lock, Loader2 } from 'lucide-react';
import Link from 'next/link';
import { entitlementApi } from '@/lib/api';

/**
 * Wrap a protected page in this gate. If the user lacks the required
 * entitlement (system access or Main GRC plan), they are redirected to
 * /pricing with a return-to so they bounce back here after purchase.
 *
 * The gate runs client-side because entitlement state lives in
 * localStorage — we can't decide on the server. We render a small
 * "checking access" splash for one tick to avoid a flash of protected
 * content before the redirect fires.
 *
 * Strict scope: this component only redirects on missing entitlement.
 * It does NOT alter any other functionality of the wrapped page.
 */
export function EntitlementGate({
  children,
  require = 'system',
}: {
  children: React.ReactNode;
  require?: 'system' | 'grc';
}) {
  const router = useRouter();
  const pathname = usePathname();
  const [checked, setChecked] = useState(false);
  const [allowed, setAllowed] = useState(false);

  useEffect(() => {
    const ok = require === 'grc' ? entitlementApi.hasGrcPlan() : entitlementApi.hasSystemAccess();
    setAllowed(ok);
    setChecked(true);
    if (!ok) {
      const here = pathname || '/';
      router.replace(`/pricing?redirect=${encodeURIComponent(here)}&tier=${require}`);
    }
  }, [require, pathname, router]);

  if (!checked) {
    return (
      <div className="flex h-64 items-center justify-center text-sm text-gray-500">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
        Checking access…
      </div>
    );
  }

  if (!allowed) {
    return (
      <div className="flex h-64 flex-col items-center justify-center gap-3 text-center">
        <Lock className="h-8 w-8 text-amber-600" />
        <p className="text-sm text-gray-700">
          {require === 'grc'
            ? 'A Main GRC plan is required to use this feature.'
            : 'System access is required to use this feature.'}
        </p>
        <p className="text-xs text-gray-500">Redirecting to pricing…</p>
        <Link
          href={`/pricing?redirect=${encodeURIComponent(pathname || '/')}&tier=${require}`}
          className="rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-700"
        >
          Open pricing
        </Link>
      </div>
    );
  }

  return <>{children}</>;
}
