'use client';

import { Suspense } from 'react';
import { AgentActivityPage } from '@/components/AgentActivity';
import { EntitlementGate } from '@/components/EntitlementGate';

export default function PolicyAgentActivityPage() {
  return (
    <EntitlementGate require="system">
      <Suspense fallback={<div className="flex h-64 items-center justify-center"><div className="h-8 w-8 animate-spin rounded-full border-2 border-indigo-500 border-t-transparent" /></div>}>
        <AgentActivityPage
          forceModule="policy"
          agentName="PolicyAgent"
          description="Policy reasoning runs only. Click a run to inspect the trace; execute in Main GRC's gap-analysis page."
        />
      </Suspense>
    </EntitlementGate>
  );
}
