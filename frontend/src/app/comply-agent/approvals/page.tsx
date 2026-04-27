'use client';

import { Suspense } from 'react';
import { Loader2 } from 'lucide-react';
import { EntitlementGate } from '@/components/EntitlementGate';
import { PendingApprovalsPageInner } from '@/app/pending-approvals/page';

// ComplyAgent's own approval queue — evidence linking + framework coverage.
// PolicyAgent runs are filtered out so the two agents stay properly separated.
export default function ComplyAgentApprovalsPage() {
  return (
    <EntitlementGate require="system">
      <Suspense fallback={
        <div className="flex h-64 items-center justify-center">
          <Loader2 className="h-8 w-8 animate-spin text-emerald-600" />
        </div>
      }>
        <PendingApprovalsPageInner
          modules={['evidence', 'framework']}
          agentName="ComplyAgent"
          description="Approve, reject, or execute evidence-linking and framework-coverage runs. PolicyAgent runs are not shown here."
        />
      </Suspense>
    </EntitlementGate>
  );
}
