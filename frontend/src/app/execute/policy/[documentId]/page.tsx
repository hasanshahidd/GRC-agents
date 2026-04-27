'use client';

import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import {
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  Loader2,
  Play,
  Sparkles,
  ShieldCheck,
  Lock,
  FileText,
} from 'lucide-react';
import {
  agenticApi,
  entitlementApi,
  governanceApi,
  handoffApi,
} from '@/lib/api';

interface ExecutePolicyPageProps {
  params: { documentId: string };
}

function severityRank(value?: string) {
  const v = String(value || '').toLowerCase();
  if (v === 'critical') return 4;
  if (v === 'high') return 3;
  if (v === 'medium') return 2;
  return 1;
}

export default function ExecutePolicyPage({ params }: ExecutePolicyPageProps) {
  const router = useRouter();
  const search = useSearchParams();
  const queryClient = useQueryClient();
  const documentId = Number(params.documentId);

  const [hasEntitlement, setHasEntitlement] = useState(false);
  const [hasMounted, setHasMounted] = useState(false);
  const [selectedRunId, setSelectedRunId] = useState<number | null>(
    search.get('runId') ? Number(search.get('runId')) : null,
  );
  const [executionResult, setExecutionResult] = useState<any | null>(null);
  const [executionError, setExecutionError] = useState<string | null>(null);

  useEffect(() => {
    setHasMounted(true);
    setHasEntitlement(entitlementApi.has());
  }, []);

  const documentQuery = useQuery({
    queryKey: ['execute-policy-document', documentId],
    queryFn: async () => {
      const r = await governanceApi.getDocument(documentId);
      return r.data as any;
    },
    enabled: Number.isFinite(documentId) && documentId > 0,
  });

  const handoffIndexQuery = useQuery({
    queryKey: ['execute-policy-handoff-index', documentId],
    queryFn: async () => {
      const r = await handoffApi.getDocumentIndex(documentId);
      return r.data as any;
    },
    enabled: Number.isFinite(documentId) && documentId > 0,
  });

  const runsForDoc = useMemo(() => (handoffIndexQuery.data?.runs || []) as any[], [handoffIndexQuery.data]);

  useEffect(() => {
    if (!selectedRunId && runsForDoc.length > 0) {
      setSelectedRunId(runsForDoc[0].id);
    }
  }, [runsForDoc, selectedRunId]);

  const bundleQuery = useQuery({
    queryKey: ['execute-policy-handoff', selectedRunId],
    queryFn: async () => {
      if (!selectedRunId) return null;
      const r = await handoffApi.getRunBundle(selectedRunId);
      return r.data as any;
    },
    enabled: !!selectedRunId,
  });

  const findings = useMemo(() => {
    const trace = bundleQuery.data?.trace || {};
    const detailed = Array.isArray(trace?.detailed_results)
      ? trace.detailed_results
      : Array.isArray(trace?.component_traces?.gap_detect?.detailed_results)
      ? trace.component_traces.gap_detect.detailed_results
      : [];
    const rows: any[] = [];
    for (const fr of detailed) {
      const fwName = fr?.framework_name || 'Framework';
      for (const f of fr.findings || []) {
        const status = String(f?.compliance_status || '').toLowerCase();
        if (status === 'fully_compliant' || status === 'not_applicable') continue;
        rows.push({
          framework_name: fwName,
          clause_reference: f?.clause_reference,
          clause_title: f?.clause_title,
          risk_severity: f?.risk_severity,
          recommendation: f?.remediation_recommendation || f?.recommendation,
          status,
        });
      }
    }
    rows.sort((a, b) => severityRank(b.risk_severity) - severityRank(a.risk_severity));
    return rows;
  }, [bundleQuery.data]);

  const executeMutation = useMutation({
    mutationFn: async () => {
      if (!selectedRunId) throw new Error('No run selected');
      setExecutionError(null);
      const res = await agenticApi.executePlan(selectedRunId, { comments: 'executed from execute/policy page' });
      return res.data;
    },
    onSuccess: (data: any) => {
      setExecutionResult(data);
      queryClient.invalidateQueries({ queryKey: ['execute-policy-handoff', selectedRunId] });
      queryClient.invalidateQueries({ queryKey: ['execute-policy-handoff-index', documentId] });
    },
    onError: (err: any) => {
      setExecutionError(err?.response?.data?.detail || err?.message || 'Execution failed');
    },
  });

  if (!hasMounted) return null;

  // ------------------------------------------------------------------
  // Entitlement gate -- hand off to pricing if user hasn't bought.
  // ------------------------------------------------------------------
  if (!hasEntitlement) {
    const here = typeof window !== 'undefined' ? window.location.pathname + window.location.search : '/';
    return (
      <div className="mx-auto max-w-2xl px-6 py-16">
        <div className="rounded-2xl border border-indigo-200 bg-gradient-to-br from-indigo-50 to-white p-8 text-center shadow-sm">
          <Lock className="mx-auto mb-4 h-10 w-10 text-indigo-600" />
          <h1 className="mb-2 text-2xl font-bold text-slate-900">Execution is a paid feature</h1>
          <p className="mb-6 text-slate-600">
            You&apos;ve completed reasoning for this policy. To execute (run gap analysis in Main GRC, draft updates,
            and trigger review workflows), activate a plan.
          </p>
          <button
            onClick={() => router.push(`/pricing?redirect=${encodeURIComponent(here)}`)}
            className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-indigo-700"
          >
            <Sparkles className="h-4 w-4" /> See plans and activate
          </button>
          <div className="mt-6">
            <Link href="/" className="text-sm text-slate-500 hover:text-slate-900">
              ← Back to workspace
            </Link>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-6xl px-6 py-6">
      <div className="mb-6 flex items-center justify-between">
        <div>
          <div className="mb-2 flex items-center gap-2 text-sm text-slate-500">
            <Link href="/" className="inline-flex items-center gap-1 hover:text-slate-900">
              <ArrowLeft className="h-3.5 w-3.5" /> Workspace
            </Link>
            <span>/</span>
            <span>Policy execution</span>
          </div>
          <h1 className="text-2xl font-bold text-slate-900">
            {documentQuery.data?.title || `Policy #${documentId}`}
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Execute the reasoning results against Main GRC — this creates real gap findings, draft updates, and review
            workflows.
          </p>
        </div>
        <div className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-700">
          <ShieldCheck className="h-3.5 w-3.5" /> Plan: {entitlementApi.plan() || 'active'}
        </div>
      </div>

      <div className="grid gap-5 lg:grid-cols-3">
        {/* Left: reasoning runs list */}
        <div className="lg:col-span-1">
          <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
            <h2 className="mb-3 text-sm font-semibold text-slate-900">Reasoning runs</h2>
            {handoffIndexQuery.isLoading ? (
              <div className="flex h-24 items-center justify-center">
                <Loader2 className="h-5 w-5 animate-spin text-slate-400" />
              </div>
            ) : runsForDoc.length === 0 ? (
              <div className="rounded-lg border border-dashed border-slate-300 p-4 text-sm text-slate-500">
                No reasoning runs yet. Run reasoning from the workspace first.
              </div>
            ) : (
              <ul className="space-y-2">
                {runsForDoc.map((r) => (
                  <li key={r.id}>
                    <button
                      onClick={() => {
                        setSelectedRunId(r.id);
                        setExecutionResult(null);
                        setExecutionError(null);
                      }}
                      className={`w-full rounded-lg border px-3 py-2 text-left text-sm transition-all ${
                        selectedRunId === r.id
                          ? 'border-indigo-500 bg-indigo-50 ring-1 ring-indigo-300'
                          : 'border-slate-200 hover:bg-slate-50'
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-medium">Run #{r.id}</span>
                        <span
                          className={`rounded-full px-2 py-0.5 text-xs font-semibold ${
                            r.status === 'completed'
                              ? 'bg-emerald-100 text-emerald-700'
                              : r.status === 'failed'
                              ? 'bg-red-100 text-red-700'
                              : 'bg-amber-100 text-amber-700'
                          }`}
                        >
                          {r.status}
                        </span>
                      </div>
                      <div className="mt-0.5 text-xs capitalize text-slate-500">
                        {String(r.task_key).replaceAll('_', ' ')}
                      </div>
                      <div className="mt-0.5 text-[11px] text-slate-400">
                        {r.risk_level ? `risk: ${r.risk_level}` : ''} • {new Date(r.created_at).toLocaleString()}
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        {/* Right: bundle + findings + execute button */}
        <div className="space-y-5 lg:col-span-2">
          {!selectedRunId ? (
            <div className="rounded-xl border border-dashed border-slate-300 p-8 text-center text-slate-500">
              Select a reasoning run on the left to see the handoff bundle and execute.
            </div>
          ) : bundleQuery.isLoading ? (
            <div className="flex h-40 items-center justify-center">
              <Loader2 className="h-6 w-6 animate-spin text-slate-400" />
            </div>
          ) : !bundleQuery.data ? (
            <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
              Could not load the reasoning bundle for run #{selectedRunId}.
            </div>
          ) : (
            <>
              {/* Summary card */}
              <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
                <div className="mb-2 flex items-center justify-between">
                  <h2 className="text-sm font-semibold text-slate-900">Reasoning bundle</h2>
                  <span className="text-xs text-slate-400">handoff v{bundleQuery.data.handoff_version}</span>
                </div>
                <dl className="grid grid-cols-2 gap-3 text-sm md:grid-cols-4">
                  <div>
                    <dt className="text-xs text-slate-500">Task</dt>
                    <dd className="font-medium capitalize">
                      {String(bundleQuery.data.run.task_key || '').replaceAll('_', ' ')}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-slate-500">Risk</dt>
                    <dd className="font-medium capitalize">{bundleQuery.data.run.risk_level}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-slate-500">Confidence</dt>
                    <dd className="font-medium">{Number(bundleQuery.data.run.confidence || 0).toFixed(1)}%</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-slate-500">Approval</dt>
                    <dd className="font-medium capitalize">{bundleQuery.data.run.approval_status}</dd>
                  </div>
                </dl>
                {bundleQuery.data.trace?.executive_summary && (
                  <p className="mt-3 rounded-lg bg-slate-50 p-3 text-sm text-slate-700">
                    {bundleQuery.data.trace.executive_summary}
                  </p>
                )}
              </div>

              {/* Findings table */}
              <div className="rounded-xl border border-slate-200 bg-white shadow-sm">
                <div className="flex items-center justify-between border-b border-slate-200 p-4">
                  <div>
                    <h2 className="text-sm font-semibold text-slate-900">
                      Policy ↔ Framework gaps ({findings.length})
                    </h2>
                    <p className="text-xs text-slate-500">
                      What the reasoning found — these are the items execution will push into Main GRC.
                    </p>
                  </div>
                  <button
                    onClick={() => executeMutation.mutate()}
                    disabled={executeMutation.isPending}
                    className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:bg-indigo-400"
                  >
                    {executeMutation.isPending ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Play className="h-4 w-4" />
                    )}
                    Execute in Main GRC
                  </button>
                </div>
                {findings.length === 0 ? (
                  <div className="flex items-center justify-center gap-2 p-8 text-sm text-slate-500">
                    <CheckCircle2 className="h-4 w-4 text-emerald-500" /> No actionable gaps in this run.
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead className="bg-slate-50 text-left text-xs uppercase tracking-wider text-slate-500">
                        <tr>
                          <th className="px-4 py-2">Framework</th>
                          <th className="px-4 py-2">Clause</th>
                          <th className="px-4 py-2">Severity</th>
                          <th className="px-4 py-2">Status</th>
                          <th className="px-4 py-2">Recommendation</th>
                        </tr>
                      </thead>
                      <tbody>
                        {findings.slice(0, 50).map((f, idx) => (
                          <tr key={`${f.clause_reference}-${idx}`} className="border-t border-slate-100">
                            <td className="px-4 py-2 font-medium">{f.framework_name}</td>
                            <td className="px-4 py-2">
                              <div className="font-mono text-xs">{f.clause_reference}</div>
                              <div className="text-xs text-slate-500">{f.clause_title}</div>
                            </td>
                            <td className="px-4 py-2">
                              <span
                                className={`rounded-full px-2 py-0.5 text-xs font-semibold capitalize ${
                                  f.risk_severity === 'high' || f.risk_severity === 'critical'
                                    ? 'bg-red-100 text-red-700'
                                    : f.risk_severity === 'medium'
                                    ? 'bg-amber-100 text-amber-700'
                                    : 'bg-slate-100 text-slate-700'
                                }`}
                              >
                                {f.risk_severity || 'low'}
                              </span>
                            </td>
                            <td className="px-4 py-2 text-xs capitalize">{String(f.status).replaceAll('_', ' ')}</td>
                            <td className="px-4 py-2 text-xs text-slate-600">{f.recommendation || '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {/* Execution result */}
              {executionError && (
                <div className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">
                  <AlertCircle className="mt-0.5 h-4 w-4 flex-shrink-0" />
                  <div>
                    <p className="font-semibold">Execution failed</p>
                    <p>{executionError}</p>
                  </div>
                </div>
              )}
              {executionResult && (
                <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-900">
                  <div className="mb-2 flex items-center gap-2 font-semibold">
                    <CheckCircle2 className="h-4 w-4" /> Execution complete
                  </div>
                  <p className="mb-2">
                    Status: <span className="font-mono">{executionResult.status}</span>
                  </p>
                  {Array.isArray(executionResult.results) && executionResult.results.length > 0 && (
                    <ul className="space-y-1">
                      {executionResult.results.map((r: any, idx: number) => (
                        <li key={idx} className="flex items-start gap-2">
                          <FileText className="mt-0.5 h-3.5 w-3.5" />
                          <span>
                            <span className="font-mono">{r.action_name}</span>{' '}
                            <span className="text-emerald-700">→ {r.status}</span>
                            {r.message ? <span className="text-emerald-700"> — {r.message}</span> : null}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
