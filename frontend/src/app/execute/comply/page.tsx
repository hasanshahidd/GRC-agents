'use client';

import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ArrowLeft, FileText, Layers, Lock, Play, ShieldCheck, Sparkles } from 'lucide-react';
import { agenticApi, entitlementApi, frameworkApi, governanceApi, handoffApi } from '@/lib/api';

export default function ExecuteComplyPage() {
  const router = useRouter();
  const [hasMounted, setHasMounted] = useState(false);
  const [hasEntitlement, setHasEntitlement] = useState(false);
  const [selectedDocId, setSelectedDocId] = useState<number | null>(null);

  useEffect(() => {
    setHasMounted(true);
    setHasEntitlement(entitlementApi.has());
  }, []);

  const docsQuery = useQuery({
    queryKey: ['comply-docs'],
    queryFn: async () => {
      const r = await governanceApi.getDocuments({ limit: 100 });
      const data = r.data as any;
      if (Array.isArray(data)) return data;
      return data?.items || [];
    },
    enabled: hasEntitlement,
  });

  const frameworksQuery = useQuery({
    queryKey: ['comply-frameworks'],
    queryFn: async () => {
      const r = await frameworkApi.getFrameworks();
      const data = r.data as any;
      const items = Array.isArray(data) ? data : data?.items || data?.frameworks || [];
      return items;
    },
    enabled: hasEntitlement,
  });

  const handoffIndexQuery = useQuery({
    queryKey: ['comply-handoff-index', selectedDocId],
    queryFn: async () => {
      if (!selectedDocId) return null;
      const r = await handoffApi.getDocumentIndex(selectedDocId);
      return r.data as any;
    },
    enabled: !!selectedDocId,
  });

  const coverageRows = useMemo(() => {
    const runs = handoffIndexQuery.data?.runs || [];
    const frameworks = frameworksQuery.data || [];
    return frameworks.map((fw: any) => {
      const fwId = fw.id;
      const match = runs.find((r: any) => {
        // Heuristic: match by document having reasoning run; deeper match comes from bundle.
        return r.task_key === 'gap_detect' || r.task_key === 'document_full_analysis';
      });
      return {
        framework_id: fwId,
        framework_name: fw.name || fw.short_code || `Framework ${fwId}`,
        mapped: !!match,
        latest_run_id: match?.id,
        status: match?.status || 'not_mapped',
      };
    });
  }, [handoffIndexQuery.data, frameworksQuery.data]);

  if (!hasMounted) return null;

  if (!hasEntitlement) {
    const here = typeof window !== 'undefined' ? window.location.pathname : '/execute/comply';
    return (
      <div className="mx-auto max-w-2xl px-6 py-16">
        <div className="rounded-2xl border border-indigo-200 bg-gradient-to-br from-indigo-50 to-white p-8 text-center shadow-sm">
          <Lock className="mx-auto mb-4 h-10 w-10 text-indigo-600" />
          <h1 className="mb-2 text-2xl font-bold text-slate-900">ComplyAgent execution is paid</h1>
          <p className="mb-6 text-slate-600">
            Framework and evidence mapping execution runs against Main GRC. Activate a plan to turn reasoning into
            executed mappings.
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
            <span>ComplyAgent execution</span>
          </div>
          <h1 className="text-2xl font-bold text-slate-900">ComplyAgent — framework &amp; evidence mapping</h1>
          <p className="mt-1 text-sm text-slate-600">
            Map policies against uploaded frameworks and push mappings into Main GRC. Reasoning runs come from the
            agent server; execution writes to Main GRC.
          </p>
        </div>
        <div className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-700">
          <ShieldCheck className="h-3.5 w-3.5" /> Plan: {entitlementApi.plan() || 'active'}
        </div>
      </div>

      <div className="grid gap-5 lg:grid-cols-3">
        <div className="lg:col-span-1">
          <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
            <h2 className="mb-3 text-sm font-semibold text-slate-900">Pick a policy document</h2>
            <ul className="max-h-[60vh] space-y-1 overflow-y-auto pr-1">
              {(docsQuery.data || []).map((d: any) => (
                <li key={d.id}>
                  <button
                    onClick={() => setSelectedDocId(d.id)}
                    className={`w-full rounded-lg border px-3 py-2 text-left text-sm transition-all ${
                      selectedDocId === d.id
                        ? 'border-indigo-500 bg-indigo-50 ring-1 ring-indigo-300'
                        : 'border-slate-200 hover:bg-slate-50'
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      <FileText className="h-3.5 w-3.5 text-slate-400" />
                      <span className="truncate font-medium">{d.title}</span>
                    </div>
                    <div className="text-xs text-slate-500">#{d.id} • {d.status || d.doc_type}</div>
                  </button>
                </li>
              ))}
              {docsQuery.data && docsQuery.data.length === 0 && (
                <li className="rounded-lg border border-dashed border-slate-300 p-3 text-xs text-slate-500">
                  No policy documents yet in Main GRC.
                </li>
              )}
            </ul>
          </div>
        </div>

        <div className="space-y-5 lg:col-span-2">
          {!selectedDocId ? (
            <div className="rounded-xl border border-dashed border-slate-300 p-8 text-center text-slate-500">
              Pick a policy on the left to see coverage across frameworks.
            </div>
          ) : (
            <div className="rounded-xl border border-slate-200 bg-white shadow-sm">
              <div className="border-b border-slate-200 p-4">
                <h2 className="text-sm font-semibold text-slate-900">
                  Framework coverage for policy #{selectedDocId}
                </h2>
                <p className="text-xs text-slate-500">
                  Each row maps a framework against this policy. Click Execute to push the mapping into Main GRC.
                </p>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="bg-slate-50 text-left text-xs uppercase tracking-wider text-slate-500">
                    <tr>
                      <th className="px-4 py-2">Framework</th>
                      <th className="px-4 py-2">Reasoning status</th>
                      <th className="px-4 py-2">Latest run</th>
                      <th className="px-4 py-2 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {coverageRows.map((row: any) => (
                      <tr key={row.framework_id} className="border-t border-slate-100">
                        <td className="px-4 py-2">
                          <div className="flex items-center gap-2">
                            <Layers className="h-3.5 w-3.5 text-slate-400" />
                            <span className="font-medium">{row.framework_name}</span>
                          </div>
                        </td>
                        <td className="px-4 py-2">
                          <span
                            className={`rounded-full px-2 py-0.5 text-xs font-semibold ${
                              row.status === 'completed'
                                ? 'bg-emerald-100 text-emerald-700'
                                : row.status === 'not_mapped'
                                ? 'bg-slate-100 text-slate-500'
                                : 'bg-amber-100 text-amber-700'
                            }`}
                          >
                            {row.status}
                          </span>
                        </td>
                        <td className="px-4 py-2 text-xs">
                          {row.latest_run_id ? `#${row.latest_run_id}` : '—'}
                        </td>
                        <td className="px-4 py-2 text-right">
                          {row.latest_run_id ? (
                            <button
                              onClick={async () => {
                                try {
                                  await agenticApi.executePlan(row.latest_run_id, {
                                    comments: `execute comply mapping for framework ${row.framework_id}`,
                                  });
                                  window.alert('Execution dispatched. Check Activity for results.');
                                } catch (err: any) {
                                  window.alert(err?.response?.data?.detail || 'Execution failed');
                                }
                              }}
                              className="inline-flex items-center gap-1 rounded-md bg-indigo-600 px-3 py-1 text-xs font-semibold text-white hover:bg-indigo-700"
                            >
                              <Play className="h-3.5 w-3.5" /> Execute
                            </button>
                          ) : (
                            <Link
                              href="/"
                              className="text-xs text-slate-500 hover:text-slate-900"
                            >
                              Run reasoning first
                            </Link>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
