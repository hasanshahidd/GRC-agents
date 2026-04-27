'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  ShieldCheck, ExternalLink, Loader2, Play, FileCheck2, Layers,
  AlertCircle, Search, FileText, CheckCircle2, XCircle, Upload, ScanText,
  Clock, ChevronDown, ChevronRight, Filter,
} from 'lucide-react';
import { agentExtraApi, agenticApi, complyAgentApi, entitlementApi, frameworkApi, governanceApi, GRC_FRONTEND_URL } from '@/lib/api';
import { EntitlementGate } from '@/components/EntitlementGate';
import { useExecuteOrchestrator } from '@/hooks/useExecuteOrchestrator';
import { useComplyReasonOrchestrator } from '@/hooks/useComplyReasonOrchestrator';
import ProcessingOverlay from '@/components/ProcessingOverlay';
import { Lock } from 'lucide-react';

type Pane = 'evidence' | 'framework' | 'activity';

interface EvidenceItem {
  id: number;
  name: string;
  description?: string | null;
  file_name?: string;
  file_type?: string;
  status?: string;
  ocr_status?: 'pending' | 'processing' | 'completed' | 'failed' | 'not_applicable';
  evidence_type?: string;
  quality_score?: number | null;
  control_mappings_count?: number;
  uploaded_at?: string;
  content_summary?: string | null;
}

interface FrameworkItem {
  id: number;
  name?: string;
  short_code?: string;
  upload_status?: string;
  is_active?: boolean;
}

interface ParsedControl {
  id?: number;
  clause_ref?: string;
  control_id?: string;
  title?: string;
  name?: string;
  requirement_text?: string;
  description?: string;
}

const OCR_STYLES: Record<string, { bg: string; label: string; icon: typeof ScanText }> = {
  pending: { bg: 'bg-gray-100 text-gray-700', label: 'OCR Pending', icon: Clock },
  processing: { bg: 'bg-amber-100 text-amber-800', label: 'OCR Processing', icon: Loader2 },
  completed: { bg: 'bg-emerald-100 text-emerald-700', label: 'OCR Done', icon: CheckCircle2 },
  failed: { bg: 'bg-red-100 text-red-700', label: 'OCR Failed', icon: XCircle },
  not_applicable: { bg: 'bg-gray-50 text-gray-500', label: 'N/A', icon: ScanText },
};

function qualityClass(score?: number | null) {
  if (score == null) return 'bg-gray-300';
  if (score >= 80) return 'bg-emerald-500';
  if (score >= 60) return 'bg-amber-500';
  return 'bg-red-500';
}

function pickClauseRef(c: ParsedControl): string {
  return c.clause_ref || c.control_id || (c.id != null ? `#${c.id}` : '?');
}

function pickClauseTitle(c: ParsedControl): string {
  return c.title || c.name || '';
}

function ComplyAgentReasoningPageInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();
  const executeOrchestrator = useExecuteOrchestrator();

  // Initial pane comes from ?pane=evidence|framework so the approval bounce-back
  // returns the user to the same tab they came from.
  const paneParam = searchParams.get('pane');
  const initialPane: Pane = paneParam === 'framework' || paneParam === 'activity' ? paneParam : 'evidence';
  const [activePane, setActivePane] = useState<Pane>(initialPane);

  // GRC-plan paywall gate. Tier-1 (system access) is enforced by the
  // EntitlementGate wrapper at the page-level export; this gate handles
  // Tier-2 — Run / Approve / Execute writes against Main GRC. localStorage
  // is client-only so we read after mount to avoid SSR hydration mismatch.
  const [mounted, setMounted] = useState(false);
  const [hasGrcPlan, setHasGrcPlan] = useState(false);
  // After a successful evidence-execution we surface a button to open Main
  // GRC's evidence detail. Stored in state (not auto-window.open) because
  // browsers block popups that come from a setTimeout — the click on the
  // banner button is a real user gesture and is not blocked.
  const [lastEvidenceExecute, setLastEvidenceExecute] = useState<{
    runId: number;
    evidenceId: number;
    at: string;
  } | null>(null);
  // Holds the placeholder Main GRC tab we open synchronously inside the
  // execute click handler. We navigate it to the real URL once execution
  // succeeds — bypasses popup-blocker rules that kill delayed window.open.
  const pendingMainGrcTabRef = useRef<Window | null>(null);
  useEffect(() => {
    setMounted(true);
    setHasGrcPlan(entitlementApi.hasGrcPlan());
  }, []);

  // Part 1 — Evidence Linking
  const [selectedEvidenceId, setSelectedEvidenceId] = useState<number | null>(null);
  // Inline upload state — lets the user create a new evidence file from
  // inside the picker instead of bouncing to Main GRC, uploading there,
  // and coming back. After a successful upload we auto-select the new row.
  const [uploadName, setUploadName] = useState('');
  const [uploadDescription, setUploadDescription] = useState('');
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [evidenceRunId, setEvidenceRunId] = useState<number | null>(() => {
    const r = searchParams.get('evidenceRunId');
    return r ? Number(r) || null : null;
  });
  const [evidenceFrameworkScope, setEvidenceFrameworkScope] = useState<number[]>([]);
  const [evidenceDocumentScope, setEvidenceDocumentScope] = useState<number[]>([]);
  const [evidenceSearch, setEvidenceSearch] = useState('');

  // Part 2 — Framework Coverage Gap
  const [selectedFrameworkId, setSelectedFrameworkId] = useState<number | null>(null);
  const [frameworkRunId, setFrameworkRunId] = useState<number | null>(() => {
    const r = searchParams.get('frameworkRunId');
    return r ? Number(r) || null : null;
  });

  const evidenceQuery = useQuery({
    queryKey: ['comply-agent-evidence'],
    queryFn: async () => {
      const r = await complyAgentApi.listEvidence({ page: 1, page_size: 100 });
      const data = r.data as any;
      const items = Array.isArray(data) ? data : data?.items || [];
      return items as EvidenceItem[];
    },
  });

  const frameworksQuery = useQuery({
    queryKey: ['comply-agent-frameworks'],
    queryFn: async () => {
      const r = await frameworkApi.getFrameworks();
      const data = r.data as any;
      const items = Array.isArray(data) ? data : data?.items || data?.frameworks || [];
      return (items as FrameworkItem[]).filter((f) => f?.is_active !== false);
    },
  });

  // Governance documents (policies, standards, procedures, ...) for the
  // optional "Policy scope" picker on Part 1. Lets the user narrow which
  // documents the evidence is checked against.
  const documentsQuery = useQuery({
    queryKey: ['comply-agent-documents'],
    queryFn: async () => {
      const r = await governanceApi.getDocuments({ limit: 100, sort_by: 'updated_at', sort_order: 'desc' });
      const data = r.data as any;
      const items = Array.isArray(data) ? data : data?.items || [];
      return items as Array<{ id: number; title: string; doc_type?: string; status?: string }>;
    },
  });

  const healthQuery = useQuery({
    queryKey: ['comply-agent-health'],
    queryFn: async () => {
      const r = await agentExtraApi.health();
      return r.data as any;
    },
    refetchInterval: 30000,
  });

  // Detail fetch for each side's "current run" so we can render the result panel.
  const evidenceRunDetailQuery = useQuery({
    queryKey: ['comply-agent-run-detail', evidenceRunId],
    queryFn: async () => {
      if (!evidenceRunId) return null;
      const r = await agenticApi.getRun(evidenceRunId);
      return r.data as any;
    },
    enabled: !!evidenceRunId,
    refetchInterval: (q) => {
      const status = String(q.state.data?.run?.status || '').toLowerCase();
      return status && status !== 'queued' && status !== 'running' ? false : 3000;
    },
  });

  const frameworkRunDetailQuery = useQuery({
    queryKey: ['comply-agent-run-detail', frameworkRunId],
    queryFn: async () => {
      if (!frameworkRunId) return null;
      const r = await agenticApi.getRun(frameworkRunId);
      return r.data as any;
    },
    enabled: !!frameworkRunId,
    refetchInterval: (q) => {
      const status = String(q.state.data?.run?.status || '').toLowerCase();
      return status && status !== 'queued' && status !== 'running' ? false : 3000;
    },
  });

  // Framework controls (for Part 2 result rendering — we list every control
  // and overlay the gap-result coverage flags).
  const frameworkControlsQuery = useQuery({
    queryKey: ['comply-agent-framework-controls', selectedFrameworkId],
    queryFn: async () => {
      if (!selectedFrameworkId) return [];
      const r = await complyAgentApi.getFrameworkControls(selectedFrameworkId);
      const data = r.data as any;
      const items = Array.isArray(data) ? data : data?.items || data?.controls || [];
      return items as ParsedControl[];
    },
    enabled: !!selectedFrameworkId,
  });

  const evidenceLinkMutation = useMutation({
    mutationFn: async () => {
      if (!selectedEvidenceId) throw new Error('Pick an evidence file first.');
      const r = await complyAgentApi.triggerEvidenceLink({
        evidence_id: selectedEvidenceId,
        framework_ids: evidenceFrameworkScope.length > 0 ? evidenceFrameworkScope : undefined,
        document_ids: evidenceDocumentScope.length > 0 ? evidenceDocumentScope : undefined,
      });
      return r.data as any;
    },
    onSuccess: (data: any) => {
      const runId = Number(data?.run_id || 0);
      if (runId > 0) setEvidenceRunId(runId);
    },
  });

  // Upload mutation — multipart POST to Main GRC's evidence-mgmt/upload via
  // the agent server proxy. On success: refetch the evidence list, auto-
  // select the new row, and reset the form so the picker is ready to run.
  const evidenceUploadMutation = useMutation({
    mutationFn: async () => {
      if (!uploadFile) throw new Error('Choose a file to upload.');
      const name = uploadName.trim() || uploadFile.name;
      const fd = new FormData();
      fd.append('name', name);
      if (uploadDescription.trim()) fd.append('description', uploadDescription.trim());
      fd.append('source_system', 'ComplyAgent');
      fd.append('file', uploadFile);
      const r = await complyAgentApi.uploadEvidence(fd);
      return r.data as any;
    },
    onSuccess: async (data: any) => {
      setUploadError(null);
      const newId = Number(data?.id || 0);
      // Refetch the picker so the new row appears, then auto-select it.
      await evidenceQuery.refetch();
      if (newId > 0) setSelectedEvidenceId(newId);
      // Reset form + collapse so the user lands back on the picker.
      setUploadName('');
      setUploadDescription('');
      setUploadFile(null);
      setUploadOpen(false);
    },
    onError: (err: any) => {
      const detail =
        err?.response?.data?.detail ||
        err?.response?.data?.message ||
        err?.message ||
        'Upload failed';
      setUploadError(String(detail).slice(0, 280));
    },
  });

  const frameworkGapMutation = useMutation({
    mutationFn: async () => {
      if (!selectedFrameworkId) throw new Error('Pick a framework first.');
      const r = await complyAgentApi.triggerFrameworkGap({ framework_id: selectedFrameworkId });
      return r.data as any;
    },
    onSuccess: (data: any) => {
      const runId = Number(data?.run_id || 0);
      if (runId > 0) setFrameworkRunId(runId);
    },
  });

  const filteredEvidence = useMemo(() => {
    const items = evidenceQuery.data || [];
    const q = evidenceSearch.trim().toLowerCase();
    if (!q) return items;
    return items.filter((e) => {
      const haystack = `${e.name || ''} ${e.file_name || ''} ${e.description || ''} ${e.content_summary || ''}`.toLowerCase();
      return haystack.includes(q);
    });
  }, [evidenceQuery.data, evidenceSearch]);

  // Selected evidence summary card
  const selectedEvidence = useMemo(() => {
    if (!selectedEvidenceId) return null;
    return (evidenceQuery.data || []).find((e) => e.id === selectedEvidenceId) || null;
  }, [evidenceQuery.data, selectedEvidenceId]);

  // Trace shape from main GRC's evidence_link_suggest reasoning:
  //   trace.framework_links[] = { framework_id, framework_name, control_id, clause_ref, confidence, ... }
  //   trace.policy_links[] = { document_id, document_title, statement_ref, confidence, ... }
  //   trace.uncovered_controls[] (optional) = { framework_id, control_id, evidence_required, available_in_system }
  const evidenceTrace = evidenceRunDetailQuery.data?.run?.trace || {};
  const evidenceFrameworkLinks: any[] = Array.isArray(evidenceTrace.framework_links)
    ? evidenceTrace.framework_links
    : Array.isArray(evidenceTrace?.clause_mappings)
      ? evidenceTrace.clause_mappings
      : [];
  const evidencePolicyLinks: any[] = Array.isArray(evidenceTrace.policy_links)
    ? evidenceTrace.policy_links
    : Array.isArray(evidenceTrace?.policy_statements)
      ? evidenceTrace.policy_statements
      : [];
  const evidenceMissing: any[] = Array.isArray(evidenceTrace.uncovered_controls)
    ? evidenceTrace.uncovered_controls
    : Array.isArray(evidenceTrace?.suggested_controls)
      ? evidenceTrace.suggested_controls
      : [];

  // Trace shape from main GRC's framework_evidence_gap reasoning:
  //   trace.control_status[] = { control_id, clause_ref, title, covered, evidence_ids?, evidence_required? }
  const frameworkTrace = frameworkRunDetailQuery.data?.run?.trace || {};
  const controlStatus: any[] = Array.isArray(frameworkTrace?.control_status)
    ? frameworkTrace.control_status
    : Array.isArray(frameworkTrace?.controls)
      ? frameworkTrace.controls
      : [];

  // GRC run id we forwarded the reasoning to — used for execution deep-links.
  const evidenceGrcRunId = evidenceRunDetailQuery.data?.run?.forwarded_grc_run_id;
  const frameworkGrcRunId = frameworkRunDetailQuery.data?.run?.forwarded_grc_run_id;

  const grcEvidenceUrl = `${GRC_FRONTEND_URL}/agentic/comply-agent/evidence`;
  const grcFrameworkUrl = `${GRC_FRONTEND_URL}/agentic/comply-agent/framework`;

  const lastRunIdForActivity = activePane === 'evidence'
    ? evidenceRunId
    : activePane === 'framework'
      ? frameworkRunId
      : null;

  // Reasoning-progress orchestrator. Drives the 4-step ProcessingOverlay
  // while the local OpenAI dispatcher chunks through framework controls.
  const reasonOrchestrator = useComplyReasonOrchestrator();

  // When reasoning completes, capture the run id, refresh the run-detail
  // query, and auto-dismiss the overlay so the result panel below is
  // visible. The page already scrolls into view via the result-panel render.
  useEffect(() => {
    const r = reasonOrchestrator.lastResult;
    if (!r) return;
    // Pick the right side based on what the user just ran. We infer from the
    // overlay subtitle (set by useComplyReasonOrchestrator).
    const sub = reasonOrchestrator.subtitle || '';
    if (sub.startsWith('Evidence #')) {
      setEvidenceRunId(r.runId);
      queryClient.invalidateQueries({ queryKey: ['comply-agent-run-detail', r.runId] });
    } else if (sub.startsWith('Framework #')) {
      setFrameworkRunId(r.runId);
      queryClient.invalidateQueries({ queryKey: ['comply-agent-run-detail', r.runId] });
    }
    const t = setTimeout(() => {
      reasonOrchestrator.close();
      // Small delay before scrolling so the result panel has time to render.
      setTimeout(() => {
        const panel = document.querySelector('[data-comply-result-panel]');
        if (panel && typeof panel.scrollIntoView === 'function') {
          panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      }, 200);
    }, 1500);
    return () => clearTimeout(t);
  }, [reasonOrchestrator.lastResult]);

  // Build the "Approval needed" deep-link to ComplyAgent's own approvals page
  // (the per-agent route — PolicyAgent runs do not appear there). Includes a
  // return_to so the approvals page can bounce the user back to the right tab
  // with the right runId restored.
  const buildApprovalUrl = (runId: number, pane: 'evidence' | 'framework'): string => {
    const params = new URLSearchParams({ pane });
    if (pane === 'evidence') params.set('evidenceRunId', String(runId));
    else params.set('frameworkRunId', String(runId));
    const here = `/comply-agent?${params.toString()}`;
    return `/comply-agent/approvals?return_to=${encodeURIComponent(here)}&runId=${runId}`;
  };

  // Fire the orchestrator + refresh local state after it completes.
  // Gate on the Main GRC plan — execute writes to GRC, so it requires the
  // paid tier. Send the user to /pricing if they don't have it yet.
  // For evidence runs, we ALSO open a placeholder Main GRC tab synchronously
  // (during the user gesture) and navigate it once execution completes —
  // bypasses popup blockers that would silently kill a delayed window.open.
  const startExecute = (runId: number, pane: 'evidence' | 'framework') => {
    if (mounted && !hasGrcPlan) {
      const here = `/comply-agent?pane=${pane}&${pane === 'evidence' ? 'evidenceRunId' : 'frameworkRunId'}=${runId}`;
      router.push(`/pricing?redirect=${encodeURIComponent(here)}&tier=grc`);
      return;
    }
    if (pane === 'evidence' && selectedEvidenceId && typeof window !== 'undefined') {
      try {
        const w = window.open('about:blank', `_grc_evidence_${selectedEvidenceId}`, 'noopener=no,noreferrer=no');
        if (w) {
          w.document.write(`
            <html><head><title>Opening Main GRC…</title></head>
            <body style="font-family: system-ui; padding: 40px; color: #334155;">
              <h2>⏳ Linking evidence to controls in Main GRC…</h2>
              <p>This tab will redirect to evidence #${selectedEvidenceId} when execution finishes (~10–30s).</p>
              <p style="color: #64748b; font-size: 12px;">If the page doesn't refresh in 60 seconds, close this tab and use the "Open in Main GRC" button on the agent page.</p>
            </body></html>
          `);
          pendingMainGrcTabRef.current = w;
        }
      } catch { /* popup blocked — banner button still works */ }
    }
    executeOrchestrator.run({ runId, autoApprove: false, comments: `execute via comply-agent (${pane})` });
  };

  useEffect(() => {
    const r = executeOrchestrator.lastResult;
    if (!r) return;
    queryClient.invalidateQueries({ queryKey: ['comply-agent-run-detail', r.runId] });
    queryClient.invalidateQueries({ queryKey: ['comply-agent-evidence'] });
    queryClient.invalidateQueries({ queryKey: ['comply-agent-framework-controls'] });
    if (r.runId === evidenceRunId) evidenceRunDetailQuery.refetch();
    if (r.runId === frameworkRunId) frameworkRunDetailQuery.refetch();
    // For evidence runs, set the success state so the "Open in Main GRC"
    // button is rendered in the result panel. ALSO navigate the placeholder
    // tab opened synchronously at click time to the real Main GRC URL —
    // popup blocker is bypassed because the tab itself was opened during the
    // user gesture.
    const isEvidence = r.module === 'evidence' && r.evidenceId;
    if (isEvidence) {
      setLastEvidenceExecute({ runId: r.runId, evidenceId: r.evidenceId, at: new Date().toISOString() });
      const grcUrl = `${GRC_FRONTEND_URL}/evidence/${r.evidenceId}`;
      const tab = pendingMainGrcTabRef.current;
      if (tab && !tab.closed) {
        try { tab.location.href = grcUrl; } catch { /* navigation blocked, banner button still works */ }
      }
      pendingMainGrcTabRef.current = null;
    }
    // Auto-dismiss the overlay after a beat so the user sees the freshened
    // result panel without having to close the modal manually.
    const t = setTimeout(() => executeOrchestrator.close(), 1200);
    return () => clearTimeout(t);
  }, [executeOrchestrator.lastResult]);

  return (
    <div className="space-y-6">
      {/* Header Banner */}
      <div className="rounded-xl border border-emerald-200 bg-gradient-to-r from-emerald-50 to-teal-50 p-6">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-emerald-600 text-white">
              <ShieldCheck className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-2xl font-semibold text-gray-900">ComplyAgent · Reasoning</h1>
              <p className="mt-1 text-sm text-gray-700">
                Two-part reasoning, one agent: (1) pick an evidence — see what frameworks/policies/documents it covers,
                and what's still missing. (2) pick a framework — see which controls already have evidence,
                which need new evidence (and whether candidate evidence is in system or has to be uploaded).
                Reasoning runs in Main GRC; execution writes happen there too.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Link href="/comply-agent/approvals" className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-700">
              <Play className="h-4 w-4" />
              Open ComplyAgent Approvals
            </Link>
          </div>
        </div>
      </div>

      {healthQuery.data?.grc_connection !== 'connected' && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-amber-900">
          <p className="text-sm font-semibold">Main GRC is currently disconnected</p>
          <p className="mt-1 text-sm">
            ComplyAgent reasoning runs in Main GRC, so triggers will fail until the connection returns.
          </p>
        </div>
      )}

      {/* Tabs */}
      <div className="rounded-xl border border-gray-200 bg-white p-2">
        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={() => setActivePane('evidence')}
            className={`flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-medium ${activePane === 'evidence' ? 'bg-emerald-600 text-white' : 'text-gray-700 hover:bg-gray-100'}`}
          >
            <FileCheck2 className="h-4 w-4" />
            Part 1 · Evidence Linking
          </button>
          <button
            onClick={() => setActivePane('framework')}
            className={`flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-medium ${activePane === 'framework' ? 'bg-emerald-600 text-white' : 'text-gray-700 hover:bg-gray-100'}`}
          >
            <Layers className="h-4 w-4" />
            Part 2 · Framework Coverage
          </button>
        </div>
      </div>

      {/* === PART 1 — EVIDENCE LINKING === */}
      {activePane === 'evidence' && (
        <div className="space-y-4">
          {/* Evidence picker (rich table mirroring Main GRC) */}
          <div className="rounded-xl border border-gray-200 bg-white">
            <div className="flex items-center justify-between border-b border-gray-200 p-3">
              <div className="flex items-center gap-2">
                <FileCheck2 className="h-5 w-5 text-emerald-600" />
                <h2 className="text-sm font-semibold text-gray-900">Pick evidence</h2>
                <span className="text-xs text-gray-500">{filteredEvidence.length} of {(evidenceQuery.data || []).length}</span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setUploadOpen((v) => !v)}
                  className="inline-flex items-center gap-1 rounded-md border border-emerald-300 bg-emerald-50 px-2.5 py-1 text-xs font-semibold text-emerald-800 hover:bg-emerald-100"
                  title="Upload a new evidence file without leaving this page"
                >
                  <Upload className="h-3.5 w-3.5" />
                  {uploadOpen ? 'Close upload' : 'Upload new'}
                </button>
                <div className="relative">
                  <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-gray-400" />
                  <input
                    value={evidenceSearch}
                    onChange={(e) => setEvidenceSearch(e.target.value)}
                    placeholder="Search evidence..."
                    className="rounded-md border border-gray-300 bg-white py-1 pl-7 pr-2 text-xs focus:border-emerald-500 focus:outline-none"
                  />
                </div>
              </div>
            </div>

            {/* Inline upload form. Sits between the header and the table so the
                user keeps the picker context. Multipart POST to Main GRC; on
                success the new row appears at the top of the list and is
                auto-selected, ready for Run Evidence Linking. */}
            {uploadOpen && (
              <div className="border-b border-gray-200 bg-emerald-50/40 p-3">
                <div className="grid gap-2 md:grid-cols-3">
                  <label className="text-xs">
                    <span className="block font-semibold uppercase tracking-wider text-gray-600">File</span>
                    <input
                      type="file"
                      onChange={(e) => {
                        const f = e.target.files?.[0] || null;
                        setUploadFile(f);
                        // Auto-fill name from filename if user didn't set one.
                        if (f && !uploadName.trim()) setUploadName(f.name);
                      }}
                      className="mt-1 w-full text-xs file:mr-2 file:rounded file:border-0 file:bg-emerald-600 file:px-2 file:py-1 file:text-xs file:font-semibold file:text-white hover:file:bg-emerald-700"
                    />
                  </label>
                  <label className="text-xs">
                    <span className="block font-semibold uppercase tracking-wider text-gray-600">Name</span>
                    <input
                      type="text"
                      value={uploadName}
                      onChange={(e) => setUploadName(e.target.value)}
                      placeholder="e.g. WAF Rule Export Q2"
                      className="mt-1 w-full rounded-md border border-gray-300 bg-white px-2 py-1 text-xs focus:border-emerald-500 focus:outline-none"
                    />
                  </label>
                  <label className="text-xs">
                    <span className="block font-semibold uppercase tracking-wider text-gray-600">Description (helps the AI)</span>
                    <input
                      type="text"
                      value={uploadDescription}
                      onChange={(e) => setUploadDescription(e.target.value)}
                      placeholder="What this evidence shows"
                      className="mt-1 w-full rounded-md border border-gray-300 bg-white px-2 py-1 text-xs focus:border-emerald-500 focus:outline-none"
                    />
                  </label>
                </div>
                <div className="mt-2 flex items-center justify-between gap-2">
                  <p className="text-[11px] text-gray-600">
                    {uploadFile
                      ? <>Selected: <strong>{uploadFile.name}</strong> ({(uploadFile.size / 1024).toFixed(0)} KB)</>
                      : 'Pick a file. The new evidence will be auto-selected for linking when upload finishes.'}
                  </p>
                  <button
                    type="button"
                    disabled={!uploadFile || evidenceUploadMutation.isPending}
                    onClick={() => evidenceUploadMutation.mutate()}
                    className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {evidenceUploadMutation.isPending ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Upload className="h-3.5 w-3.5" />
                    )}
                    Upload
                  </button>
                </div>
                {uploadError && (
                  <p className="mt-2 rounded border border-red-200 bg-red-50 p-2 text-[11px] text-red-700">
                    {uploadError}
                  </p>
                )}
              </div>
            )}

            {evidenceQuery.isLoading ? (
              <div className="flex h-24 items-center justify-center"><Loader2 className="h-5 w-5 animate-spin text-emerald-600" /></div>
            ) : evidenceQuery.isError ? (
              <div className="m-3 flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
                <AlertCircle className="h-4 w-4" />
                Failed to load evidence — Main GRC may be unreachable.
              </div>
            ) : filteredEvidence.length === 0 ? (
              <p className="p-3 text-sm text-gray-600">No evidence found.</p>
            ) : (
              <div className="max-h-96 overflow-auto">
                <table className="w-full text-sm">
                  <thead className="sticky top-0 z-10 bg-gray-50">
                    <tr>
                      <th className="w-8 px-2 py-2"></th>
                      <th className="px-3 py-2 text-left text-[10px] font-semibold uppercase tracking-wider text-gray-600">Evidence</th>
                      <th className="px-3 py-2 text-left text-[10px] font-semibold uppercase tracking-wider text-gray-600">Type</th>
                      <th className="px-3 py-2 text-left text-[10px] font-semibold uppercase tracking-wider text-gray-600">Status</th>
                      <th className="px-3 py-2 text-left text-[10px] font-semibold uppercase tracking-wider text-gray-600">OCR</th>
                      <th className="px-3 py-2 text-left text-[10px] font-semibold uppercase tracking-wider text-gray-600">Quality</th>
                      <th className="px-3 py-2 text-left text-[10px] font-semibold uppercase tracking-wider text-gray-600">Connections</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {filteredEvidence.map((ev) => {
                      const ocrInfo = OCR_STYLES[ev.ocr_status || 'not_applicable'] || OCR_STYLES.not_applicable;
                      const isSelected = selectedEvidenceId === ev.id;
                      return (
                        <tr
                          key={ev.id}
                          onClick={() => setSelectedEvidenceId(ev.id)}
                          className={`cursor-pointer ${isSelected ? 'bg-emerald-50 hover:bg-emerald-100' : 'hover:bg-gray-50'}`}
                        >
                          <td className="px-2 py-2 align-top">
                            <input type="radio" checked={isSelected} readOnly className="text-emerald-600 focus:ring-emerald-500" />
                          </td>
                          <td className="px-3 py-2 align-top">
                            <div className="flex items-start gap-2">
                              <FileText className="mt-0.5 h-4 w-4 flex-shrink-0 text-emerald-600" />
                              <div className="min-w-0">
                                <p className={`truncate text-sm font-medium ${isSelected ? 'text-emerald-700' : 'text-gray-900'}`} title={ev.name}>
                                  {ev.name}
                                </p>
                                <p className="truncate text-xs text-gray-500">{ev.description || 'No description'}</p>
                              </div>
                            </div>
                          </td>
                          <td className="px-3 py-2 align-top text-sm text-gray-700 capitalize">{ev.evidence_type || 'Document'}</td>
                          <td className="px-3 py-2 align-top">
                            <span className="inline-flex items-center rounded-full bg-gray-100 px-2 py-0.5 text-[10px] font-semibold capitalize text-gray-700">
                              {ev.status || '-'}
                            </span>
                          </td>
                          <td className="px-3 py-2 align-top">
                            <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-semibold ${ocrInfo.bg}`}>
                              {ocrInfo.label}
                            </span>
                          </td>
                          <td className="px-3 py-2 align-top">
                            {ev.quality_score == null ? (
                              <span className="text-xs text-gray-400">-</span>
                            ) : (
                              <div className="flex items-center gap-2">
                                <div className="h-1.5 w-12 overflow-hidden rounded-full bg-gray-200">
                                  <div className={`h-full ${qualityClass(ev.quality_score)}`} style={{ width: `${ev.quality_score}%` }} />
                                </div>
                                <span className="text-xs text-gray-700">{Math.round(ev.quality_score)}%</span>
                              </div>
                            )}
                          </td>
                          <td className="px-3 py-2 align-top text-sm text-gray-700">
                            {Number(ev.control_mappings_count || 0)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Run controls */}
          <div className="grid gap-4 lg:grid-cols-3">
            <div className="rounded-lg border border-gray-200 bg-white p-3 lg:col-span-2">
              <p className="mb-2 text-xs font-semibold uppercase tracking-wider text-gray-600">Selected evidence</p>
              {selectedEvidence ? (
                <div className="space-y-1">
                  <p className="text-sm font-semibold text-gray-900">{selectedEvidence.name}</p>
                  {selectedEvidence.content_summary && (
                    <p className="text-xs text-gray-600">{selectedEvidence.content_summary}</p>
                  )}
                  <p className="text-[11px] text-gray-500">
                    ID {selectedEvidence.id}
                    {selectedEvidence.uploaded_at ? ` · uploaded ${selectedEvidence.uploaded_at.slice(0, 10)}` : ''}
                  </p>
                </div>
              ) : (
                <p className="text-sm text-gray-500">Pick an evidence row above to start linking.</p>
              )}
            </div>

            <div className="space-y-3">
              <details className="rounded-lg border border-gray-200 bg-white p-3">
                <summary className="cursor-pointer text-xs font-semibold uppercase tracking-wider text-gray-600">
                  Framework scope (optional)
                </summary>
                {(frameworksQuery.data || []).length > 0 && (
                  <div className="mt-2 flex items-center justify-between gap-2 border-b border-gray-100 pb-2">
                    <span className="text-[10px] text-gray-500">
                      {evidenceFrameworkScope.length} of {(frameworksQuery.data || []).length} selected
                    </span>
                    <div className="flex gap-1">
                      <button
                        type="button"
                        onClick={() => setEvidenceFrameworkScope((frameworksQuery.data || []).map((fw) => Number(fw.id)))}
                        className="rounded border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[10px] font-medium text-emerald-700 hover:bg-emerald-100"
                      >
                        Select all
                      </button>
                      <button
                        type="button"
                        onClick={() => setEvidenceFrameworkScope([])}
                        className="rounded border border-gray-200 bg-white px-2 py-0.5 text-[10px] font-medium text-gray-700 hover:bg-gray-50"
                      >
                        Clear
                      </button>
                    </div>
                  </div>
                )}
                <div className="mt-2 max-h-40 space-y-1 overflow-y-auto">
                  {(frameworksQuery.data || []).map((fw) => {
                    const checked = evidenceFrameworkScope.includes(Number(fw.id));
                    return (
                      <label key={fw.id} className="flex items-center gap-2 text-xs">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => {
                            const fid = Number(fw.id);
                            setEvidenceFrameworkScope((prev) =>
                              prev.includes(fid) ? prev.filter((x) => x !== fid) : [...prev, fid],
                            );
                          }}
                          className="rounded border-gray-300 text-emerald-600 focus:ring-emerald-500"
                        />
                        <span className="truncate">{fw.name || fw.short_code || `Framework ${fw.id}`}</span>
                      </label>
                    );
                  })}
                </div>
                <p className="mt-2 text-[10px] text-gray-500">
                  Empty + empty policies = scan everything. If you tick anything here and leave policies empty, only frameworks are scanned.
                </p>
              </details>

              <details className="rounded-lg border border-gray-200 bg-white p-3">
                <summary className="cursor-pointer text-xs font-semibold uppercase tracking-wider text-gray-600">
                  Policy / document scope (optional)
                </summary>
                {(documentsQuery.data || []).length > 0 && (
                  <div className="mt-2 flex items-center justify-between gap-2 border-b border-gray-100 pb-2">
                    <span className="text-[10px] text-gray-500">
                      {evidenceDocumentScope.length} of {(documentsQuery.data || []).length} selected
                    </span>
                    <div className="flex gap-1">
                      <button
                        type="button"
                        onClick={() => setEvidenceDocumentScope((documentsQuery.data || []).map((doc) => Number(doc.id)))}
                        className="rounded border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[10px] font-medium text-emerald-700 hover:bg-emerald-100"
                      >
                        Select all
                      </button>
                      <button
                        type="button"
                        onClick={() => setEvidenceDocumentScope([])}
                        className="rounded border border-gray-200 bg-white px-2 py-0.5 text-[10px] font-medium text-gray-700 hover:bg-gray-50"
                      >
                        Clear
                      </button>
                    </div>
                  </div>
                )}
                <div className="mt-2 max-h-40 space-y-1 overflow-y-auto">
                  {(documentsQuery.data || []).map((doc) => {
                    const checked = evidenceDocumentScope.includes(Number(doc.id));
                    return (
                      <label key={doc.id} className="flex items-center gap-2 text-xs">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => {
                            const did = Number(doc.id);
                            setEvidenceDocumentScope((prev) =>
                              prev.includes(did) ? prev.filter((x) => x !== did) : [...prev, did],
                            );
                          }}
                          className="rounded border-gray-300 text-emerald-600 focus:ring-emerald-500"
                        />
                        <span className="truncate">
                          {doc.title || `Document ${doc.id}`}
                          {doc.doc_type ? <span className="ml-1 text-gray-400 capitalize">({doc.doc_type})</span> : null}
                        </span>
                      </label>
                    );
                  })}
                  {!documentsQuery.isLoading && (documentsQuery.data || []).length === 0 && (
                    <p className="text-[10px] text-gray-500">No governance documents found.</p>
                  )}
                </div>
                <p className="mt-2 text-[10px] text-gray-500">
                  Empty + empty frameworks = scan everything. If you tick anything here and leave frameworks empty, only policies are scanned.
                </p>
              </details>

              {(evidenceFrameworkScope.length > 0 || evidenceDocumentScope.length > 0) && (
                <div className="rounded-md border border-emerald-200 bg-emerald-50/60 px-3 py-2 text-[11px] text-emerald-900">
                  <strong>Scope preview:</strong>{' '}
                  {evidenceFrameworkScope.length > 0 && evidenceDocumentScope.length > 0
                    ? `${evidenceFrameworkScope.length} framework(s) + ${evidenceDocumentScope.length} document(s)`
                    : evidenceFrameworkScope.length > 0
                      ? `${evidenceFrameworkScope.length} framework(s) only — policy documents will NOT be scanned`
                      : `${evidenceDocumentScope.length} document(s) only — frameworks will NOT be scanned`}
                </div>
              )}

              <button
                disabled={!selectedEvidenceId || reasonOrchestrator.open}
                onClick={async () => {
                  if (!selectedEvidenceId) return;
                  // Reasoning is included in the system-tier plan (the page-level
                  // EntitlementGate already enforced it on entry). The GRC-plan
                  // paywall fires later, before approve/execute writes anything
                  // to Main GRC.
                  await reasonOrchestrator.run({
                    mode: 'evidence',
                    evidenceId: selectedEvidenceId,
                    frameworkScope: evidenceFrameworkScope.length > 0 ? evidenceFrameworkScope : undefined,
                    documentScope: evidenceDocumentScope.length > 0 ? evidenceDocumentScope : undefined,
                  });
                  // No auto-jump. The result panel renders inline below the
                  // picker (the orchestrator hook's useEffect sets
                  // evidenceRunId → EvidenceRunResultPanel mounts → its
                  // header banner shows the "Review and Approve" button when
                  // the run is pending). Earlier this flow auto-routed to
                  // /comply-agent/activity but that bounced the user away
                  // from the rich filterable result panel.
                }}
                className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {reasonOrchestrator.open ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
                Run Evidence Linking
              </button>
              {evidenceFrameworkScope.length > 3 && (
                <p className="text-[10px] text-amber-700">
                  ⚠ Analyzing {evidenceFrameworkScope.length} frameworks may take several minutes. Consider scoping to 1–3.
                </p>
              )}

              {reasonOrchestrator.error && reasonOrchestrator.subtitle?.startsWith('Evidence #') && (
                <div className="rounded-lg border border-red-200 bg-red-50 p-2 text-xs text-red-700">
                  {reasonOrchestrator.error}
                </div>
              )}
            </div>
          </div>

          {/* Success banner after a fresh evidence execute. Click the
              button to open Main GRC's evidence detail in a new tab —
              link click is a real user gesture so popups aren't blocked. */}
          {lastEvidenceExecute && (
            <div className="rounded-xl border border-emerald-300 bg-emerald-50 p-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <p className="flex items-center gap-2 text-sm font-semibold text-emerald-900">
                    <CheckCircle2 className="h-4 w-4" />
                    Run #{lastEvidenceExecute.runId} executed — links written to Main GRC
                  </p>
                  <p className="mt-1 text-sm text-emerald-800">
                    Open Main GRC&apos;s evidence detail page to verify entries under
                    <span className="mx-1 font-mono">Linked Controls</span>
                    and
                    <span className="mx-1 font-mono">Cross-Module Links</span>.
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <a
                    href={`${GRC_FRONTEND_URL}/evidence/${lastEvidenceExecute.evidenceId}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700"
                  >
                    Open in Main GRC ↗
                  </a>
                  <button
                    onClick={() => setLastEvidenceExecute(null)}
                    className="rounded-md border border-emerald-300 bg-white px-3 py-2 text-xs text-emerald-700 hover:bg-emerald-100"
                    title="Dismiss this banner"
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Result panel — Linked + Missing side by side */}
          {evidenceRunId && (
            <EvidenceRunResultPanel
              runDetail={evidenceRunDetailQuery.data}
              isLoading={evidenceRunDetailQuery.isLoading}
              frameworkLinks={evidenceFrameworkLinks}
              policyLinks={evidencePolicyLinks}
              missing={evidenceMissing}
              grcRunId={evidenceGrcRunId}
              grcExecuteUrl={grcEvidenceUrl}
              approvalUrl={buildApprovalUrl(evidenceRunId, 'evidence')}
              onExecute={() => startExecute(evidenceRunId, 'evidence')}
              executing={executeOrchestrator.open && executeOrchestrator.subtitle?.includes(`Run #${evidenceRunId}`)}
            />
          )}
        </div>
      )}

      {/* === PART 2 — FRAMEWORK COVERAGE === */}
      {activePane === 'framework' && (
        <div className="space-y-4">
          <div className="card space-y-3">
            <div className="flex items-center gap-2">
              <Layers className="h-5 w-5 text-emerald-600" />
              <h2 className="text-sm font-semibold text-gray-900">Pick a framework</h2>
            </div>
            <p className="text-xs text-gray-600">
              <strong>Step 1 (this view):</strong> ComplyAgent shows what evidence each control needs and whether
              candidate evidence is already in your system. <em>No links are written yet.</em>
              <br />
              <strong>Step 2 (Execute Run):</strong> after you approve and execute, the available evidence is
              actually linked to those controls in Main GRC.
            </p>

            <div className="grid gap-2 md:grid-cols-2 lg:grid-cols-3">
              {frameworksQuery.isLoading ? (
                <div className="flex h-20 items-center justify-center"><Loader2 className="h-5 w-5 animate-spin text-emerald-600" /></div>
              ) : (frameworksQuery.data || []).length === 0 ? (
                <p className="text-sm text-gray-600">No active frameworks. Upload one in Main GRC.</p>
              ) : (frameworksQuery.data || []).map((fw) => {
                const isSelected = selectedFrameworkId === fw.id;
                return (
                  <button
                    key={fw.id}
                    onClick={() => setSelectedFrameworkId(fw.id)}
                    className={`rounded-lg border px-3 py-2 text-left transition-colors ${isSelected ? 'border-emerald-500 bg-emerald-50' : 'border-gray-200 bg-white hover:bg-gray-50'}`}
                  >
                    <p className={`text-sm font-medium ${isSelected ? 'text-emerald-700' : 'text-gray-900'}`}>{fw.name || `Framework ${fw.id}`}</p>
                    <p className="text-[11px] text-gray-500">
                      ID {fw.id}{fw.short_code ? ` · ${fw.short_code}` : ''}{fw.upload_status ? ` · ${fw.upload_status}` : ''}
                    </p>
                  </button>
                );
              })}
            </div>

            <div className="flex items-center gap-3">
              <button
                disabled={!selectedFrameworkId || reasonOrchestrator.open}
                onClick={async () => {
                  if (!selectedFrameworkId) return;
                  // Reasoning is free under the system tier (page-level gate
                  // already guarded entry). GRC paywall fires before execute.
                  await reasonOrchestrator.run({ mode: 'framework', frameworkId: selectedFrameworkId });
                  // No auto-jump — see comment on the evidence Run button.
                }}
                className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {reasonOrchestrator.open ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
                Run Coverage Gap
              </button>
              {reasonOrchestrator.error && reasonOrchestrator.subtitle?.startsWith('Framework #') && (
                <span className="text-xs text-red-700">{reasonOrchestrator.error}</span>
              )}
            </div>
          </div>

          {frameworkRunId && (
            <FrameworkCoverageResultPanel
              runDetail={frameworkRunDetailQuery.data}
              isLoading={frameworkRunDetailQuery.isLoading}
              controls={frameworkControlsQuery.data || []}
              controlStatus={controlStatus}
              grcRunId={frameworkGrcRunId}
              grcExecuteUrl={grcFrameworkUrl}
              evidenceCatalog={evidenceQuery.data || []}
              approvalUrl={buildApprovalUrl(frameworkRunId, 'framework')}
              onExecute={() => startExecute(frameworkRunId, 'framework')}
              executing={executeOrchestrator.open && executeOrchestrator.subtitle?.includes(`Run #${frameworkRunId}`)}
            />
          )}
        </div>
      )}

      <ProcessingOverlay
        open={executeOrchestrator.open}
        title={executeOrchestrator.title}
        subtitle={executeOrchestrator.subtitle}
        steps={executeOrchestrator.steps}
        error={executeOrchestrator.error}
        onClose={executeOrchestrator.close}
      />
      <ProcessingOverlay
        open={reasonOrchestrator.open}
        title={reasonOrchestrator.title}
        subtitle={reasonOrchestrator.subtitle}
        steps={reasonOrchestrator.steps}
        error={reasonOrchestrator.error}
        onClose={reasonOrchestrator.close}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

/**
 * Shared action-button cluster for both ComplyAgent result panels. Renders
 * the right CTA for each run state:
 *   - pending  -> yellow "Approval needed →" link to /pending-approvals
 *   - approved -> green "Execute Run" button (fires the orchestrator)
 *   - executed -> emerald "Open in Main GRC" external link
 *   - failed   -> greyed-out "Open in Main GRC" link (kept visible but inert)
 */
function RunActionButtons({
  run, failed, approvalUrl, onExecute, executing, grcRunId, grcExecuteUrl,
}: {
  run: any;
  failed: boolean;
  approvalUrl: string;
  onExecute: () => void;
  executing: boolean;
  grcRunId?: number;
  grcExecuteUrl: string;
}) {
  const approvalStatus = String(run?.approval_status || '').toLowerCase();
  const status = String(run?.status || '').toLowerCase();
  const executionLogs = Array.isArray(run?.execution_logs) ? run.execution_logs : [];
  const alreadyExecuted = executionLogs.length > 0 || status === 'executed' || status.startsWith('executed');
  const approvalGranted = approvalStatus === 'approved' || approvalStatus === 'auto' || approvalStatus === 'not_required';
  const grcUrl = grcRunId ? `${grcExecuteUrl}?run_id=${grcRunId}` : grcExecuteUrl;

  if (!run) {
    return (
      <a
        href={grcExecuteUrl}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-700"
      >
        <ExternalLink className="h-3.5 w-3.5" />
        Open in Main GRC
      </a>
    );
  }

  if (failed) {
    return (
      <span className="inline-flex items-center gap-2 rounded-lg border border-gray-300 bg-gray-50 px-3 py-1.5 text-xs font-medium text-gray-400">
        <ExternalLink className="h-3.5 w-3.5" />
        Run failed
      </span>
    );
  }

  if (alreadyExecuted) {
    return (
      <a
        href={grcUrl}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-700"
      >
        <ExternalLink className="h-3.5 w-3.5" />
        Open in Main GRC
      </a>
    );
  }

  if (!approvalGranted) {
    return (
      <Link
        href={approvalUrl}
        className="inline-flex items-center gap-1.5 rounded-lg border border-amber-400 bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-800 hover:bg-amber-100"
      >
        Approval needed →
      </Link>
    );
  }

  // approvalGranted && !alreadyExecuted -> Execute button
  return (
    <button
      onClick={onExecute}
      disabled={executing}
      className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-60"
    >
      {executing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
      Execute Run
    </button>
  );
}

function FailureBanner({ run }: { run: any }) {
  const errMsg = String(run?.error || '').trim();
  const isQuota = /insufficient_quota|quota|429|billing/i.test(errMsg);
  const isAuth = /401|403|invalid_api_key|incorrect api key/i.test(errMsg);
  const headline = isQuota
    ? 'OpenAI quota exhausted — top up the API key to resume reasoning.'
    : isAuth
    ? 'OpenAI authentication failed — check the API key.'
    : 'This run failed.';
  return (
    <div className="rounded-lg border border-red-200 bg-red-50 p-3">
      <div className="flex items-start gap-2">
        <AlertCircle className="mt-0.5 h-5 w-5 flex-shrink-0 text-red-600" />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-red-900">Run failed</p>
          <p className="mt-1 text-sm text-red-800">{headline}</p>
          {errMsg && (
            <details className="mt-2">
              <summary className="cursor-pointer text-xs font-medium text-red-700 hover:text-red-900">Error detail</summary>
              <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded border border-red-200 bg-white p-2 text-[11px] text-red-900">
                {errMsg}
              </pre>
            </details>
          )}
        </div>
      </div>
    </div>
  );
}

function EvidenceRunResultPanel({
  runDetail, isLoading, frameworkLinks, policyLinks, missing, grcRunId, grcExecuteUrl,
  approvalUrl, onExecute, executing,
}: {
  runDetail: any;
  isLoading: boolean;
  frameworkLinks: any[];
  policyLinks: any[];
  missing: any[];
  grcRunId?: number;
  grcExecuteUrl: string;
  approvalUrl: string;
  onExecute: () => void;
  executing: boolean;
}) {
  const run = runDetail?.run;
  const trace = run?.trace || {};
  const status = String(run?.status || '').toLowerCase();
  const failed = status === 'failed';
  const running = status === 'queued' || status === 'running' || (!status && !!run);

  // -------- Filters (search / framework / min-confidence) --------
  const [search, setSearch] = useState('');
  const [frameworkFilter, setFrameworkFilter] = useState<string>('');
  const [minConf, setMinConf] = useState<number>(0);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const toggleExpanded = (key: string) => setExpanded((e) => ({ ...e, [key]: !e[key] }));

  // Build framework filter options from current data
  const frameworkOptions = useMemo(() => {
    const m = new Map<string, string>();
    [...frameworkLinks, ...missing].forEach((l: any) => {
      const id = String(l.framework_id ?? l.framework_name ?? '');
      if (id) m.set(id, l.framework_name || `Framework ${id}`);
    });
    return Array.from(m.entries()).map(([id, name]) => ({ id, name }));
  }, [frameworkLinks, missing]);

  const normPct = (c: any) => {
    const v = Number(c || 0);
    if (v <= 0) return 0;
    return v <= 1 ? Math.round(v * 100) : Math.round(v);
  };
  const matchesSearch = (txt: string) =>
    !search.trim() || txt.toLowerCase().includes(search.trim().toLowerCase());

  const filteredFrameworkLinks = useMemo(() => {
    return frameworkLinks.filter((l: any) => {
      const fid = String(l.framework_id ?? l.framework_name ?? '');
      if (frameworkFilter && fid !== frameworkFilter) return false;
      if (normPct(l.confidence) < minConf) return false;
      const blob = `${l.framework_name || ''} ${l.clause_ref || ''} ${l.control_id || ''} ${l.title || l.clause_title || ''} ${l.control_text || ''} ${l.rationale || ''}`;
      return matchesSearch(blob);
    });
  }, [frameworkLinks, frameworkFilter, minConf, search]);

  const filteredPolicyLinks = useMemo(() => {
    return policyLinks.filter((l: any) => {
      if (normPct(l.confidence) < minConf) return false;
      const blob = `${l.document_title || ''} ${l.statement_ref || ''} ${l.title || ''} ${l.statement_text || ''} ${l.matched_text || ''} ${l.rationale || ''}`;
      return matchesSearch(blob);
    });
  }, [policyLinks, minConf, search]);

  const filteredMissing = useMemo(() => {
    return missing.filter((m: any) => {
      const fid = String(m.framework_id ?? m.framework_name ?? '');
      if (frameworkFilter && fid !== frameworkFilter) return false;
      const blob = `${m.framework_name || ''} ${m.clause_ref || ''} ${m.control_id || ''} ${m.title || m.clause_title || ''} ${m.control_text || ''} ${m.evidence_required || ''}`;
      return matchesSearch(blob);
    });
  }, [missing, frameworkFilter, search]);

  // Derived metrics for the summary strip (use unfiltered totals)
  const linkedFrameworks = new Set(frameworkLinks.map((l: any) => l.framework_id || l.framework_name).filter(Boolean));
  const linkedPolicies = new Set(policyLinks.map((l: any) => l.document_id || l.document_title).filter(Boolean));
  const avgConfidence = (() => {
    const all = [...frameworkLinks, ...policyLinks].map((l: any) => Number(l.confidence || 0));
    const valid = all.filter((c) => c > 0);
    if (valid.length === 0) return null;
    const avg = valid.reduce((a, b) => a + b, 0) / valid.length;
    return avg <= 1 ? Math.round(avg * 100) : Math.round(avg);
  })();
  const overallConfidence = trace?.confidence != null
    ? (Number(trace.confidence) <= 1 ? Math.round(Number(trace.confidence) * 100) : Math.round(Number(trace.confidence)))
    : avgConfidence;
  const executiveSummary = trace?.executive_summary || trace?.summary;
  const recommendedActions: any[] = Array.isArray(trace?.recommended_actions)
    ? trace.recommended_actions
    : Array.isArray(trace?.next_actions)
      ? trace.next_actions
      : [];
  const filtersActive = !!search.trim() || !!frameworkFilter || minConf > 0;
  const clearFilters = () => { setSearch(''); setFrameworkFilter(''); setMinConf(0); };

  // Prominent "Review and Approve" banner — shown at the top of the result
  // panel whenever the run is awaiting approval. Goes straight to the
  // ComplyAgent approvals page with a return_to so the user lands back here
  // after approving. This is the primary CTA after reasoning completes.
  const approvalStatusLower = String(run?.approval_status || '').toLowerCase();
  const approvalGated = approvalStatusLower === 'pending';
  const alreadyApprovedNotExecuted = (
    (approvalStatusLower === 'approved' || approvalStatusLower === 'auto') &&
    !Array.isArray(runDetail?.execution_logs) || (runDetail?.execution_logs?.length ?? 0) === 0
  );

  return (
    <div className="space-y-3" data-comply-result-panel>
      {/* Big amber banner for runs that need approval. Placed before the
          summary card so the user sees it the moment the panel mounts. */}
      {!failed && !running && approvalGated && approvalUrl && (
        <Link
          href={approvalUrl}
          className="flex items-center justify-between gap-3 rounded-xl border-2 border-amber-400 bg-amber-50 p-4 shadow-sm transition-colors hover:bg-amber-100"
        >
          <div>
            <p className="text-sm font-semibold text-amber-900">
              ✓ Reasoning complete · Run #{run?.id} needs approval before execute
            </p>
            <p className="mt-0.5 text-xs text-amber-800">
              Review the suggested links and approve to write them into Main GRC.
            </p>
          </div>
          <span className="inline-flex items-center gap-1 rounded-md bg-amber-600 px-4 py-2 text-sm font-semibold text-white">
            Review and Approve
            <ChevronRight className="h-4 w-4" />
          </span>
        </Link>
      )}

      {/* Companion banner for runs where approval is already granted
          (auto-approved or the user already clicked Approve elsewhere) but
          execute hasn't fired yet. Mirrors the amber banner with an emerald
          "Execute now" CTA. */}
      {!failed && !running && alreadyApprovedNotExecuted && (
        <button
          type="button"
          onClick={onExecute}
          disabled={executing}
          className="flex w-full items-center justify-between gap-3 rounded-xl border-2 border-emerald-400 bg-emerald-50 p-4 text-left shadow-sm transition-colors hover:bg-emerald-100 disabled:cursor-not-allowed disabled:opacity-60"
        >
          <div>
            <p className="text-sm font-semibold text-emerald-900">
              ✓ Run #{run?.id} is approved · ready to execute
            </p>
            <p className="mt-0.5 text-xs text-emerald-800">
              Click to dispatch the link writes to Main GRC. Each link takes ~2s.
            </p>
          </div>
          <span className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-4 py-2 text-sm font-semibold text-white">
            {executing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
            Execute now
          </span>
        </button>
      )}

      <div className="rounded-xl border border-emerald-200 bg-white p-4 shadow-sm">
        <div className="mb-3 flex items-center justify-between">
          <div>
            <p className="text-sm font-semibold text-gray-900">Reasoning result · Run #{run?.id ?? '...'}</p>
            <p className="text-xs text-gray-500">
              Status: <span className={`font-medium ${failed ? 'text-red-700' : status === 'completed' ? 'text-emerald-700' : 'text-amber-700'}`}>{status || 'pending'}</span>
              {grcRunId ? <> · GRC run #{grcRunId}</> : null}
              {run?.updated_at ? <> · {new Date(run.updated_at).toLocaleString()}</> : null}
            </p>
          </div>
          <RunActionButtons
            run={run}
            failed={failed}
            approvalUrl={approvalUrl}
            onExecute={onExecute}
            executing={executing}
            grcRunId={grcRunId}
            grcExecuteUrl={grcExecuteUrl}
          />
        </div>

        {isLoading && !run ? (
          <div className="flex h-24 items-center justify-center"><Loader2 className="h-5 w-5 animate-spin text-emerald-600" /></div>
        ) : failed ? (
          <FailureBanner run={run} />
        ) : running ? (
          <div className="flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
            <Loader2 className="h-4 w-4 animate-spin" />
            Reasoning in progress in Main GRC — this panel will update when it finishes.
          </div>
        ) : (
          <>
            {/* Summary stat strip */}
            <div className="grid grid-cols-2 gap-2 md:grid-cols-5">
              <SummaryStat label="Frameworks linked" value={linkedFrameworks.size} tone="emerald" />
              <SummaryStat label="Controls linked" value={frameworkLinks.length} tone="emerald" />
              <SummaryStat label="Policies linked" value={linkedPolicies.size} tone="blue" />
              <SummaryStat label="Not addressed by this evidence" value={missing.length} tone={missing.length > 0 ? 'amber' : 'emerald'} />
              <SummaryStat label="Avg confidence" value={overallConfidence != null ? `${overallConfidence}%` : '-'} tone="slate" />
            </div>

            {/* Executive summary block */}
            {executiveSummary && (
              <div className="mt-3 rounded-lg border border-emerald-100 bg-emerald-50/40 p-3">
                <p className="text-xs font-semibold uppercase tracking-wider text-emerald-700">AI Summary</p>
                <p className="mt-1 text-sm text-gray-800">{executiveSummary}</p>
              </div>
            )}

            {/* Filter bar */}
            <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-gray-200 bg-gray-50 px-3 py-2">
              <div className="flex items-center gap-1 text-xs font-semibold text-gray-600">
                <Filter className="h-3.5 w-3.5" /> Filter:
              </div>
              <div className="relative">
                <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-gray-400" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search clause ref, title, text…"
                  className="w-56 rounded-md border border-gray-300 bg-white py-1 pl-7 pr-2 text-xs outline-none focus:border-emerald-400 focus:ring-1 focus:ring-emerald-200"
                />
              </div>
              <select
                value={frameworkFilter}
                onChange={(e) => setFrameworkFilter(e.target.value)}
                className="rounded-md border border-gray-300 bg-white px-2 py-1 text-xs outline-none focus:border-emerald-400 focus:ring-1 focus:ring-emerald-200"
              >
                <option value="">All frameworks ({frameworkOptions.length})</option>
                {frameworkOptions.map((f) => (
                  <option key={f.id} value={f.id}>{f.name}</option>
                ))}
              </select>
              <label className="flex items-center gap-1 text-xs text-gray-600">
                Min conf
                <select
                  value={minConf}
                  onChange={(e) => setMinConf(Number(e.target.value))}
                  className="rounded-md border border-gray-300 bg-white px-2 py-1 text-xs outline-none focus:border-emerald-400 focus:ring-1 focus:ring-emerald-200"
                >
                  <option value={0}>any</option>
                  <option value={40}>≥40%</option>
                  <option value={50}>≥50%</option>
                  <option value={70}>≥70%</option>
                  <option value={80}>≥80%</option>
                </select>
              </label>
              {filtersActive && (
                <button
                  type="button"
                  onClick={clearFilters}
                  className="ml-auto rounded-md border border-gray-300 bg-white px-2 py-1 text-xs text-gray-700 hover:bg-gray-100"
                >
                  Clear filters
                </button>
              )}
            </div>

            <div className="mt-3 grid gap-3 md:grid-cols-2">
              {/* LEFT — what's linked */}
              <div className="space-y-3">
                <div className="rounded-lg border border-emerald-200 bg-emerald-50/40 p-3">
                  <p className="text-xs font-semibold uppercase tracking-wider text-emerald-700">
                    Linked Frameworks &amp; Controls
                    <span className="ml-1 font-normal normal-case text-emerald-600">
                      ({filteredFrameworkLinks.length}{filteredFrameworkLinks.length !== frameworkLinks.length ? ` of ${frameworkLinks.length}` : ''})
                    </span>
                  </p>
                  <p className="mt-0.5 text-[11px] text-gray-600">
                    Controls this evidence appears to satisfy. Click a row for the original control text + AI rationale.
                  </p>
                  {filteredFrameworkLinks.length === 0 ? (
                    <p className="mt-2 text-sm text-gray-600">
                      {frameworkLinks.length === 0 ? 'No framework controls linked.' : 'No controls match the current filters.'}
                    </p>
                  ) : (
                    <ul className="mt-2 max-h-[28rem] space-y-1.5 overflow-y-auto pr-1">
                      {filteredFrameworkLinks.map((link: any, i: number) => {
                        const confPct = normPct(link.confidence) || null;
                        const rowKey = `fl-${i}-${link.framework_id || ''}-${link.clause_ref || link.control_id || i}`;
                        const isOpen = !!expanded[rowKey];
                        const hasDetail = !!(link.control_text || link.rationale || link.compliance_status);
                        return (
                          <li key={rowKey} className="rounded border border-emerald-100 bg-white px-2 py-1.5 text-xs">
                            <button
                              type="button"
                              onClick={() => hasDetail && toggleExpanded(rowKey)}
                              className={`flex w-full items-start justify-between gap-2 text-left ${hasDetail ? 'cursor-pointer' : 'cursor-default'}`}
                            >
                              <div className="min-w-0 flex-1">
                                <p className="flex items-center gap-1 font-mono text-[11px] font-semibold text-emerald-800">
                                  {hasDetail && (isOpen
                                    ? <ChevronDown className="h-3 w-3" />
                                    : <ChevronRight className="h-3 w-3" />)}
                                  {link.framework_name || `Framework ${link.framework_id || ''}`} · {link.clause_ref || link.control_id || '?'}
                                </p>
                                {(link.title || link.clause_title) && (
                                  <p className="truncate text-gray-900">{link.title || link.clause_title}</p>
                                )}
                                {link.compliance_status && (
                                  <p className="mt-0.5 text-[10px] uppercase tracking-wide text-emerald-700">
                                    {String(link.compliance_status).replace(/_/g, ' ')}
                                  </p>
                                )}
                              </div>
                              {confPct != null && (
                                <span className={`flex-shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                                  confPct >= 80 ? 'bg-emerald-100 text-emerald-800'
                                  : confPct >= 50 ? 'bg-amber-100 text-amber-800'
                                  : 'bg-gray-100 text-gray-700'
                                }`}>{confPct}%</span>
                              )}
                            </button>
                            {hasDetail && isOpen && (
                              <div className="mt-2 space-y-1.5 rounded border border-emerald-100 bg-emerald-50/30 p-2">
                                {link.control_text && (
                                  <div>
                                    <p className="text-[10px] font-semibold uppercase tracking-wider text-emerald-700">Control requirement</p>
                                    <p className="mt-0.5 text-[11px] text-gray-800">{link.control_text}</p>
                                  </div>
                                )}
                                {link.rationale && (
                                  <div>
                                    <p className="text-[10px] font-semibold uppercase tracking-wider text-emerald-700">Why this evidence matches</p>
                                    <p className="mt-0.5 text-[11px] text-gray-700">{link.rationale}</p>
                                  </div>
                                )}
                              </div>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>

                <div className="rounded-lg border border-blue-200 bg-blue-50/40 p-3">
                  <p className="text-xs font-semibold uppercase tracking-wider text-blue-700">
                    Linked Policies / Documents
                    <span className="ml-1 font-normal normal-case text-blue-600">
                      ({filteredPolicyLinks.length}{filteredPolicyLinks.length !== policyLinks.length ? ` of ${policyLinks.length}` : ''})
                    </span>
                  </p>
                  <p className="mt-0.5 text-[11px] text-gray-600">
                    Policy statements this evidence supports. Click a row for the original statement text + rationale.
                  </p>
                  {filteredPolicyLinks.length === 0 ? (
                    <p className="mt-2 text-sm text-gray-600">
                      {policyLinks.length === 0 ? 'No policy/document statements linked.' : 'No statements match the current filters.'}
                    </p>
                  ) : (
                    <ul className="mt-2 max-h-[28rem] space-y-1.5 overflow-y-auto pr-1">
                      {filteredPolicyLinks.map((link: any, i: number) => {
                        const confPct = normPct(link.confidence) || null;
                        const rowKey = `pl-${i}-${link.document_id || ''}-${link.statement_ref || i}`;
                        const isOpen = !!expanded[rowKey];
                        const hasDetail = !!(link.statement_text || link.matched_text || link.rationale || link.compliance_status);
                        return (
                          <li key={rowKey} className="rounded border border-blue-100 bg-white px-2 py-1.5 text-xs">
                            <button
                              type="button"
                              onClick={() => hasDetail && toggleExpanded(rowKey)}
                              className={`flex w-full items-start justify-between gap-2 text-left ${hasDetail ? 'cursor-pointer' : 'cursor-default'}`}
                            >
                              <div className="min-w-0 flex-1">
                                <p className="flex items-center gap-1 font-medium text-gray-900">
                                  {hasDetail && (isOpen
                                    ? <ChevronDown className="h-3 w-3 text-blue-700" />
                                    : <ChevronRight className="h-3 w-3 text-blue-700" />)}
                                  {link.document_title || `Document ${link.document_id || ''}`}
                                </p>
                                {link.statement_ref && <p className="font-mono text-[11px] text-blue-800">§{link.statement_ref}</p>}
                                {link.title && <p className="truncate text-[11px] text-gray-700">{link.title}</p>}
                                {link.compliance_status && (
                                  <p className="mt-0.5 text-[10px] uppercase tracking-wide text-blue-700">
                                    {String(link.compliance_status).replace(/_/g, ' ')}
                                  </p>
                                )}
                              </div>
                              {confPct != null && (
                                <span className="flex-shrink-0 rounded-full bg-blue-100 px-2 py-0.5 text-[10px] font-semibold text-blue-800">{confPct}%</span>
                              )}
                            </button>
                            {hasDetail && isOpen && (
                              <div className="mt-2 space-y-1.5 rounded border border-blue-100 bg-blue-50/30 p-2">
                                {link.statement_text && (
                                  <div>
                                    <p className="text-[10px] font-semibold uppercase tracking-wider text-blue-700">Policy statement</p>
                                    <p className="mt-0.5 text-[11px] text-gray-800">{link.statement_text}</p>
                                  </div>
                                )}
                                {link.rationale && (
                                  <div>
                                    <p className="text-[10px] font-semibold uppercase tracking-wider text-blue-700">Why this evidence matches</p>
                                    <p className="mt-0.5 text-[11px] text-gray-700">{link.rationale}</p>
                                  </div>
                                )}
                              </div>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </div>

              {/* RIGHT — what's missing */}
              <div className="rounded-lg border border-amber-200 bg-amber-50/40 p-3">
                <p className="text-xs font-semibold uppercase tracking-wider text-amber-700">
                  Clauses not addressed by this evidence
                  <span className="ml-1 font-normal normal-case text-amber-600">
                    ({filteredMissing.length}{filteredMissing.length !== missing.length ? ` of ${missing.length}` : ''})
                  </span>
                </p>
                <p className="mt-0.5 text-[11px] text-gray-600">
                  Controls in scope that the AI couldn't link to <em>this</em> evidence. They may already be covered by
                  other evidence in the system — to see true uncovered controls per framework, run <span className="font-medium">Part 2: Framework coverage gaps</span>.
                </p>
                {filteredMissing.length === 0 ? (
                  <p className="mt-2 text-sm text-gray-600">
                    {missing.length === 0
                      ? 'Every in-scope clause was matched to this evidence (high confidence).'
                      : 'No clauses match the current filters.'}
                  </p>
                ) : (
                  <ul className="mt-2 max-h-[28rem] space-y-1.5 overflow-y-auto pr-1">
                    {filteredMissing.map((m: any, i: number) => {
                      const rowKey = `mi-${i}-${m.framework_id || ''}-${m.clause_ref || m.control_id || i}`;
                      const isOpen = !!expanded[rowKey];
                      const hasDetail = !!(m.control_text || m.evidence_required);
                      return (
                        <li key={rowKey} className="rounded border border-amber-100 bg-white px-2 py-1.5 text-xs">
                          <button
                            type="button"
                            onClick={() => hasDetail && toggleExpanded(rowKey)}
                            className={`w-full text-left ${hasDetail ? 'cursor-pointer' : 'cursor-default'}`}
                          >
                            <p className="flex items-center gap-1 font-mono text-[11px] font-semibold text-amber-900">
                              {hasDetail && (isOpen
                                ? <ChevronDown className="h-3 w-3" />
                                : <ChevronRight className="h-3 w-3" />)}
                              {m.framework_name || `Framework ${m.framework_id || ''}`} · {m.clause_ref || m.control_id || '?'}
                            </p>
                            {(m.title || m.clause_title) && (
                              <p className="text-gray-900">{m.title || m.clause_title}</p>
                            )}
                          </button>
                          {m.available_in_system != null && (
                            <p className={`mt-0.5 inline-flex items-center gap-1 text-[11px] font-medium ${m.available_in_system ? 'text-emerald-700' : 'text-amber-800'}`}>
                              {m.available_in_system
                                ? <><CheckCircle2 className="h-3 w-3" /> Candidate evidence already in system</>
                                : <><Upload className="h-3 w-3" /> Not in system — upload required</>}
                            </p>
                          )}
                          {m.suggested_evidence_ids && Array.isArray(m.suggested_evidence_ids) && m.suggested_evidence_ids.length > 0 && (
                            <p className="mt-0.5 text-[11px] text-emerald-700">
                              Candidates: {m.suggested_evidence_ids.slice(0, 3).map((id: number) => `#${id}`).join(', ')}
                            </p>
                          )}
                          {hasDetail && isOpen && (
                            <div className="mt-2 space-y-1.5 rounded border border-amber-100 bg-amber-50/30 p-2">
                              {m.control_text && (
                                <div>
                                  <p className="text-[10px] font-semibold uppercase tracking-wider text-amber-800">Control requirement</p>
                                  <p className="mt-0.5 text-[11px] text-gray-800">{m.control_text}</p>
                                </div>
                              )}
                              {m.evidence_required && (
                                <div>
                                  <p className="text-[10px] font-semibold uppercase tracking-wider text-amber-800">What's needed</p>
                                  <p className="mt-0.5 text-[11px] text-gray-700">{m.evidence_required}</p>
                                </div>
                              )}
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            </div>

            {/* Recommended next actions */}
            {recommendedActions.length > 0 && (
              <div className="mt-3 rounded-lg border border-indigo-200 bg-indigo-50/40 p-3">
                <p className="text-xs font-semibold uppercase tracking-wider text-indigo-700">
                  Recommended next actions ({recommendedActions.length})
                </p>
                <ul className="mt-2 space-y-1.5">
                  {recommendedActions.slice(0, 6).map((act: any, i: number) => (
                    <li key={i} className="rounded border border-indigo-100 bg-white px-2 py-1.5 text-xs">
                      <p className="font-medium text-gray-900">{act.title || act.action_name || act.name || `Action ${i + 1}`}</p>
                      {act.description && <p className="mt-0.5 text-gray-600">{act.description}</p>}
                      {act.requires_approval && (
                        <p className="mt-0.5 text-[11px] font-semibold text-amber-700">Requires approval</p>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function SummaryStat({ label, value, tone }: { label: string; value: number | string; tone: 'emerald' | 'amber' | 'blue' | 'slate' }) {
  const toneClasses = {
    emerald: 'border-emerald-200 bg-emerald-50/40 text-emerald-900',
    amber: 'border-amber-200 bg-amber-50/40 text-amber-900',
    blue: 'border-blue-200 bg-blue-50/40 text-blue-900',
    slate: 'border-slate-200 bg-slate-50/40 text-slate-900',
  }[tone];
  return (
    <div className={`rounded-lg border p-2 ${toneClasses}`}>
      <p className="text-[10px] font-semibold uppercase tracking-wider opacity-80">{label}</p>
      <p className="mt-0.5 text-lg font-semibold">{value}</p>
    </div>
  );
}

function FrameworkCoverageResultPanel({
  runDetail, isLoading, controls, controlStatus, grcRunId, grcExecuteUrl, evidenceCatalog,
  approvalUrl, onExecute, executing,
}: {
  runDetail: any;
  isLoading: boolean;
  controls: ParsedControl[];
  controlStatus: any[];
  grcRunId?: number;
  grcExecuteUrl: string;
  evidenceCatalog: EvidenceItem[];
  approvalUrl: string;
  onExecute: () => void;
  executing: boolean;
}) {
  const run = runDetail?.run;
  const trace = run?.trace || {};
  const status = String(run?.status || '').toLowerCase();
  const failed = status === 'failed';
  const running = status === 'queued' || status === 'running' || (!status && !!run);

  // Build a map: control_id/clause_ref -> coverage from reasoning trace
  const statusMap = useMemo(() => {
    const m = new Map<string, any>();
    for (const s of controlStatus) {
      const key = String(s?.clause_ref || s?.control_id || s?.id || '').trim();
      if (key) m.set(key, s);
    }
    return m;
  }, [controlStatus]);

  const coveredCount = controlStatus.filter((s: any) => s?.covered).length;
  const totalCount = controlStatus.length || controls.length;
  const uncoveredCount = Math.max(0, totalCount - coveredCount);
  const coveragePct = totalCount > 0 ? Math.round((coveredCount / totalCount) * 100) : 0;
  const inSystemCount = controlStatus.filter((s: any) => !s?.covered && s?.available_in_system === true).length;
  const uploadNeededCount = controlStatus.filter((s: any) => !s?.covered && s?.available_in_system === false).length;
  const executiveSummary = trace?.executive_summary || trace?.summary;
  const priorityControls: any[] = Array.isArray(trace?.priority_controls)
    ? trace.priority_controls
    : controlStatus.filter((s: any) => !s?.covered && (s?.priority === 'high' || s?.risk_severity === 'high')).slice(0, 5);

  return (
    <div className="rounded-xl border border-emerald-200 bg-white p-4 shadow-sm" data-comply-result-panel>
      <div className="mb-3 flex items-center justify-between">
        <div>
          <p className="text-sm font-semibold text-gray-900">Coverage result · Run #{run?.id ?? '...'}</p>
          <p className="text-xs text-gray-500">
            Status: <span className={`font-medium ${failed ? 'text-red-700' : status === 'completed' ? 'text-emerald-700' : 'text-amber-700'}`}>{status || 'pending'}</span>
            {totalCount > 0 ? <> · {coveredCount}/{totalCount} controls covered</> : null}
            {grcRunId ? <> · GRC run #{grcRunId}</> : null}
          </p>
        </div>
        <RunActionButtons
          run={run}
          failed={failed}
          approvalUrl={approvalUrl}
          onExecute={onExecute}
          executing={executing}
          grcRunId={grcRunId}
          grcExecuteUrl={grcExecuteUrl}
        />
      </div>

      {isLoading && !run ? (
        <div className="flex h-24 items-center justify-center"><Loader2 className="h-5 w-5 animate-spin text-emerald-600" /></div>
      ) : failed ? (
        <FailureBanner run={run} />
      ) : running ? (
        <div className="flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
          <Loader2 className="h-4 w-4 animate-spin" />
          Reasoning in progress in Main GRC — this panel will update when it finishes.
        </div>
      ) : (
        <>
          {/* Summary strip */}
          <div className="mb-3 grid grid-cols-2 gap-2 md:grid-cols-5">
            <SummaryStat label="Coverage %" value={`${coveragePct}%`} tone={coveragePct >= 80 ? 'emerald' : coveragePct >= 50 ? 'amber' : 'amber'} />
            <SummaryStat label="Covered" value={coveredCount} tone="emerald" />
            <SummaryStat label="Uncovered" value={uncoveredCount} tone={uncoveredCount === 0 ? 'emerald' : 'amber'} />
            <SummaryStat label="Candidate in system" value={inSystemCount} tone="blue" />
            <SummaryStat label="Upload needed" value={uploadNeededCount} tone={uploadNeededCount === 0 ? 'emerald' : 'amber'} />
          </div>

          {/* Coverage progress bar */}
          {totalCount > 0 && (
            <div className="mb-3 h-2 overflow-hidden rounded-full bg-gray-200">
              <div className={`h-full ${coveragePct >= 80 ? 'bg-emerald-500' : coveragePct >= 50 ? 'bg-amber-500' : 'bg-red-500'}`} style={{ width: `${coveragePct}%` }} />
            </div>
          )}

          {/* Scope warning when too many controls were marked outside the policy's
              domain. Mirrors the same heuristic used by PolicyAgent gap analysis. */}
          {(() => {
            const naCount = controlStatus.filter((s: any) => String(s?.compliance_status || s?.status || '').toLowerCase() === 'not_applicable').length;
            const denom = controlStatus.length || totalCount;
            if (denom === 0) return null;
            const ratio = naCount / denom;
            if (ratio <= 0.5) return null;
            return (
              <div className="mb-3 rounded-md border border-amber-300 bg-amber-50 p-2 text-[11px] text-amber-900">
                <strong>Scope warning:</strong> {naCount} of {denom} controls ({Math.round(ratio * 100)}%) were marked Not Applicable.
                That's unusually high — the AI may have been too aggressive about scoping controls out.
                For most policy/framework pairs, in-scope coverage should be 50–90%. Consider re-running
                with a more topically-aligned framework, or open the run in Main GRC to override the verdict.
              </div>
            );
          })()}

          {/* Executive summary */}
          {executiveSummary && (
            <div className="mb-3 rounded-lg border border-emerald-100 bg-emerald-50/40 p-3">
              <p className="text-xs font-semibold uppercase tracking-wider text-emerald-700">AI Summary</p>
              <p className="mt-1 text-sm text-gray-800">{executiveSummary}</p>
            </div>
          )}

          {/* High-priority uncovered (top of mind) */}
          {priorityControls.length > 0 && (
            <div className="mb-3 rounded-lg border border-red-200 bg-red-50/40 p-3">
              <p className="text-xs font-semibold uppercase tracking-wider text-red-700">
                Address first ({priorityControls.length})
              </p>
              <ul className="mt-2 space-y-1">
                {priorityControls.slice(0, 5).map((p: any, i: number) => (
                  <li key={i} className="rounded border border-red-100 bg-white px-2 py-1 text-xs">
                    <span className="font-mono text-[11px] font-semibold text-red-800">{p.clause_ref || p.control_id}</span>
                    {(p.title || p.clause_title) && <span className="ml-2 text-gray-900">{p.title || p.clause_title}</span>}
                    {p.evidence_required && <span className="ml-2 text-gray-600">→ {p.evidence_required}</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}

        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-gray-200">
                <th className="px-2 py-2 text-left text-[10px] font-semibold uppercase tracking-wider text-gray-600">Status</th>
                <th className="px-2 py-2 text-left text-[10px] font-semibold uppercase tracking-wider text-gray-600">Control</th>
                <th className="px-2 py-2 text-left text-[10px] font-semibold uppercase tracking-wider text-gray-600">Title</th>
                <th className="px-2 py-2 text-left text-[10px] font-semibold uppercase tracking-wider text-gray-600">Evidence</th>
                <th className="px-2 py-2 text-left text-[10px] font-semibold uppercase tracking-wider text-gray-600">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {(controls.length > 0 ? controls : controlStatus).map((row: any, i: number) => {
                const ref = pickClauseRef(row);
                const title = pickClauseTitle(row);
                const traceRow = statusMap.get(ref) || (controls.length === 0 ? row : null);
                const covered = !!traceRow?.covered;
                const evidenceIds: number[] = Array.isArray(traceRow?.evidence_ids) ? traceRow.evidence_ids : [];
                const required = traceRow?.evidence_required || '';
                const available = traceRow?.available_in_system;
                return (
                  <tr key={ref || i}>
                    <td className="px-2 py-2 align-top">
                      {covered ? (
                        <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                      ) : (
                        <XCircle className="h-4 w-4 text-amber-600" />
                      )}
                    </td>
                    <td className="px-2 py-2 align-top text-xs font-mono text-gray-900">{ref}</td>
                    <td className="px-2 py-2 align-top text-xs text-gray-700">{title}</td>
                    <td className="px-2 py-2 align-top text-xs">
                      {covered ? (
                        evidenceIds.length === 0 ? (
                          <span className="text-emerald-700">covered</span>
                        ) : (
                          <span className="text-emerald-700">
                            {evidenceIds.slice(0, 3).map((eid) => {
                              const ev = evidenceCatalog.find((e) => e.id === eid);
                              return ev?.name || `#${eid}`;
                            }).join(', ')}
                            {evidenceIds.length > 3 ? ` +${evidenceIds.length - 3}` : ''}
                          </span>
                        )
                      ) : required ? (
                        <span className="text-gray-700">Needs: {required}</span>
                      ) : (
                        <span className="text-gray-400">—</span>
                      )}
                    </td>
                    <td className="px-2 py-2 align-top text-xs">
                      {covered ? (
                        <span className="text-gray-400">—</span>
                      ) : available === true ? (
                        <span className="inline-flex items-center gap-1 text-emerald-700">
                          <CheckCircle2 className="h-3 w-3" /> Candidate in system
                        </span>
                      ) : available === false ? (
                        <span className="inline-flex items-center gap-1 text-amber-700">
                          <Upload className="h-3 w-3" /> Upload needed
                        </span>
                      ) : (
                        <Link href={`${GRC_FRONTEND_URL}/evidence`} target="_blank" className="text-emerald-700 hover:text-emerald-900">
                          Review in GRC
                        </Link>
                      )}
                    </td>
                  </tr>
                );
              })}
              {(controls.length === 0 && controlStatus.length === 0) && (
                <tr>
                  <td colSpan={5} className="px-2 py-6 text-center text-sm text-gray-500">
                    No controls found for this framework.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        </>
      )}
    </div>
  );
}

// Page-level entitlement gate — redirects to /pricing when the user does not
// have system access yet, so the pricing page comes up before any reasoning
// UI is shown. Strictly additive: the inner page is unchanged.
export default function ComplyAgentReasoningPage() {
  return (
    <EntitlementGate require="system">
      <ComplyAgentReasoningPageInner />
    </EntitlementGate>
  );
}
