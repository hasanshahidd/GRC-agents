'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Brain, Loader2, Play, Sparkles, Upload, FileText, X, Check } from 'lucide-react';
import { AgentActivityPage } from '@/components/AgentActivity';
import { agentExtraApi, agenticApi, frameworkApi, governanceApi } from '@/lib/api';
import { EntitlementGate } from '@/components/EntitlementGate';
import ProcessingOverlay from '@/components/ProcessingOverlay';
import { useRunOrchestrator } from '@/hooks/useRunOrchestrator';

// Document types — kept in sync with Main GRC's doc-type filter
// (Policy, Standard, Procedure, Guideline, Charter, Framework).
const DOC_TYPES = [
  { value: 'all', label: 'All Types' },
  { value: 'policy', label: 'Policy' },
  { value: 'standard', label: 'Standard' },
  { value: 'procedure', label: 'Procedure' },
  { value: 'guideline', label: 'Guideline' },
  { value: 'charter', label: 'Charter' },
  { value: 'framework', label: 'Framework' },
] as const;

interface PolicyDocumentItem {
  id: number;
  title: string;
  doc_type: string;
  status: string;
  owner_name?: string | null;
  updated_at?: string;
  has_file?: boolean;
}

interface DocumentListResponse {
  items: PolicyDocumentItem[];
  total: number;
}

interface FrameworkItem {
  id: number;
  name?: string;
  short_code?: string;
  framework_type?: string;
  upload_status?: string;
  is_active?: boolean;
}

