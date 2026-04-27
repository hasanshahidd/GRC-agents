'use client';

import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import {
  ShieldCheck, FileCheck2, Layers, Loader2, AlertCircle, RefreshCw, ExternalLink,
  ChevronDown, ChevronRight, Trash2, Search, Filter,
} from 'lucide-react';
import { agenticApi, GRC_FRONTEND_URL } from '@/lib/api';
import { EntitlementGate } from '@/components/EntitlementGate';

// ---------------------------------------------------------------------------
// ComplyAgent-specific activity page.
//
// Why a dedicated page (instead of reusing AgentActivityPage):
//   AgentActivityPage was built around the PolicyAgent run shape — gap_detect
//   findings, framework_summaries, executive_summary, planned action steps,
//   etc. ComplyAgent runs have a fundamentally different trace shape:
//     - module=evidence  -> trace.framework_links[], trace.policy_links[],
//                           trace.uncovered_controls[]
//     - module=framework -> trace.control_status[] (covered/uncovered + needed)
//   This page renders those fields directly so the user sees what's actually
//   in the run instead of the policy-shaped shells which show empty stats.
// ---------------------------------------------------------------------------

type ModuleFilter = 'all' | 'evidence' | 'framework';
type StatusFilter = 'all' | 'completed' | 'failed' | 'pending' | 'running';

interface ComplyRun {
  id: number;
  session_number?: number;
  module?: string;
  intent?: string;
  task_key?: string;
  status?: string;
  approval_status?: string;
  risk_level?: string;
  confidence?: number;
  metrics?: any;
  payload?: any;
  trace?: any;
  created_at?: string;
  updated_at?: string;
  forwarded_grc_run_id?: number;
}

