'use client';

import { Suspense } from 'react';
import { Loader2 } from 'lucide-react';
import { EntitlementGate } from '@/components/EntitlementGate';
import { PendingApprovalsPageInner } from '@/app/pending-approvals/page';

// PolicyAgent's own approval queue. Reuses the shared inner component but
// scopes it to module=policy so ComplyAgent runs never appear here, and vice
// versa. This is what the user asked for — separate approval pages per agent.
export default function PolicyAgentApprovalsPage() {
  return (
    <EntitlementGate require="system">
      <Suspense fallback={
        <div className="flex h-64 items-center justify-center">
          <Loader2 className="h-8 w-8 animate-spin text-indigo-600" />
        </div>
      }>
        <PendingApprovalsPageInner
          modules={['policy']}
          agentName="PolicyAgent"
          description="Approve, reject, or execute policy reasoning runs. ComplyAgent runs are not shown here."
        />
      </Suspense>
    </EntitlementGate>
  );
}
