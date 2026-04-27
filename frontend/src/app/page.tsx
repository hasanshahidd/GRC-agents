'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { Brain, ArrowRight, Activity, ExternalLink, ShieldCheck, FileCheck2, Lock, Sparkles } from 'lucide-react';
import { agentExtraApi, agenticApi, entitlementApi, GRC_FRONTEND_URL } from '@/lib/api';

export default function LandingPage() {
  // System-tier paywall: user must hold a plan to see the workspace at all.
  // The pricing page activates the entitlement flag in localStorage.
  const [hasMounted, setHasMounted] = useState(false);
  const [hasSystemAccess, setHasSystemAccess] = useState(false);
  useEffect(() => {
    setHasMounted(true);
    setHasSystemAccess(entitlementApi.hasSystemAccess());
  }, []);
  const healthQuery = useQuery({
    queryKey: ['landing-agent-health'],
    queryFn: async () => {
      const r = await agentExtraApi.health();
      return r.data as any;
    },
    refetchInterval: 30000,
  });

  const allRunsQuery = useQuery({
    queryKey: ['landing-all-runs'],
    queryFn: async () => {
      const r = await agenticApi.listRuns({ limit: 100 });
      return (r.data || []) as any[];
    },
  });

  const policyRuns = (allRunsQuery.data || []).filter((run) => String(run?.module || '').toLowerCase() === 'policy');
  const complyRuns = (allRunsQuery.data || []).filter((run) => {
    const m = String(run?.module || '').toLowerCase();
    return m === 'evidence' || m === 'framework';
  });

  // System-tier paywall — user must buy a plan before they can use the agent.
  // Avoids SSR mismatch by gating on hasMounted (localStorage is client-only).
  if (hasMounted && !hasSystemAccess) {
    return (
      <div className="mx-auto max-w-2xl px-6 py-16">
        <div className="rounded-2xl border border-indigo-200 bg-gradient-to-br from-indigo-50 to-white p-10 text-center shadow-sm">
          <Lock className="mx-auto mb-4 h-10 w-10 text-indigo-600" />
          <h1 className="mb-2 text-2xl font-bold text-slate-900">Buy a plan to access the AI Agent</h1>
          <p className="mx-auto mb-6 max-w-md text-sm text-slate-600">
            ComplyVerse AI Agent is paid. Pick a plan on the pricing page to unlock PolicyAgent and ComplyAgent reasoning.
            You&apos;ll see a second pricing prompt before you approve and execute runs against Main GRC.
          </p>
          <Link
            href="/pricing?redirect=%2F"
            className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-indigo-700"
          >
            <Sparkles className="h-4 w-4" /> See plans and activate
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="rounded-xl border border-blue-200 bg-gradient-to-r from-blue-50 to-indigo-50 p-6">
        <h1 className="text-2xl font-semibold text-gray-900">AI Agent Workspace</h1>
        <p className="mt-1 text-sm text-gray-700">
          Two independent AI agents. Each has its own reasoning view and activity log here. Execution opens in Main GRC.
        </p>
        <div className="mt-3 flex items-center gap-2 text-xs text-gray-600">
          <span className={`inline-flex h-2 w-2 rounded-full ${healthQuery.data?.grc_connection === 'connected' ? 'bg-emerald-500' : 'bg-amber-500'}`} />
          Main GRC: {healthQuery.data?.grc_connection || 'checking'}
          <span className="mx-2 text-gray-300">·</span>
          <span className={`inline-flex h-2 w-2 rounded-full ${healthQuery.data?.openai_authenticated ? 'bg-emerald-500' : 'bg-amber-500'}`} />
          OpenAI: {healthQuery.data?.openai_authenticated ? 'ready' : 'unconfigured'}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        {/* PolicyAgent Tile */}
        <div className="flex flex-col rounded-xl border border-indigo-200 bg-white p-6 shadow-sm">
          <div className="flex items-start justify-between">
            <div className="flex items-center gap-3">
              <div className="flex h-12 w-12 items-center justify-center rounded-lg bg-indigo-600 text-white">
                <Brain className="h-6 w-6" />
              </div>
              <div>
                <h2 className="text-xl font-semibold text-gray-900">PolicyAgent</h2>
                <p className="text-sm text-gray-600">Policy reasoning &amp; gap analysis</p>
              </div>
            </div>
            <span className="rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-indigo-700">
              Reasoning
            </span>
          </div>

          <p className="mt-4 text-sm text-gray-700">
            Upload or pick a policy, run AI gap analysis against framework controls, and inspect the reasoning trace.
            Execution (remediation) happens in Main GRC&apos;s gap-analysis page.
          </p>

          <div className="mt-4 grid grid-cols-2 gap-3 text-sm">
            <div className="rounded-lg border border-gray-200 bg-gray-50 p-3">
              <p className="text-xs text-gray-600">Policy Reasoning Runs</p>
              <p className="mt-0.5 text-xl font-semibold text-gray-900">{policyRuns.length}</p>
            </div>
            <div className="rounded-lg border border-gray-200 bg-gray-50 p-3">
              <p className="text-xs text-gray-600">Last Run</p>
              <p className="mt-0.5 truncate text-sm font-semibold text-gray-900">
                {policyRuns[0]?.intent ? String(policyRuns[0].intent).replace(/_/g, ' ') : '-'}
              </p>
            </div>
          </div>

          <div className="mt-4 flex flex-wrap gap-2">
            <Link href="/policy-agent" className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700">
              Open Reasoning
              <ArrowRight className="h-4 w-4" />
            </Link>
            <Link href="/policy-agent/activity" className="inline-flex items-center gap-2 rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50">
              <Activity className="h-4 w-4" />
              Activity
            </Link>
            <a
              href={`${GRC_FRONTEND_URL}/governance/documents`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-2 rounded-lg border border-indigo-300 bg-white px-4 py-2 text-sm font-medium text-indigo-700 hover:bg-indigo-50"
            >
              <ExternalLink className="h-4 w-4" />
              Execute in Main GRC
            </a>
          </div>
        </div>

        {/* ComplyAgent Tile */}
        <div className="flex flex-col rounded-xl border border-emerald-200 bg-white p-6 shadow-sm">
          <div className="flex items-start justify-between">
            <div className="flex items-center gap-3">
              <div className="flex h-12 w-12 items-center justify-center rounded-lg bg-emerald-600 text-white">
                <FileCheck2 className="h-6 w-6" />
              </div>
              <div>
                <h2 className="text-xl font-semibold text-gray-900">ComplyAgent</h2>
                <p className="text-sm text-gray-600">Evidence linking &amp; framework coverage</p>
              </div>
            </div>
            <span className="rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-emerald-700">
              Reasoning
            </span>
          </div>

          <p className="mt-4 text-sm text-gray-700">
            Two-part reasoning: (1) pick an evidence file → see which framework controls + policies it covers;
            (2) pick a framework → see which controls still need evidence. Execution opens in Main GRC.
          </p>

          <div className="mt-4 grid grid-cols-2 gap-3 text-sm">
            <div className="rounded-lg border border-gray-200 bg-gray-50 p-3">
              <p className="text-xs text-gray-600">ComplyAgent Runs</p>
              <p className="mt-0.5 text-xl font-semibold text-gray-900">{complyRuns.length}</p>
            </div>
            <div className="rounded-lg border border-gray-200 bg-gray-50 p-3">
              <p className="text-xs text-gray-600">Last Run</p>
              <p className="mt-0.5 truncate text-sm font-semibold text-gray-900">
                {complyRuns[0]?.intent ? String(complyRuns[0].intent).replace(/_/g, ' ') : '-'}
              </p>
            </div>
          </div>

          <div className="mt-4 flex flex-wrap gap-2">
            <Link href="/comply-agent" className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-700">
              Open Reasoning
              <ArrowRight className="h-4 w-4" />
            </Link>
            <Link href="/comply-agent/activity" className="inline-flex items-center gap-2 rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50">
              <Activity className="h-4 w-4" />
              Activity
            </Link>
            <a
              href={`${GRC_FRONTEND_URL}/agentic/comply-agent/evidence`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-2 rounded-lg border border-emerald-300 bg-white px-4 py-2 text-sm font-medium text-emerald-700 hover:bg-emerald-50"
            >
              <ExternalLink className="h-4 w-4" />
              Execute in Main GRC
            </a>
          </div>
        </div>
      </div>

      <div className="rounded-xl border border-gray-200 bg-white p-4 text-xs text-gray-600">
        <ShieldCheck className="mr-1 inline h-3.5 w-3.5 text-gray-500" />
        These two agents are independent. They do not share runs, activity, or state.
      </div>
    </div>
  );
}