function PolicyAgentReasoningContent() {
  const queryClient = useQueryClient();

  const [selectedRunId, setSelectedRunId] = useState<number | null>(null);
  const [selectedPolicyId, setSelectedPolicyId] = useState<number | null>(null);
  const [uploadTitle, setUploadTitle] = useState('');
  const [uploadDescription, setUploadDescription] = useState('');
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadDocType, setUploadDocType] = useState<string>('policy');
  const [docTypeFilter, setDocTypeFilter] = useState<string>('all');
  const [activePane, setActivePane] = useState<'launch' | 'activity'>('launch');
  const [isRunModalOpen, setIsRunModalOpen] = useState(false);
  const [modalPolicyId, setModalPolicyId] = useState<number | null>(null);
  const [modalFrameworkIds, setModalFrameworkIds] = useState<number[]>([]);
  const [modalDocTypeFilter, setModalDocTypeFilter] = useState<string>('all');

  const policiesQuery = useQuery<DocumentListResponse>({
    queryKey: ['policy-agent-policies'],
    queryFn: async (): Promise<DocumentListResponse> => {
      const response = await governanceApi.getDocuments({
        limit: 100, sort_by: 'updated_at', sort_order: 'desc',
      });
      const rawData: unknown = response.data;
      if (Array.isArray(rawData)) return { items: rawData as PolicyDocumentItem[], total: rawData.length };
      const data = rawData && typeof rawData === 'object' ? (rawData as Record<string, unknown>) : {};
      return { items: Array.isArray(data.items) ? (data.items as PolicyDocumentItem[]) : [], total: Number(data.total || 0) };
    },
  });

  const filteredPolicies = useMemo(() => {
    const items = policiesQuery.data?.items || [];
    if (docTypeFilter === 'all') return items;
    return items.filter((p) => String(p.doc_type || '').toLowerCase() === docTypeFilter);
  }, [policiesQuery.data, docTypeFilter]);

  const modalFilteredPolicies = useMemo(() => {
    const items = policiesQuery.data?.items || [];
    if (modalDocTypeFilter === 'all') return items;
    return items.filter((p) => String(p.doc_type || '').toLowerCase() === modalDocTypeFilter);
  }, [policiesQuery.data, modalDocTypeFilter]);

  const runsQuery = useQuery({
    queryKey: ['policy-agent-runs'],
    queryFn: async () => {
      const r = await agenticApi.listRuns({ limit: 25 });
      const all = (r.data || []) as any[];
      return all.filter((run) => String(run?.module || '').toLowerCase() === 'policy');
    },
  });

  const frameworksQuery = useQuery({
    queryKey: ['policy-agent-frameworks'],
    queryFn: async () => {
      const response = await frameworkApi.getFrameworks();
      const data = response.data as any;
      const items = Array.isArray(data) ? data : data?.items || data?.frameworks || [];
      return (items as FrameworkItem[]).filter((item) => item?.is_active && (item?.upload_status === 'parsed' || item?.upload_status === 'published'));
    },
  });

  const pendingQuery = useQuery({
    queryKey: ['policy-agent-pending-count'],
    queryFn: async () => { const r = await agenticApi.getPendingApprovalsCount(); return r.data as any; },
  });

  const healthQuery = useQuery({
    queryKey: ['policy-agent-health'],
    queryFn: async () => {
      const r = await agentExtraApi.health();
      return r.data as any;
    },
    refetchInterval: 15000,
  });

  const effectiveRunId = selectedRunId || (Array.isArray(runsQuery.data) && runsQuery.data.length > 0 ? Number(runsQuery.data[0].id) : null);

  const runDetailQuery = useQuery({
    queryKey: ['policy-agent-run-detail', effectiveRunId],
    queryFn: async () => { const r = await agenticApi.getRun(Number(effectiveRunId)); return r.data as any; },
    enabled: Number.isFinite(Number(effectiveRunId)) && Number(effectiveRunId) > 0,
    refetchInterval: activePane === 'activity' ? 4000 : false,
    refetchOnWindowFocus: true,
  });

  useEffect(() => {
    if (activePane !== 'activity') return;
    const timer = setInterval(() => { runsQuery.refetch(); pendingQuery.refetch(); }, 4000);
    return () => clearInterval(timer);
  }, [activePane]);

  const uploadPolicyMutation = useMutation({
    mutationFn: async () => {
      if (!uploadFile) throw new Error('Choose a file.');
      if (!uploadTitle.trim()) throw new Error('Enter a title.');
      const formData = new FormData();
      formData.append('file', uploadFile);
      formData.append('title', uploadTitle.trim());
      formData.append('doc_type', uploadDocType || 'policy');
      formData.append('description', uploadDescription.trim());
      formData.append('classification', 'internal');
      return governanceApi.uploadDocumentWithFile(formData);
    },
    onSuccess: async (response: any) => {
      const createdId = Number(response?.data?.id || 0);
      setUploadTitle(''); setUploadDescription(''); setUploadFile(null);
      policiesQuery.refetch();
      if (createdId > 0) {
        setSelectedPolicyId(createdId);
        await runOrchestrator.run({
          documentId: createdId,
          intent: 'document_full_analysis',
        });
      }
    },
  });

  const runOrchestrator = useRunOrchestrator();

  useEffect(() => {
    if (runOrchestrator.lastResult?.runId) {
      setSelectedRunId(runOrchestrator.lastResult.runId);
      setActivePane('activity');
      runsQuery.refetch();
      pendingQuery.refetch();
      // Auto-dismiss the "All done" overlay after a brief moment so the user
      // lands on the activity tab with the new run already expanded. The
      // session detail there shows the Approval needed CTA → user goes
      // through the proper reasoning → approve → execute → gap-analysis
      // flow instead of jumping straight to /gap-analysis. (The /gap-analysis
      // page is still reachable via the "Gap Analysis" link in the inline
      // run controls or after execution.)
      const t = setTimeout(() => runOrchestrator.close(), 1500);
      return () => clearTimeout(t);
    }
  }, [runOrchestrator.lastResult?.runId]);

  const runContextSummary = useMemo(() => {
    const detail = runDetailQuery.data;
    const plans = Array.isArray(detail?.plans) ? detail.plans : [];
    const runId = Number(detail?.run?.id || 0);
    const planTraceRunId = Number(plans[0]?.trace?.orchestrator_run_id || 0);
    return { runId, planTraceRunId };
  }, [runDetailQuery.data]);

  // Execution flow now happens inline: Approve from /pending-approvals,
  // click Execute, gap findings render in the agent UI.

  return (
    <div className="space-y-6">
      {/* Header Banner */}
      <div className="rounded-xl border border-indigo-200 bg-gradient-to-r from-indigo-50 to-blue-50 p-6">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-indigo-600 text-white">
              <Brain className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-2xl font-semibold text-gray-900">PolicyAgent · Reasoning</h1>
              <p className="mt-1 text-sm text-gray-700">
                Upload or pick a policy, run AI gap analysis, and review the reasoning trace. Execution opens in Main GRC.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Link href="/policy-agent/approvals" className="btn-primary inline-flex items-center gap-2">
              <Play className="h-4 w-4" />
              Open PolicyAgent Approvals
            </Link>
          </div>
        </div>
      </div>

      {healthQuery.data?.grc_connection !== 'connected' && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-amber-900">
          <p className="text-sm font-semibold">Main GRC is currently disconnected</p>
          <p className="mt-1 text-sm">
            Reasoning is running in preparation mode with safe fallback data. Policy reads/writes will activate once Main GRC is reachable.
          </p>
        </div>
      )}

      {/* Stat Cards */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <div className="stat-card">
          <p className="stat-label">Policy Reasoning Runs</p>
          <p className="stat-value">{Array.isArray(runsQuery.data) ? runsQuery.data.length : 0}</p>
        </div>
        <div className="stat-card">
          <p className="stat-label">Pending Approvals</p>
          <p className="stat-value">{Number(pendingQuery.data?.count || 0)}</p>
        </div>
        <div className="stat-card">
          <p className="stat-label">Context Match</p>
          <p className="stat-value">
            {runContextSummary.runId > 0 && runContextSummary.planTraceRunId === runContextSummary.runId ? 'Aligned' : 'Pending'}
          </p>
        </div>
      </div>

      {/* Tabs */}
      <div className="rounded-xl border border-gray-200 bg-white p-2">
        <div className="flex items-center gap-2">
          <button
            onClick={() => setActivePane('launch')}
            className={`rounded-lg px-4 py-2 text-sm font-medium ${activePane === 'launch' ? 'bg-indigo-600 text-white' : 'text-gray-700 hover:bg-gray-100'}`}
          >Reasoning Workflow</button>
          <button
            onClick={() => setActivePane('activity')}
            className={`rounded-lg px-4 py-2 text-sm font-medium ${activePane === 'activity' ? 'bg-indigo-600 text-white' : 'text-gray-700 hover:bg-gray-100'}`}
          >Recent Runs</button>
        </div>
      </div>

      {/* Launch Pane */}
      {activePane === 'launch' && (
        <div className="card space-y-4">
          <div className="flex items-center gap-2">
            <Sparkles className="h-5 w-5 text-indigo-600" />
            <h2 className="text-lg font-semibold text-[var(--color-text)]">Run Policy Reasoning</h2>
          </div>
          <p className="text-sm text-[var(--color-muted)]">1) Pick or upload a policy. 2) Choose framework scope. 3) Run AI reasoning. 4) Approve in Pending Approvals, then click Execute — gap findings render here.</p>

          <div className="rounded-lg border border-indigo-200 bg-indigo-50 p-3 text-sm text-indigo-900">
            <p className="font-medium">Guided Reasoning Run</p>
            <p className="mt-1">Use the modal to select policy + framework scope, then review reasoning in Recent Runs.</p>
            <div className="mt-2 flex flex-wrap gap-2">
              <button
                onClick={() => { setModalPolicyId(Number(selectedPolicyId || 0) || null); setModalFrameworkIds([]); setIsRunModalOpen(true); }}
                className="btn-primary inline-flex items-center gap-2"
              >
                <Play className="h-4 w-4" />Launch Reasoning Run
              </button>
            </div>
          </div>

          {/* Policy List */}
          <div className="rounded-lg border border-gray-200 bg-white p-3">
            <div className="mb-2 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <FileText className="h-4 w-4 text-gray-700" />
                <p className="text-sm font-medium text-gray-900">Available Documents</p>
              </div>
              <select
                value={docTypeFilter}
                onChange={(e) => setDocTypeFilter(e.target.value)}
                className="rounded-md border border-gray-300 bg-white px-2 py-1 text-xs text-gray-900 focus:border-indigo-500 focus:outline-none"
              >
                {DOC_TYPES.map((t) => (
                  <option key={t.value} value={t.value}>{t.label}</option>
                ))}
              </select>
            </div>
            {policiesQuery.isLoading ? (
              <div className="flex h-20 items-center justify-center"><Loader2 className="h-5 w-5 animate-spin text-indigo-600" /></div>
            ) : filteredPolicies.length === 0 ? (
              <div className="text-sm text-gray-600">
                {docTypeFilter === 'all' ? 'No documents found. Upload one below.' : `No ${docTypeFilter} documents found. Try a different type or upload one below.`}
              </div>
            ) : (
              <div className="max-h-52 space-y-2 overflow-y-auto pr-1">
                {filteredPolicies.map((policy) => (
                  <button
                    key={policy.id}
                    onClick={() => setSelectedPolicyId(policy.id)}
                    className={`w-full rounded-lg border px-3 py-2 text-left transition-colors ${selectedPolicyId === policy.id ? 'border-indigo-500 bg-indigo-50' : 'border-gray-200 bg-white hover:bg-gray-50'}`}
                  >
                    <p className="text-sm font-medium text-gray-900">{policy.title}</p>
                    <p className="text-xs text-gray-600">
                      ID {policy.id}
                      {policy.doc_type ? <> · <span className="capitalize">{policy.doc_type}</span></> : null}
                      {policy.status ? <> · {String(policy.status).replace(/_/g, ' ')}</> : null}
                    </p>
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Upload */}
          <div className="rounded-lg border border-gray-200 bg-white p-3">
            <div className="mb-2 flex items-center gap-2">
              <Upload className="h-4 w-4 text-gray-700" />
              <p className="text-sm font-medium text-gray-900">Quick Upload Document</p>
            </div>
            <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
              <input value={uploadTitle} onChange={(e) => setUploadTitle(e.target.value)} className="input" placeholder="Document title" />
              <select
                value={uploadDocType}
                onChange={(e) => setUploadDocType(e.target.value)}
                className="input"
              >
                {DOC_TYPES.filter((t) => t.value !== 'all').map((t) => (
                  <option key={t.value} value={t.value}>{t.label}</option>
                ))}
              </select>
              <input type="file" accept=".pdf,.doc,.docx,.xls,.xlsx" onChange={(e) => setUploadFile(e.target.files?.[0] || null)} className="input" />
            </div>
            <textarea value={uploadDescription} onChange={(e) => setUploadDescription(e.target.value)} rows={2} className="input mt-2" placeholder="Description (optional)" />
            <div className="mt-2">
              <button onClick={() => uploadPolicyMutation.mutate()} disabled={uploadPolicyMutation.isPending} className="btn-secondary inline-flex items-center gap-2">
                {uploadPolicyMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
                Upload Document
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Activity Pane */}
      {activePane === 'activity' && (
        <div className="rounded-xl border border-gray-200 bg-white p-2">
          <AgentActivityPage
            embedded
            forceModule="policy"
            agentName="PolicyAgent"
            description="Policy reasoning runs only. Execution happens in Main GRC."
            initialRunId={selectedRunId}
          />
        </div>
      )}

      {/* Run Modal */}
      {isRunModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-2xl rounded-xl border border-gray-200 bg-white p-5 shadow-xl">
            <div className="mb-4 flex items-center justify-between">
              <div>
                <h3 className="text-lg font-semibold text-gray-900">Run Policy Reasoning</h3>
                <p className="text-sm text-gray-600">Select policy and framework scope.</p>
              </div>
              <button onClick={() => setIsRunModalOpen(false)} className="rounded-md p-1 text-gray-600 hover:bg-gray-100"><X className="h-5 w-5" /></button>
            </div>
            <div className="space-y-4">
              <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                <div className="md:col-span-1">
                  <label className="mb-1 block text-xs font-semibold uppercase tracking-wider text-gray-600">Type</label>
                  <select value={modalDocTypeFilter} onChange={(e) => { setModalDocTypeFilter(e.target.value); setModalPolicyId(null); }}
                    className="w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 focus:border-indigo-500 focus:outline-none">
                    {DOC_TYPES.map((t) => (
                      <option key={t.value} value={t.value}>{t.label}</option>
                    ))}
                  </select>
                </div>
                <div className="md:col-span-2">
                  <label className="mb-1 block text-xs font-semibold uppercase tracking-wider text-gray-600">Document</label>
                  <select value={modalPolicyId || ''} onChange={(e) => setModalPolicyId(e.target.value ? Number(e.target.value) : null)}
                    className="w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 focus:border-indigo-500 focus:outline-none">
                    <option value="">Select Document</option>
                    {modalFilteredPolicies.map((p) => <option key={p.id} value={p.id}>{p.title} (ID {p.id}{p.doc_type ? ` · ${p.doc_type}` : ''})</option>)}
                  </select>
                </div>
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold uppercase tracking-wider text-gray-600">Framework Scope</label>
                <div className="max-h-56 space-y-2 overflow-y-auto rounded-lg border border-gray-200 p-2">
                  {(frameworksQuery.data || []).length === 0 ? (
                    <p className="p-2 text-sm text-gray-600">No parsed/published frameworks available.</p>
                  ) : (frameworksQuery.data || []).map((fw) => {
                    const selected = modalFrameworkIds.includes(Number(fw.id));
                    return (
                      <button key={fw.id}
                        onClick={() => { const fwId = Number(fw.id); setModalFrameworkIds((prev) => prev.includes(fwId) ? [] : [fwId]); }}
                        className={`flex w-full items-center justify-between rounded-md border px-3 py-2 text-left ${selected ? 'border-indigo-500 bg-indigo-50' : 'border-gray-200 bg-white hover:bg-gray-50'}`}>
                        <span className="text-sm text-gray-900">{fw.name || `Framework ${fw.id}`}</span>
                        {selected && <Check className="h-4 w-4 text-indigo-600" />}
                      </button>
                    );
                  })}
                </div>
                <p className="mt-1 text-xs text-gray-600">If none selected, all active frameworks will be included.</p>
              </div>
            </div>
            <div className="mt-5 flex items-center justify-end gap-2 border-t border-gray-200 pt-4">
              <button onClick={() => setIsRunModalOpen(false)} className="btn-secondary">Cancel</button>
              <button
                onClick={async () => {
                  const docId = Number(modalPolicyId || 0);
                  if (!docId) { alert('Select a policy first.'); return; }
                  setSelectedPolicyId(docId);
                  setIsRunModalOpen(false);
                  await runOrchestrator.run({
                    documentId: docId,
                    frameworkIds: modalFrameworkIds.length > 0 ? modalFrameworkIds : undefined,
                    intent: 'document_full_analysis',
                  });
                }}
                className="btn-primary">
                <Play className="h-4 w-4" />
                Run Reasoning
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Global processing overlay */}
      <ProcessingOverlay
        open={runOrchestrator.open}
        title={runOrchestrator.title}
        subtitle={runOrchestrator.subtitle}
        steps={runOrchestrator.steps}
        error={runOrchestrator.error}
        onClose={runOrchestrator.close}
      />
    </div>
  );
}

// Page entry point — wraps the workspace in the system-access gate so that
// hitting /policy-agent without a plan redirects to /pricing first. The gate
// only redirects on missing entitlement and does not alter any other
// PolicyAgent functionality.
export default function PolicyAgentReasoningPage() {
  return (
    <EntitlementGate require="system">
      <PolicyAgentReasoningContent />
    </EntitlementGate>
  );
}