function ComplyAgentActivityContent() {
  const searchParams = useSearchParams();
  const focusRunId = Number(searchParams.get('run') || '') || null;
  const [moduleFilter, setModuleFilter] = useState<ModuleFilter>('all');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [search, setSearch] = useState('');
  const [expandedId, setExpandedId] = useState<number | null>(focusRunId);
  const focusedRowRef = useRef<HTMLLIElement | null>(null);

  const runsQuery = useQuery({
    queryKey: ['comply-agent-activity-runs'],
    queryFn: async () => {
      const r = await agenticApi.listRuns({ limit: 100 });
      const all = (r.data || []) as ComplyRun[];
      return all.filter((run) => {
        const m = String(run?.module || '').toLowerCase();
        return m === 'evidence' || m === 'framework';
      });
    },
    refetchInterval: 8000,
  });

  // When arriving via /comply-agent/activity?run=27, expand and scroll to that row.
  useEffect(() => {
    if (focusRunId && focusedRowRef.current) {
      focusedRowRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [focusRunId, runsQuery.data]);

  const filteredRuns = useMemo(() => {
    let runs = runsQuery.data || [];
    if (moduleFilter !== 'all') runs = runs.filter((r) => String(r.module).toLowerCase() === moduleFilter);
    if (statusFilter !== 'all') runs = runs.filter((r) => String(r.status).toLowerCase() === statusFilter);
    const q = search.trim().toLowerCase();
    if (q) {
      runs = runs.filter((r) => {
        const haystack = [
          `#${r.id}`,
          r.intent,
          r.task_key,
          r.module,
          r.status,
          JSON.stringify(r.payload || {}),
          (r.trace?.evidence_title || ''),
        ].join(' ').toLowerCase();
        return haystack.includes(q);
      });
    }
    return runs;
  }, [runsQuery.data, moduleFilter, statusFilter, search]);

  const counts = useMemo(() => {
    const all = runsQuery.data || [];
    return {
      total: all.length,
      evidence: all.filter((r) => String(r.module) === 'evidence').length,
      framework: all.filter((r) => String(r.module) === 'framework').length,
      completed: all.filter((r) => String(r.status) === 'completed').length,
      failed: all.filter((r) => String(r.status) === 'failed').length,
    };
  }, [runsQuery.data]);

  return (
    <div className="space-y-6">
      <div className="page-header flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="page-title">ComplyAgent Activity</h1>
          <p className="page-description">
            Evidence-linking and framework-coverage runs. Each row shows what was actually linked or
            flagged as missing. Click a row to expand the full trace.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => runsQuery.refetch()}
            className="btn-ghost"
            disabled={runsQuery.isFetching}
          >
            {runsQuery.isFetching ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
            Refresh
          </button>
        </div>
      </div>

      {/* Stat strip */}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        <StatCard label="Total runs" value={counts.total} tone="slate" />
        <StatCard label="Evidence linking" value={counts.evidence} tone="emerald" icon={FileCheck2} />
        <StatCard label="Framework coverage" value={counts.framework} tone="emerald" icon={Layers} />
        <StatCard label="Completed" value={counts.completed} tone="emerald" />
        <StatCard label="Failed" value={counts.failed} tone={counts.failed > 0 ? 'red' : 'slate'} />
      </div>

      {/* Filters */}
      <div className="card">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div>
            <label className="mb-1 flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wider text-gray-600">
              <Filter className="h-3 w-3" />
              Reasoning kind
            </label>
            <select
              value={moduleFilter}
              onChange={(e) => setModuleFilter(e.target.value as ModuleFilter)}
              className="w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm focus:border-emerald-500 focus:outline-none"
            >
              <option value="all">All ({counts.total})</option>
              <option value="evidence">Evidence linking ({counts.evidence})</option>
              <option value="framework">Framework coverage ({counts.framework})</option>
            </select>
          </div>
          <div>
            <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-gray-600">Status</label>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as StatusFilter)}
              className="w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm focus:border-emerald-500 focus:outline-none"
            >
              <option value="all">All</option>
              <option value="completed">Completed</option>
              <option value="failed">Failed</option>
              <option value="pending">Pending</option>
              <option value="running">Running</option>
            </select>
          </div>
          <div>
            <label className="mb-1 flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wider text-gray-600">
              <Search className="h-3 w-3" />
              Search
            </label>
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="run id, intent, evidence title…"
              className="w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm focus:border-emerald-500 focus:outline-none"
            />
          </div>
        </div>
        {(moduleFilter !== 'all' || statusFilter !== 'all' || search) && (
          <div className="mt-2 flex items-center gap-2 text-xs text-gray-600">
            <span>Showing {filteredRuns.length} of {runsQuery.data?.length || 0}</span>
            <button
              onClick={() => { setModuleFilter('all'); setStatusFilter('all'); setSearch(''); }}
              className="text-emerald-700 hover:text-emerald-900 underline"
            >
              clear filters
            </button>
          </div>
        )}
      </div>

      {/* Runs list */}
      <div className="card">
        {runsQuery.isLoading ? (
          <div className="flex h-32 items-center justify-center">
            <Loader2 className="h-6 w-6 animate-spin text-emerald-600" />
          </div>
        ) : runsQuery.isError ? (
          <div className="flex items-center gap-2 text-red-700">
            <AlertCircle className="h-5 w-5" />
            Failed to load ComplyAgent runs.
          </div>
        ) : filteredRuns.length === 0 ? (
          <div className="empty-state py-10">
            <ShieldCheck className="h-8 w-8 text-gray-400" />
            <p className="empty-state-title">No ComplyAgent runs match your filters</p>
            <p className="empty-state-description">
              Trigger a run from <Link href="/comply-agent" className="text-emerald-700 underline hover:text-emerald-900">/comply-agent</Link>.
            </p>
          </div>
        ) : (
          <ul className="divide-y divide-gray-100">
            {filteredRuns.map((run) => (
              <ComplyRunRow
                key={run.id}
                run={run}
                expanded={expandedId === run.id}
                onToggle={() => setExpandedId(expandedId === run.id ? null : run.id)}
                rowRef={focusRunId === run.id ? focusedRowRef : undefined}
                highlight={focusRunId === run.id}
              />
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function StatCard({
  label, value, tone, icon: Icon,
}: {
  label: string; value: number | string; tone: 'slate' | 'emerald' | 'red' | 'amber' | 'blue';
  icon?: React.ComponentType<{ className?: string }>;
}) {
  const tones = {
    slate:   'border-slate-200 bg-slate-50/50',
    emerald: 'border-emerald-200 bg-emerald-50/50',
    red:     'border-red-200 bg-red-50/50',
    amber:   'border-amber-200 bg-amber-50/50',
    blue:    'border-blue-200 bg-blue-50/50',
  };
  return (
    <div className={`rounded-lg border p-3 ${tones[tone]}`}>
      <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-gray-700">
        {Icon && <Icon className="h-3 w-3" />}
        {label}
      </div>
      <p className="mt-1 text-2xl font-semibold text-gray-900">{value}</p>
    </div>
  );
}

function ComplyRunRow({
  run, expanded, onToggle, rowRef, highlight,
}: {
  run: ComplyRun;
  expanded: boolean;
  onToggle: () => void;
  rowRef?: React.RefObject<HTMLLIElement>;
  highlight?: boolean;
}) {
  const isEvidence = String(run.module) === 'evidence';
  const isFramework = String(run.module) === 'framework';
  const status = String(run.status || '').toLowerCase();
  const trace = run.trace || {};
  const fwLinks: any[] = Array.isArray(trace.framework_links) ? trace.framework_links : [];
  const policyLinks: any[] = Array.isArray(trace.policy_links) ? trace.policy_links : [];
  const uncovered: any[] = Array.isArray(trace.uncovered_controls) ? trace.uncovered_controls : [];
  const controlStatus: any[] = Array.isArray(trace.control_status) ? trace.control_status : [];
  const coveredCount = controlStatus.filter((s) => s?.covered).length;
  const totalControls = controlStatus.length;

  const Icon = isEvidence ? FileCheck2 : Layers;
  const iconBg = isEvidence ? 'bg-emerald-100 text-emerald-700' : 'bg-blue-100 text-blue-700';
  const moduleLabel = isEvidence ? 'Evidence linking' : isFramework ? 'Framework coverage' : run.module;

  const evTitle = trace.evidence_title || (isEvidence && run.payload?.evidence_id ? `Evidence #${run.payload.evidence_id}` : '');
  const fwName = (controlStatus[0]?.framework_name as string) || (isFramework && run.payload?.framework_id ? `Framework #${run.payload.framework_id}` : '');
  const subjectTitle = isEvidence ? evTitle : fwName;

  const dateStr = run.updated_at || run.created_at;
  const date = dateStr ? new Date(dateStr) : null;
  const dateLabel = date && !Number.isNaN(date.getTime()) ? date.toLocaleString() : '';

  const approvalStatus = String(run.approval_status || '').toLowerCase();
  const needsApproval = approvalStatus === 'pending';

  return (
    <li ref={rowRef} className={highlight ? 'ring-2 ring-emerald-400 ring-offset-1 rounded-lg' : ''}>
      <div className="flex w-full items-start gap-3 p-3 transition-colors hover:bg-gray-50">
        <button
          onClick={onToggle}
          className="flex flex-1 items-start gap-3 text-left"
        >
        <div className={`flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg ${iconBg}`}>
          <Icon className="h-4 w-4" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold text-gray-900">Run #{run.id}</span>
            <span className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">{moduleLabel}</span>
            <StatusBadge status={status} />
            <ApprovalBadge approval={String(run.approval_status || '')} />
            {run.risk_level && <RiskBadge risk={String(run.risk_level)} />}
          </div>
          {subjectTitle && (
            <p className="mt-0.5 truncate text-sm text-gray-700" title={subjectTitle}>
              {subjectTitle}
            </p>
          )}
          {/* Headline numbers tailored per module */}
          <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-gray-600">
            {isEvidence && (
              <>
                <span><strong className="text-emerald-700">{fwLinks.length}</strong> control link(s)</span>
                <span><strong className="text-blue-700">{policyLinks.length}</strong> policy statement link(s)</span>
                <span><strong className="text-amber-700">{uncovered.length}</strong> uncovered</span>
                {run.confidence != null && <span>confidence <strong>{Number(run.confidence).toFixed(1)}</strong>/100</span>}
              </>
            )}
            {isFramework && (
              <>
                <span><strong className="text-emerald-700">{coveredCount}</strong> covered</span>
                <span><strong className="text-amber-700">{Math.max(0, totalControls - coveredCount)}</strong> uncovered</span>
                <span>of <strong>{totalControls}</strong> control(s)</span>
              </>
            )}
            {dateLabel && <span>· {dateLabel}</span>}
          </div>
        </div>
        <div className="flex flex-shrink-0 items-center gap-1 text-gray-400">
          {expanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
        </div>
        </button>

        {/* "Go to Approvals" CTA — always visible at the row header when the
            run is awaiting approval, so the user doesn't have to expand the
            row to find the button. Stops the click from bubbling so the row
            doesn't toggle when they hit the link. */}
        {needsApproval && (
          <Link
            href={`/comply-agent/approvals?return_to=${encodeURIComponent('/comply-agent/activity?run=' + run.id)}#run-${run.id}`}
            onClick={(e) => e.stopPropagation()}
            className="inline-flex flex-shrink-0 items-center gap-1 self-center rounded-md border border-amber-400 bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-800 hover:bg-amber-100"
          >
            Go to Approvals
            <ChevronRight className="h-3 w-3" />
          </Link>
        )}
      </div>

      {expanded && (
        <div className="border-t border-gray-100 bg-gray-50/30 p-3">
          {status === 'failed' ? (
            <FailureBlock run={run} />
          ) : isEvidence ? (
            <EvidenceRunDetail run={run} fwLinks={fwLinks} policyLinks={policyLinks} uncovered={uncovered} />
          ) : isFramework ? (
            <FrameworkRunDetail run={run} controlStatus={controlStatus} />
          ) : (
            <p className="text-sm text-gray-500">Unknown module: {String(run.module)}</p>
          )}

          {/* Footer actions — only the ones that take the user somewhere
              they couldn't get to from this page. The page itself already
              shows full linking detail, so a "open this same run somewhere
              else in ComplyAgent" link is just noise. */}
          {(String(run.approval_status || '') === 'pending' || run.forwarded_grc_run_id) && (
            <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-gray-200 pt-3">
              {String(run.approval_status || '') === 'pending' && (
                <Link
                  href={`/comply-agent/approvals?return_to=${encodeURIComponent('/comply-agent/activity?run=' + run.id)}#run-${run.id}`}
                  className="inline-flex items-center gap-1 rounded-md border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs font-medium text-amber-800 hover:bg-amber-100"
                >
                  Review for approval
                  <ChevronRight className="h-3 w-3" />
                </Link>
              )}
              {run.forwarded_grc_run_id && (
                <a
                  href={`${GRC_FRONTEND_URL}/agentic/comply-agent/${isEvidence ? 'evidence' : 'framework'}?run_id=${run.forwarded_grc_run_id}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 rounded-md border border-emerald-300 bg-white px-3 py-1.5 text-xs font-medium text-emerald-700 hover:bg-emerald-50"
                >
                  <ExternalLink className="h-3 w-3" />
                  Open in Main GRC #{run.forwarded_grc_run_id}
                </a>
              )}
            </div>
          )}
        </div>
      )}
    </li>
  );
}

function StatusBadge({ status }: { status: string }) {
  const map: Record<string, string> = {
    completed: 'bg-emerald-100 text-emerald-800 border-emerald-200',
    failed:    'bg-red-100 text-red-800 border-red-200',
    running:   'bg-amber-100 text-amber-800 border-amber-200',
    queued:    'bg-amber-100 text-amber-800 border-amber-200',
  };
  const cls = map[status] || 'bg-slate-100 text-slate-700 border-slate-200';
  return <span className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider ${cls}`}>{status || '?'}</span>;
}

function ApprovalBadge({ approval }: { approval: string }) {
  if (!approval) return null;
  const map: Record<string, string> = {
    approved:     'bg-emerald-50 text-emerald-700 border-emerald-200',
    auto:         'bg-emerald-50 text-emerald-700 border-emerald-200',
    not_required: 'bg-slate-50 text-slate-700 border-slate-200',
    pending:      'bg-amber-50 text-amber-700 border-amber-200',
    rejected:     'bg-red-50 text-red-700 border-red-200',
  };
  const cls = map[approval] || 'bg-slate-50 text-slate-700 border-slate-200';
  return <span className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${cls}`}>{approval.replace('_', ' ')}</span>;
}

function RiskBadge({ risk }: { risk: string }) {
  const r = risk.toLowerCase();
  const map: Record<string, string> = {
    high:   'bg-red-50 text-red-800 border-red-200',
    medium: 'bg-amber-50 text-amber-800 border-amber-200',
    low:    'bg-emerald-50 text-emerald-700 border-emerald-200',
  };
  const cls = map[r] || 'bg-slate-50 text-slate-700 border-slate-200';
  return <span className={`rounded-full border px-2 py-0.5 text-[10px] font-medium capitalize ${cls}`}>{r} risk</span>;
}

function EvidenceRunDetail({
  run, fwLinks, policyLinks, uncovered,
}: {
  run: ComplyRun; fwLinks: any[]; policyLinks: any[]; uncovered: any[];
}) {
  const trace = run.trace || {};
  const summary = trace.executive_summary || trace.summary;
  const metrics = run.metrics || {};
  const noContentWarning = trace.no_content_warning;
  const totalLinks = fwLinks.length + policyLinks.length;
  const totalAnalyzed = (metrics.controls_analyzed ?? 0)
    || (uncovered.length + totalLinks);
  const ocrStatus = trace.ocr_status as string | undefined;
  const ocrTriggered = !!trace.ocr_triggered_this_run;
  const ocrChars = Number(trace.ocr_extracted_chars || 0);
  const ocrError = trace.ocr_error as string | undefined;

  return (
    <div className="space-y-3">
      {/* OCR provenance — when this run had to call Main GRC's OCR pipeline
          (because the evidence is an image/PDF without a description), tell
          the user. Either it succeeded ("OCR extracted N chars") or failed
          ("OCR failed: ...") — both are useful to know. */}
      {(ocrTriggered || ocrError) && (
        <div className={`rounded-md border p-3 ${
          ocrError ? 'border-red-200 bg-red-50/60' : ocrChars > 0 ? 'border-emerald-200 bg-emerald-50/40' : 'border-amber-200 bg-amber-50/40'
        }`}>
          <p className={`text-[11px] font-semibold uppercase tracking-wider ${
            ocrError ? 'text-red-800' : ocrChars > 0 ? 'text-emerald-800' : 'text-amber-800'
          }`}>
            OCR · this run
          </p>
          <p className="mt-1 text-sm text-gray-800">
            {ocrError
              ? `Main GRC OCR failed: ${ocrError}. The AI proceeded with filename signal only.`
              : ocrChars > 0
                ? `Main GRC OCR extracted ${ocrChars.toLocaleString()} chars of text from this image/PDF before linking — the AI evaluated against that content.`
                : `OCR was triggered but produced no text. The AI proceeded with filename signal only.`}
          </p>
        </div>
      )}

      {/* Always show the AI summary — even on 0-link runs, it tells the user
          what the AI did. Previously hidden behind the warning banner. */}
      {summary && (
        <div className={`rounded-md border p-3 ${
          totalLinks === 0 ? 'border-amber-200 bg-amber-50/50' : 'border-emerald-200 bg-white'
        }`}>
          <p className={`text-[11px] font-semibold uppercase tracking-wider ${
            totalLinks === 0 ? 'text-amber-800' : 'text-emerald-700'
          }`}>AI reasoning · this run</p>
          <p className="mt-1 text-sm text-gray-800">{summary}</p>
          {noContentWarning && (
            <p className="mt-2 rounded border border-amber-300 bg-white p-2 text-xs text-amber-900">
              <strong>Why this happened:</strong> {noContentWarning}
            </p>
          )}
        </div>
      )}

      {/* Metric strip — always visible. 0/0/N is informative ("AI looked at N
          clauses, none matched"), not noise. */}
      <div className="grid grid-cols-2 gap-2 md:grid-cols-5 text-xs">
        <Metric label="Clauses analyzed"  value={totalAnalyzed} />
        <Metric label="Controls linked" value={metrics.framework_links ?? fwLinks.length} />
        <Metric label="Policy statements linked" value={metrics.policy_links ?? policyLinks.length} />
        <Metric label="Not addressed"     value={uncovered.length} />
        <Metric label="Avg confidence"    value={run.confidence != null ? `${Number(run.confidence).toFixed(1)}/100` : '—'} />
      </div>

      {/* Linked controls + policies — the "linking" the user wants to see.
          When 0, show an explicit empty state explaining what to do next
          rather than a silent blank box. */}
      <div className="grid gap-3 md:grid-cols-2">
        <DetailList
          tone="emerald"
          title={`Linked controls (${fwLinks.length}) — produced by THIS run`}
          empty={totalAnalyzed > 0
            ? `AI evaluated ${totalAnalyzed} clause(s); none reached the link threshold (≥30% confidence). See "AI reasoning per clause" below for why.`
            : 'No clauses were analyzed.'}
          rows={fwLinks.slice(0, 12).map((l) => ({
            ref: `${l.framework_name || `Framework ${l.framework_id || ''}`} · ${l.clause_ref || l.control_id || '?'}`,
            title: l.title || l.clause_title,
            sub: l.rationale || l.match_evidence || (l.compliance_status ? `Status: ${String(l.compliance_status).replace(/_/g, ' ')}` : ''),
            score: l.confidence,
          }))}
          overflow={fwLinks.length - 12}
        />
        <DetailList
          tone="blue"
          title={`Linked policy statements (${policyLinks.length}) — produced by THIS run`}
          empty={totalAnalyzed > 0
            ? 'AI did not link this evidence to any policy statement in scope.'
            : 'No policy statements were analyzed.'}
          rows={policyLinks.slice(0, 12).map((l) => ({
            ref: `${l.document_title || `Document ${l.document_id || ''}`} · §${l.statement_ref || '?'}`,
            title: l.title,
            sub: l.rationale || l.match_evidence || l.matched_text || (l.compliance_status ? `Status: ${String(l.compliance_status).replace(/_/g, ' ')}` : ''),
            score: l.confidence,
          }))}
          overflow={policyLinks.length - 12}
        />
      </div>

      {/* AI reasoning per non-link — show WHY the AI didn't link, with the
          actual model rationale. Top 5 by AI confidence (closest misses). When
          there ARE links, this is a small "also considered" section. When
          there are NO links, it's the main signal — proves the AI ran, shows
          its reasoning, and gives the user something concrete to react to. */}
      {uncovered.length > 0 && (
        <div className="rounded-lg border border-amber-200 bg-amber-50/30 p-3">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-amber-800">
            {totalLinks === 0 ? 'AI reasoning per clause' : 'Closest misses (AI considered, did not link)'}
            <span className="ml-1 font-normal normal-case text-amber-700">
              ({Math.min(uncovered.length, totalLinks === 0 ? 8 : 5)} of {uncovered.length})
            </span>
          </p>
          <p className="mt-0.5 text-[11px] text-gray-600">
            {totalLinks === 0
              ? 'The AI evaluated each clause but didn\'t find enough match. Top entries by AI confidence below — read the rationale to see what was missing.'
              : 'Sample of clauses the AI considered but ranked below the link threshold.'}
          </p>
          <ul className="mt-2 space-y-1.5 overflow-y-auto pr-1" style={{ maxHeight: '32rem' }}>
            {uncovered
              .slice()
              .sort((a, b) => (Number(b.confidence) || 0) - (Number(a.confidence) || 0))
              .map((u: any, i: number) => {
                const conf = Number(u.confidence) || 0;
                const confPct = conf <= 1 ? Math.round(conf * 100) : Math.round(conf);
                return (
                  <li key={i} className="rounded border border-amber-100 bg-white p-2 text-xs">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <p className="font-mono font-semibold text-gray-900">
                          {u.framework_name || `Framework ${u.framework_id || ''}`} · {u.clause_ref || u.control_id || '?'}
                        </p>
                        {(u.title || u.clause_title) && (
                          <p className="text-gray-800">{u.title || u.clause_title}</p>
                        )}
                        {u.ai_reasoning && (
                          <p className="mt-1 text-[11px] text-gray-700">
                            <span className="font-semibold text-amber-800">AI:</span> {u.ai_reasoning}
                          </p>
                        )}
                        {!u.ai_reasoning && u.evidence_required && (
                          <p className="mt-1 text-[11px] text-gray-600">
                            <span className="font-semibold text-amber-800">Would need:</span> {u.evidence_required}
                          </p>
                        )}
                      </div>
                      {confPct > 0 && (
                        <span className="flex-shrink-0 rounded-full bg-gray-100 px-2 py-0.5 text-[10px] font-medium text-gray-700">
                          {confPct}%
                        </span>
                      )}
                    </div>
                  </li>
                );
              })}
          </ul>
          <p className="mt-2 text-[10px] text-gray-500">
            Showing all {uncovered.length} item(s) — scroll inside the panel.
          </p>
        </div>
      )}

      {/* Helpful next step when nothing linked at all */}
      {totalLinks === 0 && totalAnalyzed > 0 && (
        <div className="rounded-md border border-blue-200 bg-blue-50/40 p-3 text-xs text-blue-900">
          <p className="font-semibold">Next step</p>
          <p className="mt-1">
            Add a description or content summary to this evidence in Main GRC describing what
            it actually shows (configurations, controls applied, scope, etc.). Then re-run linking
            — the AI will have specific text to match against the clauses.
          </p>
        </div>
      )}
    </div>
  );
}

function FrameworkRunDetail({ run, controlStatus }: { run: ComplyRun; controlStatus: any[] }) {
  const summary = run.trace?.executive_summary;
  const covered = controlStatus.filter((s) => s?.covered);
  const uncovered = controlStatus.filter((s) => !s?.covered);
  const inSystem = uncovered.filter((s) => s?.available_in_system === true);
  const uploadNeeded = uncovered.filter((s) => s?.available_in_system === false);

  return (
    <div className="space-y-3">
      {summary && (
        <div className="rounded-md border border-emerald-200 bg-white p-3">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-emerald-700">AI summary · this run</p>
          <p className="mt-1 text-sm text-gray-800">{summary}</p>
        </div>
      )}

      <div className="grid grid-cols-2 gap-2 md:grid-cols-5 text-xs">
        <Metric label="Total controls" value={controlStatus.length} />
        <Metric label="Covered" value={covered.length} />
        <Metric label="Uncovered" value={uncovered.length} />
        <Metric label="Candidate in system" value={inSystem.length} />
        <Metric label="Upload needed" value={uploadNeeded.length} />
      </div>

      <ScrollableDetailList
        tone="emerald"
        title={`Covered controls (${covered.length}) — already have evidence linked`}
        empty="No controls covered yet."
        rows={covered.map((s) => ({
          ref: s.clause_ref || s.control_id || '?',
          title: s.title || s.clause_title || '',
          sub: Array.isArray(s.evidence_ids) && s.evidence_ids.length > 0
            ? `Evidence: ${s.evidence_ids.slice(0, 3).map((id: number) => `#${id}`).join(', ')}${s.evidence_ids.length > 3 ? ` +${s.evidence_ids.length - 3}` : ''}`
            : '',
        }))}
      />

      <ScrollableDetailList
        tone="amber"
        title={`Uncovered controls (${uncovered.length}) — need evidence`}
        empty="Every control is covered."
        rows={uncovered.map((s) => ({
          ref: s.clause_ref || s.control_id || '?',
          title: s.title || s.clause_title || '',
          sub: [
            s.evidence_required ? `Needs: ${s.evidence_required}` : '',
            s.available_in_system === true ? '✓ Candidate in system' : s.available_in_system === false ? '⚠ Upload needed' : '',
          ].filter(Boolean).join(' · '),
        }))}
      />
    </div>
  );
}

// Scrollable variant of DetailList — renders ALL rows inside a fixed-height
// scrollable container instead of slicing to N + "+M more not shown". Used
// for framework coverage where the user genuinely needs every control row
// to be reachable (e.g. SOX has 50+ controls and there's no other surface
// where they show up).
function ScrollableDetailList({
  tone, title, empty, rows, maxHeight = '32rem',
}: {
  tone: 'emerald' | 'blue' | 'amber';
  title: string;
  empty: string;
  rows: Array<{ ref: string; title?: string; sub?: string; score?: number }>;
  maxHeight?: string;
}) {
  const tones = {
    emerald: 'border-emerald-200 bg-emerald-50/30 text-emerald-800',
    blue:    'border-blue-200 bg-blue-50/30 text-blue-800',
    amber:   'border-amber-200 bg-amber-50/30 text-amber-800',
  };
  return (
    <div className={`rounded-lg border p-3 ${tones[tone]}`}>
      <p className="text-[11px] font-semibold uppercase tracking-wider">{title}</p>
      {rows.length === 0 ? (
        <p className="mt-2 text-xs text-gray-600">{empty}</p>
      ) : (
        <ul className="mt-2 space-y-1.5 overflow-y-auto pr-1" style={{ maxHeight }}>
          {rows.map((r, i) => {
            const scorePct = typeof r.score === 'number'
              ? r.score <= 1 ? Math.round(r.score * 100) : Math.round(r.score)
              : null;
            return (
              <li key={i} className="rounded border border-gray-200 bg-white p-2 text-xs">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="font-mono font-semibold text-gray-900">{r.ref}</p>
                    {r.title && <p className="text-gray-800">{r.title}</p>}
                    {r.sub && <p className="mt-0.5 text-[11px] text-gray-600">{r.sub}</p>}
                  </div>
                  {scorePct != null && (
                    <span className={`flex-shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                      scorePct >= 80 ? 'bg-emerald-100 text-emerald-800' : scorePct >= 50 ? 'bg-amber-100 text-amber-800' : 'bg-gray-100 text-gray-700'
                    }`}>{scorePct}%</span>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {rows.length > 0 && (
        <p className="mt-2 text-[10px] text-gray-500">
          Showing all {rows.length} item(s) — scroll inside the panel.
        </p>
      )}
    </div>
  );
}

function FailureBlock({ run }: { run: ComplyRun }) {
  const errMsg = String((run as any)?.error || '').trim();
  const errType = String((run as any)?.error_type || '').trim();
  const isQuota = /insufficient_quota|quota|429|billing/i.test(errMsg);
  const isAuth = /401|403|invalid_api_key|incorrect api key/i.test(errMsg);
  const headline = isQuota
    ? 'OpenAI quota exhausted — top up the API key to resume reasoning.'
    : isAuth
    ? 'OpenAI authentication failed — check the API key.'
    : 'This run failed during reasoning.';
  return (
    <div className="rounded-md border border-red-200 bg-red-50 p-3">
      <div className="flex items-start gap-2">
        <AlertCircle className="mt-0.5 h-5 w-5 flex-shrink-0 text-red-600" />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-red-900">Run failed</p>
          <p className="mt-1 text-sm text-red-800">{headline}</p>
          {errMsg && (
            <details className="mt-2">
              <summary className="cursor-pointer text-xs font-medium text-red-700 hover:text-red-900">Error detail</summary>
              <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded border border-red-200 bg-white p-2 text-[11px] text-red-900">
                {errType ? `[${errType}] ` : ''}{errMsg}
              </pre>
            </details>
          )}
        </div>
      </div>
    </div>
  );
}

function Metric({ label, value }: { label: string; value: number | string }) {
  return (
    <div className="rounded-md border border-gray-200 bg-white p-2">
      <p className="text-[10px] font-semibold uppercase tracking-wider text-gray-500">{label}</p>
      <p className="mt-0.5 text-sm font-semibold text-gray-900">{value}</p>
    </div>
  );
}

function DetailList({
  tone, title, empty, rows, overflow,
}: {
  tone: 'emerald' | 'blue' | 'amber';
  title: string;
  empty: string;
  rows: Array<{ ref: string; title?: string; sub?: string; score?: number }>;
  overflow: number;
}) {
  const tones = {
    emerald: 'border-emerald-200 bg-emerald-50/30 text-emerald-800',
    blue:    'border-blue-200 bg-blue-50/30 text-blue-800',
    amber:   'border-amber-200 bg-amber-50/30 text-amber-800',
  };
  return (
    <div className={`rounded-lg border p-3 ${tones[tone]}`}>
      <p className="text-[11px] font-semibold uppercase tracking-wider">{title}</p>
      {rows.length === 0 ? (
        <p className="mt-2 text-xs text-gray-600">{empty}</p>
      ) : (
        <ul className="mt-2 space-y-1.5">
          {rows.map((r, i) => {
            const scorePct = typeof r.score === 'number'
              ? r.score <= 1 ? Math.round(r.score * 100) : Math.round(r.score)
              : null;
            return (
              <li key={i} className="rounded border border-gray-200 bg-white p-2 text-xs">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="font-mono font-semibold text-gray-900">{r.ref}</p>
                    {r.title && <p className="text-gray-800">{r.title}</p>}
                    {r.sub && <p className="mt-0.5 text-[11px] text-gray-600">{r.sub}</p>}
                  </div>
                  {scorePct != null && (
                    <span className={`flex-shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                      scorePct >= 80 ? 'bg-emerald-100 text-emerald-800' : scorePct >= 50 ? 'bg-amber-100 text-amber-800' : 'bg-gray-100 text-gray-700'
                    }`}>{scorePct}%</span>
                  )}
                </div>
              </li>
            );
          })}
          {overflow > 0 && <li className="text-[11px] italic text-gray-500">+{overflow} more</li>}
        </ul>
      )}
    </div>
  );
}

export default function ComplyAgentActivityPage() {
  return (
    <EntitlementGate require="system">
      <Suspense fallback={
        <div className="flex h-64 items-center justify-center">
          <Loader2 className="h-8 w-8 animate-spin text-emerald-600" />
        </div>
      }>
        <ComplyAgentActivityContent />
      </Suspense>
    </EntitlementGate>
  );
}
