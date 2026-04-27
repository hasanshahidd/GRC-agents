'use client';

import { Suspense, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useParams, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { ArrowLeft, BarChart3, ChevronDown, ChevronRight, Download, Loader2, Search, Wand2 } from 'lucide-react';
import { agenticApi, governanceApi } from '@/lib/api';

function safe(value: any): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'object') {
    for (const k of ['summary', 'change_instruction', 'description', 'message', 'text', 'name', 'title']) {
      if (typeof value[k] === 'string' && value[k]) return value[k];
    }
    try { return JSON.stringify(value); } catch { return ''; }
  }
  return String(value);
}

const CS: Record<string, { label: string; bg: string; text: string }> = {
  fully_compliant: { label: 'Fully Compliant', bg: 'bg-emerald-100', text: 'text-emerald-800' },
  partially_compliant: { label: 'Partially Compliant', bg: 'bg-amber-100', text: 'text-amber-800' },
  not_addressed: { label: 'Not Addressed', bg: 'bg-red-100', text: 'text-red-800' },
  not_applicable: { label: 'Not Applicable', bg: 'bg-gray-100', text: 'text-gray-600' },
};
const RS: Record<string, { label: string; bg: string; text: string }> = {
  critical: { label: 'Critical', bg: 'bg-red-100', text: 'text-red-800' },
  high: { label: 'High', bg: 'bg-orange-100', text: 'text-orange-800' },
  medium: { label: 'Medium', bg: 'bg-amber-100', text: 'text-amber-800' },
  low: { label: 'Low', bg: 'bg-blue-100', text: 'text-blue-700' },
};
const RMS: Record<string, { label: string; bg: string; text: string }> = {
  open: { label: 'Open', bg: 'bg-red-100', text: 'text-red-800' },
  in_progress: { label: 'In Progress', bg: 'bg-amber-100', text: 'text-amber-800' },
  closed: { label: 'Closed', bg: 'bg-emerald-100', text: 'text-emerald-800' },
  accepted_risk: { label: 'Accepted Risk', bg: 'bg-purple-100', text: 'text-purple-800' },
};

function Badge({ style }: { style: { label: string; bg: string; text: string } }) {
  return <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${style.bg} ${style.text}`}>{style.label}</span>;
}

function TextCell({ text, maxLen = 120 }: { text: string; maxLen?: number }) {
  const [expanded, setExpanded] = useState(false);
  if (!text) return <span className="text-gray-400">--</span>;
  const isLong = text.length > maxLen;
  return (
    <div>
      <p className="whitespace-normal break-words">{expanded ? text : (isLong ? text.slice(0, maxLen) + '...' : text)}</p>
      {isLong && (
        <button type="button" onClick={(e) => { e.stopPropagation(); setExpanded(!expanded); }}
          className="mt-1 text-[11px] font-medium text-blue-700 hover:text-blue-900">
          {expanded ? 'Read less' : 'Read more'}
        </button>
      )}
    </div>
  );
}

// One complete run section with its own bar + table
function RunSection({ run, findings }: { run: any; findings: any[] }) {
  const [isOpen, setIsOpen] = useState(false);
  const [viewMode, setViewMode] = useState<string>('all');
  const [search, setSearch] = useState('');

  const fc = Number(run.fully_compliant_count || 0);
  const pc = Number(run.partially_compliant_count || 0);
  const na = Number(run.not_addressed_count || 0);
  const total = Number(run.total_clauses_analyzed || findings.length);
  const nap = total - fc - pc - na;
  // Weighted coverage %: fully compliant counts as 1.0, partially compliant
  // as 0.5, not addressed as 0, not applicable excluded from denominator.
  // This avoids the misleading "0%" you'd see when there are partial
  // findings but no fully compliant ones.
  const inScope = fc + pc + na;
  const pct = inScope > 0 ? Math.round(((fc + 0.5 * pc) / inScope) * 1000) / 10 : 0;
  const color = pct >= 80 ? 'bg-green-500' : pct >= 60 ? 'bg-yellow-500' : 'bg-red-500';
  const textColor = pct >= 80 ? 'text-green-600' : pct >= 60 ? 'text-yellow-600' : 'text-red-600';
  const actionable = pc + na;

  // Filter
  let filtered = findings;
  if (viewMode === 'actionable') filtered = filtered.filter((f: any) => ['partially_compliant', 'not_addressed'].includes(f.compliance_status));
  else if (viewMode === 'fully_compliant') filtered = filtered.filter((f: any) => f.compliance_status === 'fully_compliant');
  else if (viewMode === 'not_applicable') filtered = filtered.filter((f: any) => f.compliance_status === 'not_applicable');
  if (search.trim()) {
    const q = search.toLowerCase();
    filtered = filtered.filter((f: any) =>
      String(f.clause_reference || '').toLowerCase().includes(q) ||
      String(f.clause_title || '').toLowerCase().includes(q) ||
      safe(f.ai_reasoning || '').toLowerCase().includes(q)
    );
  }

  return (
    <div className="rounded-xl border border-gray-300 bg-white overflow-hidden">
      {/* Run header - click to expand */}
      <button onClick={() => setIsOpen(!isOpen)} className="w-full text-left p-5 hover:bg-gray-50 transition-colors">
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-3">
            {isOpen ? <ChevronDown className="h-5 w-5 text-gray-400" /> : <ChevronRight className="h-5 w-5 text-gray-400" />}
            <div>
              <h3 className="text-base font-semibold text-gray-900">{run.framework_name || 'Unknown Framework'}</h3>
              <p className="text-xs text-gray-500 mt-0.5">
                Run #{run.id} | {total} clauses analyzed
                {(() => {
                  const raw = run.created_at || run.updated_at || run.started_at || run.completed_at;
                  if (!raw) return null;
                  const d = new Date(raw);
                  return Number.isNaN(d.getTime()) ? null : ` | ${d.toLocaleDateString()}`;
                })()}
              </p>
            </div>
          </div>
          <span className={`text-lg font-bold ${textColor}`}>{pct.toFixed(2)}%</span>
        </div>
        {/* Progress bar */}
        <div className="h-2.5 rounded-full bg-gray-100 overflow-hidden">
          <div className={`h-full rounded-full ${color} transition-all duration-500`} style={{ width: `${Math.max(pct, 1)}%` }} />
        </div>
        {/* Stats */}
        <div className="flex items-center gap-4 mt-2 text-xs">
          <span className="text-gray-600">{total} clauses</span>
          <span className="text-green-600">{fc} compliant</span>
          <span className="text-amber-600">{pc} partial</span>
          <span className="text-red-600">{na} not addressed</span>
          <span className="text-gray-500">{nap} N/A</span>
        </div>
        {/* Compliance % explainer + scope-quality warning. A high N/A ratio
            usually means the AI was too aggressive about "out of scope" —
            we surface that explicitly so the user knows to re-run with
            stronger scoping guidance instead of trusting a misleading 0%. */}
        {(() => {
          if (total === 0) return null;
          const naRatio = total > 0 ? nap / total : 0;
          const tooManyNA = naRatio > 0.5;
          const explainer = inScope === 0
            ? `No in-scope clauses — ${nap} of ${total} marked Not Applicable. Coverage % is 0 because there's nothing in scope to be compliant against.`
            : `Weighted coverage: ${fc} fully compliant + ${pc} partially compliant (counted at 50%) of ${inScope} in-scope clause(s)${nap > 0 ? ` · ${nap} Not Applicable, excluded from %` : ''}.`;
          return (
            <>
              <p className="mt-1.5 text-[11px] text-gray-500">{explainer}</p>
              {tooManyNA && (
                <div className="mt-2 rounded-md border border-amber-300 bg-amber-50 p-2 text-[11px] text-amber-900">
                  <strong>Scope warning:</strong> {nap} of {total} clauses ({Math.round(naRatio * 100)}%) were marked Not Applicable.
                  That's unusually high — the AI may have been too aggressive about scoping clauses out.
                  For most policy/framework pairs, in-scope coverage should be 50–90%. Consider re-running
                  the analysis (the prompt now pushes back harder against over-classifying as N/A) or
                  picking a more topically-aligned framework.
                </div>
              )}
            </>
          );
        })()}
      </button>

      {/* Expanded: filters + table */}
      {isOpen && (
        <div className="border-t border-gray-200">
          {/* Filters */}
          <div className="flex flex-wrap gap-3 p-4 border-b border-gray-200 bg-gray-50/50">
            <div className="flex items-center gap-1 rounded-lg border border-gray-300 bg-white px-1.5 py-1">
              {[
                { key: 'all', label: 'All Clauses', color: 'bg-blue-600' },
                { key: 'actionable', label: `Actionable (${actionable})`, color: 'bg-red-600' },
                { key: 'fully_compliant', label: `Compliant (${fc})`, color: 'bg-green-600' },
                { key: 'not_applicable', label: `N/A (${nap})`, color: 'bg-gray-600' },
              ].map((m) => (
                <button key={m.key} onClick={(e) => { e.stopPropagation(); setViewMode(m.key); }}
                  className={`rounded-md px-3 py-1 text-xs font-medium transition-colors ${viewMode === m.key ? `${m.color} text-white` : 'text-gray-700 hover:bg-gray-100'}`}>
                  {m.label}
                </button>
              ))}
            </div>
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-2 h-4 w-4 text-gray-400" />
              <input value={search} onChange={(e) => setSearch(e.target.value)}
                className="w-64 rounded-lg border border-gray-300 bg-white py-1.5 pl-9 pr-3 text-sm text-black focus:outline-none"
                placeholder="Search clause, title..." />
            </div>
          </div>

          {/* Table */}
          {filtered.length === 0 ? (
            <div className="flex h-32 items-center justify-center text-gray-500 text-sm">No findings match the filter.</div>
          ) : (
            <div className="overflow-x-auto max-h-[65vh]">
              <table className="w-full">
                <thead className="sticky top-0 z-10 shadow-sm">
                  <tr>
                    <th className="px-3 py-3 text-left text-xs font-medium uppercase tracking-wider text-gray-600 bg-gray-50 min-w-[130px]">Framework Clause</th>
                    <th className="px-3 py-3 text-left text-xs font-medium uppercase tracking-wider text-gray-600 bg-gray-50 min-w-[110px]">Compliance</th>
                    <th className="px-3 py-3 text-left text-xs font-medium uppercase tracking-wider text-gray-600 bg-gray-50 min-w-[180px]">Gap Description</th>
                    <th className="px-3 py-3 text-left text-xs font-medium uppercase tracking-wider text-gray-600 bg-gray-50 min-w-[70px]">Risk</th>
                    <th className="px-3 py-3 text-left text-xs font-medium uppercase tracking-wider text-gray-600 bg-gray-50 min-w-[240px]">Recommendation</th>
                    <th className="px-3 py-3 text-left text-xs font-medium uppercase tracking-wider text-gray-600 bg-gray-50 min-w-[240px]">How It Will Be Fixed</th>
                    <th className="px-3 py-3 text-left text-xs font-medium uppercase tracking-wider text-gray-600 bg-gray-50 min-w-[90px]">Owner</th>
                    <th className="px-3 py-3 text-left text-xs font-medium uppercase tracking-wider text-gray-600 bg-gray-50 min-w-[85px]">Target Date</th>
                    <th className="px-3 py-3 text-left text-xs font-medium uppercase tracking-wider text-gray-600 bg-gray-50 min-w-[80px]">Status</th>
                    <th className="px-3 py-3 text-left text-xs font-medium uppercase tracking-wider text-gray-600 bg-gray-50">Evidence</th>
                    <th className="px-3 py-3 text-left text-xs font-medium uppercase tracking-wider text-gray-600 bg-gray-50 min-w-[85px]">Updated</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {filtered.map((f: any, idx: number) => {
                    const cs = CS[f.compliance_status] || { label: f.compliance_status || '--', bg: 'bg-gray-100', text: 'text-gray-600' };
                    const rs = RS[String(f.risk_severity || 'low').toLowerCase()] || RS.low;
                    const rms = RMS[f.remediation_status] || { label: f.remediation_status || '--', bg: 'bg-gray-100', text: 'text-gray-600' };
                    const recText = safe(f.remediation_recommendation) || safe(f.fix_plan_template?.change_instruction) || safe(f.missing_requirement) || safe(f.ai_reasoning) || '';
                    const fixText = safe(f.fix_plan_template?.summary) || safe(f.fix_plan_template?.change_instruction) || recText;
                    return (
                      <tr key={f.id || idx} className="hover:bg-gray-50 transition-colors align-top">
                        <td className="px-3 py-3">
                          <div className="text-sm text-gray-800 font-mono">{f.clause_reference || '--'}</div>
                          {f.clause_title && <div className="text-xs text-gray-500 mt-0.5">{f.clause_title}</div>}
                        </td>
                        <td className="px-3 py-3"><Badge style={cs} /></td>
                        <td className="px-3 py-3 text-xs text-gray-800 max-w-[250px]"><TextCell text={safe(f.gap_description)} /></td>
                        <td className="px-3 py-3"><Badge style={rs} /></td>
                        <td className="px-3 py-3 text-xs text-gray-800 max-w-[300px]"><TextCell text={recText} maxLen={140} /></td>
                        <td className="px-3 py-3 text-xs text-gray-800 max-w-[300px]"><TextCell text={fixText} maxLen={140} /></td>
                        <td className="px-3 py-3 text-sm">{f.assigned_owner_name ? <span className="text-gray-800">{f.assigned_owner_name}</span> : <span className="text-gray-400 italic">Unassigned</span>}</td>
                        <td className="px-3 py-3 text-sm text-gray-800">{f.target_remediation_date ? new Date(f.target_remediation_date).toLocaleDateString() : '--'}</td>
                        <td className="px-3 py-3"><Badge style={rms} /></td>
                        <td className="px-3 py-3"><span className="inline-flex items-center justify-center rounded-full bg-gray-100 px-2 py-0.5 text-xs text-gray-800">{f.evidence_count || 0}</span></td>
                        <td className="px-3 py-3 text-sm text-gray-600">{f.updated_at ? new Date(f.updated_at).toLocaleDateString() : '--'}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function GapAnalysisContent() {
  const params = useParams();
  const searchParams = useSearchParams();
  const documentId = Number(params.documentId);
  // When the user arrives via "?runId=X" (e.g. after executing a specific
  // run from the session detail), narrow to JUST that run so the numbers
  // match the activity page header instead of aggregating every run on
  // the document.
  const focusRunId = (() => {
    const raw = searchParams.get('runId') || searchParams.get('analysis_run_id');
    if (!raw) return null;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : null;
  })();

  const runsQuery = useQuery({
    queryKey: ['gap-runs', documentId],
    queryFn: () => governanceApi.getGapRuns(documentId).then((r) => {
      const data = r.data;
      return Array.isArray(data) ? data : data?.runs || [data];
    }),
    enabled: documentId > 0,
  });

  const findingsQuery = useQuery({
    queryKey: ['gap-findings-all', documentId],
    queryFn: () => governanceApi.getGapFindings(documentId, {}).then((r) => {
      const data = r.data;
      return Array.isArray(data) ? data : data?.items || data?.findings || [];
    }),
    enabled: documentId > 0,
  });

  const allRuns: any[] = (runsQuery.data || []).filter((r: any) => r.status === 'completed');
  const runs: any[] = focusRunId
    ? allRuns.filter((r: any) => Number(r.id) === focusRunId)
    : allRuns;
  const allFindings: any[] = findingsQuery.data || [];

  // Fallback: if Main GRC has no persisted findings yet for the focused run
  // (e.g. the user just finished REASONING but hasn't EXECUTED yet — execution
  // is what writes findings into Main GRC's gap-analysis table), pull the
  // agent server's run.trace and synthesize a run/findings shape from it so
  // the page still renders the freshly-reasoned data instead of an empty state.
  const agentRunQuery = useQuery({
    queryKey: ['agent-run-for-gap-page', focusRunId],
    queryFn: async () => {
      if (!focusRunId) return null;
      const r = await agenticApi.getRun(focusRunId);
      return r.data as any;
    },
    enabled: focusRunId != null && runs.length === 0 && !runsQuery.isLoading && !findingsQuery.isLoading,
  });

  // Group findings by analysis_run_id
  let runSections = runs.map((run: any) => ({
    run,
    findings: allFindings.filter((f: any) => f.analysis_run_id === run.id),
  }));

  // If Main GRC returned nothing for the focused run, synthesize from trace.
  if (runSections.length === 0 && focusRunId && agentRunQuery.data?.run?.trace) {
    const agentRun = agentRunQuery.data.run;
    const trace = agentRun.trace || {};
    // Trace shape: trace.detailed_results[] = { framework_id, framework_name, findings[] }
    const detailed = Array.isArray(trace.detailed_results)
      ? trace.detailed_results
      : (Array.isArray(trace?.component_traces?.gap_detect?.detailed_results)
        ? trace.component_traces.gap_detect.detailed_results
        : []);
    const synthesized = detailed.map((fwResult: any, idx: number) => {
      const findings = Array.isArray(fwResult?.findings) ? fwResult.findings : [];
      const fc = findings.filter((f: any) => f.compliance_status === 'fully_compliant').length;
      const pc = findings.filter((f: any) => f.compliance_status === 'partially_compliant').length;
      const na = findings.filter((f: any) => f.compliance_status === 'not_addressed').length;
      const nap = findings.filter((f: any) => f.compliance_status === 'not_applicable').length;
      return {
        run: {
          id: agentRun.id,
          framework_name: fwResult.framework_name || `Framework ${fwResult.framework_id || idx + 1}`,
          status: 'completed',
          total_clauses_analyzed: findings.length,
          fully_compliant_count: fc,
          partially_compliant_count: pc,
          not_addressed_count: na,
          compliance_percentage: 0,  // RunSection recomputes weighted pct
          created_at: agentRun.updated_at || agentRun.created_at,
          // tag this row as synthesized so the header explainer can mention it
          _synthesized_from_agent_trace: true,
        },
        findings: findings.map((f: any) => ({
          ...f,
          analysis_run_id: agentRun.id,
        })),
      };
    });
    runSections = synthesized;
  }

  const handleExportCSV = () => {
    const rows = [['Run ID', 'Framework', 'Clause', 'Title', 'Compliance', 'Risk', 'Recommendation', 'How To Fix', 'Owner', 'Status', 'Updated']];
    for (const section of runSections) {
      for (const f of section.findings) {
        const rec = safe(f.remediation_recommendation) || safe(f.ai_reasoning) || '';
        rows.push([
          String(section.run.id), section.run.framework_name || '', f.clause_reference || '', f.clause_title || '',
          f.compliance_status || '', f.risk_severity || '', rec.replace(/"/g, '""'), '', f.assigned_owner_name || '',
          f.remediation_status || '', f.updated_at ? new Date(f.updated_at).toLocaleDateString() : '',
        ]);
      }
    }
    const csv = rows.map((r) => r.map((c) => `"${c}"`).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob);
    a.download = `gap-analysis-doc${documentId}.csv`; a.click();
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <Link href="/activity" className="rounded-lg border border-gray-300 bg-white p-2 text-gray-600 hover:text-gray-900 hover:bg-gray-50 transition-colors">
            <ArrowLeft className="h-4 w-4" />
          </Link>
          <div>
            <h1 className="text-2xl font-semibold text-gray-900">Gap Analysis</h1>
            <p className="text-sm text-gray-600">
              Document #{documentId} | {runs.length} completed run(s)
              {focusRunId ? (
                <>
                  {' '}· filtered to <span className="font-mono text-indigo-700">Run #{focusRunId}</span>
                  {allRuns.length > runs.length && (
                    <Link href={`/gap-analysis/${documentId}`} className="ml-2 text-xs text-indigo-700 hover:text-indigo-900 underline">
                      show all {allRuns.length}
                    </Link>
                  )}
                </>
              ) : null}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Link href="/" className="btn-secondary">Back to Workspace</Link>
          <button onClick={handleExportCSV} className="flex items-center gap-2 rounded-lg border border-gray-300 bg-gray-100 px-3 py-1.5 text-sm text-gray-800 hover:text-black transition-colors">
            <Download className="h-4 w-4" />Export CSV
          </button>
        </div>
      </div>

      {/* Pipeline Info */}
      <div className="rounded-xl border border-gray-300 bg-gradient-to-r from-purple-50 to-blue-50 p-6">
        <div className="flex items-center gap-3">
          <div className="rounded-lg bg-purple-100 p-2.5"><Wand2 className="h-6 w-6 text-purple-700" /></div>
          <div>
            <h3 className="text-lg font-semibold text-black">AI Gap Analysis Pipeline</h3>
            <p className="text-sm text-gray-600">Each run below is a separate analysis session with its own framework, compliance score, and findings.</p>
          </div>
        </div>
      </div>

      {/* Banner when we're rendering from the agent server's run trace because
          Main GRC has no persisted findings yet (i.e. run wasn't executed).
          Tells the user where the data came from + what to do next. */}
      {runSections.some((s: any) => s?.run?._synthesized_from_agent_trace) && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
          <p className="font-semibold">Reasoning-only preview</p>
          <p className="mt-1">
            Showing findings from the agent server&apos;s reasoning trace. These haven&apos;t been
            persisted to Main GRC yet — to write them into the gap-analysis table (and trigger
            remediation drafts + review workflows), approve and execute the run from the
            <Link href="/policy-agent/approvals" className="ml-1 underline hover:text-amber-700">PolicyAgent Approvals</Link> page.
          </p>
        </div>
      )}

      {(runsQuery.isLoading || findingsQuery.isLoading) ? (
        <div className="flex h-32 items-center justify-center"><Loader2 className="h-8 w-8 animate-spin text-purple-600" /></div>
      ) : runSections.length === 0 ? (
        <div className="flex h-48 flex-col items-center justify-center gap-3 text-gray-600 card">
          <BarChart3 className="h-12 w-12" />
          <p>No completed gap analysis runs for this document.</p>
          <p className="text-sm">Run an AI analysis from the Workspace first.</p>
        </div>
      ) : (
        /* Each run as its own complete section */
        runSections.map((section) => (
          <RunSection key={section.run.id} run={section.run} findings={section.findings} />
        ))
      )}
    </div>
  );
}

export default function GapAnalysisPage() {
  return (
    <Suspense fallback={<div className="flex h-64 items-center justify-center"><Loader2 className="h-8 w-8 animate-spin text-purple-600" /></div>}>
      <GapAnalysisContent />
    </Suspense>
  );
}
