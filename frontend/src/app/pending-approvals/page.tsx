'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { AlertCircle, CheckCircle2, Loader2, Lock, Play, RefreshCw, Sparkles, XCircle } from 'lucide-react';
import { agentExtraApi, agenticApi, entitlementApi, GRC_FRONTEND_URL } from '@/lib/api';
import { useToast } from '@/components/ui/ToastProvider';
import { usePermissions } from '@/hooks/usePermissions';
import { useExecuteOrchestrator } from '@/hooks/useExecuteOrchestrator';
import ProcessingOverlay from '@/components/ProcessingOverlay';
import { EntitlementGate } from '@/components/EntitlementGate';

/**
 * Sanitize the optional ?return_to query param. We only follow same-origin
 * paths (must start with "/" and not "//") so this can't be abused as an
 * open redirect. Anything else is dropped.
 */
function safeReturnTo(value: string | null): string | null {
  if (!value) return null;
  let decoded = value;
  try { decoded = decodeURIComponent(value); } catch { /* keep raw */ }
  if (!decoded.startsWith('/') || decoded.startsWith('//')) return null;
  return decoded;
}

function formatDate(value?: string) {
  if (!value) return '-';
  return new Date(value).toLocaleString();
}

function formatIntentLabel(intent?: string) {
  if (!intent) return 'Unknown reasoning task';
  const map: Record<string, string> = {
    policy_gap_detector: 'Policy Gap Analysis',
    policy_conflict_detector: 'Policy Conflict Check',
    policy_review_prioritizer: 'Policy Review Prioritization',
    policy_quality_analyzer: 'Policy Quality Analysis',
    regulatory_impact_assessor: 'Regulatory Impact Assessment',
    'manual_trigger:gap_detect': 'Policy Gap Analysis',
    'manual_trigger:conflict_detect': 'Policy Conflict Check',
    'manual_trigger:review_prioritize': 'Policy Review Prioritization',
    'manual_trigger:quality_analyze': 'Policy Quality Analysis',
    'manual_trigger:regulatory_impact': 'Regulatory Impact Assessment',
  };
  return map[intent] || intent.replace(/_/g, ' ');
}

function getApprovalChainLabel(riskLevel?: string) {
  const risk = String(riskLevel || '').toLowerCase();
  if (risk === 'high') return 'High Risk Mandatory Approval';
  if (risk === 'medium') return 'Medium Risk Review';
  return 'Low Risk Auto-Execution';
}

function getPendingReason(entry: any) {
  const run = entry?.run || {};
  const plan = (entry?.plans || [])[0] || {};
  const requiredApprovals = Number(plan?.required_approvals || 0);
  if (requiredApprovals > 0) {
    return `Requires ${requiredApprovals} approval step(s) before execution.`;
  }
  if (String(run?.risk_level || '').toLowerCase() === 'high') {
    return 'High-risk run is gated until an approver decision is recorded.';
  }
  return 'Manual review is required before execution can continue.';
}

// Modules filter is what makes this page reusable per-agent. PolicyAgent uses
// modules=['policy']; ComplyAgent uses modules=['evidence','framework']. Each
// agent has its own dedicated approval page that simply renders this component
// with the right filter — runs from the OTHER agent never appear.
export function PendingApprovalsPageInner({
  modules,
  agentName,
  description,
}: {
  modules?: string[];
  agentName?: string;
  description?: string;
}) {
  const { toast } = useToast();
  const { hasPermission, isLoading: permsLoading } = usePermissions();
  // GRC-plan gate state — approving a run requires the second-tier "GRC plan"
  // entitlement (different from system access at the landing page). Read
  // on the client only to avoid SSR hydration mismatch.
  const [mounted, setMounted] = useState(false);
  const [hasGrcPlan, setHasGrcPlanLocal] = useState(false);
  useEffect(() => {
    setMounted(true);
    setHasGrcPlanLocal(entitlementApi.hasGrcPlan());
  }, []);

  const canViewRuns = hasPermission('agentic_orchestrator:runs:view');
  const canApprove = hasPermission('agentic_orchestrator:plan:approve');

  const healthQuery = useQuery({
    queryKey: ['agent-health-pending-approvals'],
    queryFn: async () => {
      const r = await agentExtraApi.health();
      return r.data as any;
    },
    refetchInterval: 15000,
  });

  const pendingCountQuery = useQuery({
    queryKey: ['agentic-pending-approvals-count'],
    queryFn: async () => {
      const response = await agenticApi.getPendingApprovalsCount();
      return response.data as any;
    },
    enabled: canViewRuns,
  });

  const approvalChainsQuery = useQuery({
    queryKey: ['agentic-approval-chains'],
    queryFn: async () => {
      const response = await agenticApi.getApprovalChains();
      return response.data as any;
    },
    enabled: canViewRuns,
  });

  // Show:
  //   - "pending" — runs awaiting an approval decision (Approve/Reject)
  //   - "approved" or "auto" with status=completed and not yet executed —
  //     ready-to-execute queue with an Execute button. Auto-approved runs
  //     don't need a human Approve click but still need someone to fire
  //     execution explicitly.
  const queueRunsQuery = useQuery({
    queryKey: ['agentic-approval-queue-runs'],
    queryFn: async () => {
      const listResp = await agenticApi.listRuns({ limit: 100 });
      const runs = (listResp.data || []) as any[];

      const isPending = (r: any) => String(r?.approval_status || '').toLowerCase() === 'pending';
      const isReadyToExecute = (r: any) => {
        const approval = String(r?.approval_status || '').toLowerCase();
        const status = String(r?.status || '').toLowerCase();
        if (status === 'executed' || status === 'failed' || status === 'rejected') return false;
        return approval === 'approved' || approval === 'auto';
      };

      const candidates = runs.filter((r) => isPending(r) || isReadyToExecute(r));

      const detailed = await Promise.all(
        candidates.map(async (run) => {
          try {
            const detailResp = await agenticApi.getRun(run.id);
            return { ...detailResp.data, summary: run };
          } catch {
            return null;
          }
        })
      );

      return detailed.filter((entry) => {
        const r = entry?.run || {};
        // Exclude runs that have already been executed at least once. The
        // backend doesn't set status='executed' — it sets status='completed'
        // after reasoning AND after execute, so the reliable signal is
        // "does execution_logs have anything". Without this check, an already-
        // executed run keeps reappearing in the "Ready to execute" queue
        // after every page refresh.
        const logs = Array.isArray((entry as any)?.execution_logs)
          ? (entry as any).execution_logs
          : [];
        if (logs.length > 0) return false;
        return isPending(r) || isReadyToExecute(r);
      });
    },
    enabled: canViewRuns,
    refetchInterval: 8000,
  });

  const router = useRouter();
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();
  // The "?return_to" param is intentionally NOT auto-bounced after Approve.
  // The user explicitly asked to stay on /pending-approvals so they can
  // execute (or approve more runs) from here. Kept as a "Back to context"
  // link for users who *do* want to jump back manually.
  const returnTo = safeReturnTo(searchParams.get('return_to'));

  const approveRejectMutation = useMutation({
    mutationFn: ({ runId, approved, comments }: { runId: number; approved: boolean; comments?: string }) =>
      agenticApi.approvePlan(runId, { approved, comments }),
    onSuccess: async (_resp, variables) => {
      toast({
        type: 'success',
        title: variables.approved ? 'Run approved — ready to execute' : 'Run rejected',
        message: variables.approved
          ? `Run #${variables.runId} approved. The row moved to "Approved · Ready to Execute" — click Execute when you're ready.`
          : `Run #${variables.runId} was rejected.`,
      });
      queueRunsQuery.refetch();
      pendingCountQuery.refetch();
      approvalChainsQuery.refetch();
      // Invalidate + prefetch the run-detail cache BEFORE navigating back so
      // the destination page renders fresh `approval_status='approved'` on
      // first paint instead of waiting for refetchOnMount to round-trip.
      if (variables.approved) {
        queryClient.invalidateQueries({ queryKey: ['agentic-runs'] });
        queryClient.invalidateQueries({ queryKey: ['agentic-run-detail', variables.runId] });
        queryClient.invalidateQueries({ queryKey: ['policy-agent-run-detail', variables.runId] });
        queryClient.invalidateQueries({ queryKey: ['comply-agent-run-detail', variables.runId] });
        try {
          // Force a fresh fetch and seed the cache so the next page reads it
          // synchronously without showing stale "pending" state.
          const resp = await agenticApi.getRun(variables.runId);
          queryClient.setQueryData(['agentic-run-detail', variables.runId], resp.data);
          queryClient.setQueryData(['policy-agent-run-detail', variables.runId], resp.data);
          queryClient.setQueryData(['comply-agent-run-detail', variables.runId], resp.data);
        } catch {
          // Best-effort — refetchOnMount on the destination will still recover.
        }
      }
      // Bounce back to the session detail (or wherever the CTA came from) so
      // No auto-redirect: user explicitly chose to stay on this page so they
      // can keep approving / rejecting other runs. The "Back to where you came
      // from" link in the header still lets them jump manually if needed.
    },
    onError: (error: any) => {
      toast({
        type: 'error',
        title: 'Approval action failed',
        message: error?.response?.data?.detail || 'Please try again.',
      });
    },
  });

  // Execution flow with animated progress overlay. After completion the user
  // is routed to the agent UI's own /gap-analysis/[documentId] page, which
  // pulls findings from Main GRC via the agent server proxy and renders the
  // rich coverage view inline (no Main-GRC tab pop-out).
  const executeOrchestrator = useExecuteOrchestrator();

  // For evidence runs, hold a reference to a tab opened at click time. The
  // popup blocker only allows window.open() during a real user gesture, so we
  // open the tab on the click itself (with a placeholder URL), then navigate
  // it to the actual Main GRC evidence URL once execution finishes. The
  // gesture-anchored tab is NOT blocked.
  const pendingMainGrcTabRef = useRef<Window | null>(null);

  const startExecute = (
    runId: number,
    documentId: number | null,
    autoApprove: boolean = false,
    evidenceId: number | null = null,
    frameworkId: number | null = null,
  ) => {
    // Open the placeholder tab synchronously inside the click handler — this
    // is the only way to preserve the user gesture. The placeholder URL shows
    // a loading message; we navigate it to the real GRC URL on success.
    const isFrameworkRun = !!frameworkId && !evidenceId;
    if ((evidenceId || isFrameworkRun) && typeof window !== 'undefined') {
      try {
        const targetLabel = evidenceId ? `evidence #${evidenceId}` : `the evidence list (showing the new placeholders)`;
        const tabKey = evidenceId ? `_grc_evidence_${evidenceId}` : `_grc_framework_${frameworkId}`;
        const w = window.open('about:blank', tabKey, 'noopener=no,noreferrer=no');
        if (w) {
          w.document.write(`
            <html><head><title>Opening Main GRC…</title></head>
            <body style="font-family: system-ui; padding: 40px; color: #334155;">
              <h2>⏳ ${evidenceId ? 'Linking evidence to controls' : 'Updating framework coverage'} in Main GRC…</h2>
              <p>This tab will redirect to ${targetLabel} when execution finishes (~10–30s).</p>
              <p style="color: #64748b; font-size: 12px;">If the page doesn't refresh in 60 seconds, close this tab and use the button on the agent page.</p>
            </body></html>
          `);
          pendingMainGrcTabRef.current = w;
        }
      } catch {
        // Popup blocked despite the gesture — non-fatal, banner button still works.
      }
    }
    executeOrchestrator.run({ runId, documentId: documentId || undefined, autoApprove, comments: 'execute via pending-approvals' });
  };

  // Last successful execution — used to render a persistent success banner
  // with an "Open in Main GRC" button. We do NOT auto-open the new tab:
  // browsers block `window.open` calls that come from setTimeout because
  // the user-gesture chain is broken, and the tab silently fails to appear.
  // A button-press preserves the user gesture so the tab actually opens.
  const [lastExecuted, setLastExecuted] = useState<{
    runId: number;
    module?: string;
    evidenceId?: number | null;
    frameworkId?: number | null;
    documentId?: number | null;
    findingsCount: number;
    at: string;
  } | null>(null);

  // When orchestration completes, refresh the queue and surface a success
  // banner. PolicyAgent runs still get an in-app router.push to the gap page
  // (same-origin nav, no popup blocker concern). Evidence runs require the
  // user to click the banner button to open Main GRC in a new tab.
  useEffect(() => {
    const r = executeOrchestrator.lastResult;
    if (!r) return;
    queueRunsQuery.refetch();
    pendingCountQuery.refetch();
    const isEvidence = r.module === 'evidence' && r.evidenceId;

    setLastExecuted({
      runId: r.runId,
      module: r.module,
      evidenceId: r.evidenceId,
      frameworkId: r.frameworkId,
      documentId: r.documentId,
      findingsCount: r.findingsCount,
      at: new Date().toISOString(),
    });

    toast({
      type: 'success',
      title: 'Execution complete',
      message: isEvidence
        ? `Run #${r.runId} executed. Click "Open in Main GRC" below to view linked controls.`
        : r.documentId
          ? `Loaded ${r.findingsCount} finding(s). Opening gap analysis…`
          : `Run #${r.runId} executed.`,
    });

    if (r.documentId) {
      // Same-origin nav — popup blocker doesn't apply.
      const t = setTimeout(() => {
        executeOrchestrator.close();
        router.push(`/gap-analysis/${r.documentId}?runId=${r.runId}`);
      }, 1500);
      return () => clearTimeout(t);
    }

    // For evidence runs:
    //   - Navigate the placeholder tab opened at click time to the real Main
    //     GRC URL. This works without popup-blocker complaints because the
    //     tab itself was opened during the user gesture.
    //   - If we never got the tab handle (popup blocker fired before we got
    //     to .open(), or the user closed the tab), the success banner with
    //     the "Open in Main GRC" button still works as a manual fallback.
    if (isEvidence) {
      const grcUrl = `${GRC_FRONTEND_URL}/evidence/${r.evidenceId}`;
      const tab = pendingMainGrcTabRef.current;
      if (tab && !tab.closed) {
        try { tab.location.href = grcUrl; } catch { /* navigation blocked, banner still has the link */ }
      }
      pendingMainGrcTabRef.current = null;
      const t = setTimeout(() => executeOrchestrator.close(), 1200);
      return () => clearTimeout(t);
    }

    // For framework-coverage runs: there's no per-control writeback (no
    // executor for framework.execution.request_evidence — confirmed in
    // execution_service.py), so "execute" effectively just marks the run
    // executed. Still navigate the tab to Main GRC's framework page so the
    // user can compare AI suggestions on the agent activity page against
    // the real framework + linked evidence on Main GRC.
    if (r.module === 'framework' && r.frameworkId) {
      const grcUrl = `${GRC_FRONTEND_URL}/evidence?search=AI+Draft`;
      const tab = pendingMainGrcTabRef.current;
      if (tab && !tab.closed) {
        try { tab.location.href = grcUrl; } catch { /* navigation blocked */ }
      }
      pendingMainGrcTabRef.current = null;
      const t = setTimeout(() => executeOrchestrator.close(), 1200);
      return () => clearTimeout(t);
    }
  }, [executeOrchestrator.lastResult]);

  const queueRuns = useMemo(() => {
    const all = queueRunsQuery.data || [];
    // Apply per-agent module filter if the caller scoped this page. Without a
    // filter, the legacy /pending-approvals route shows everything.
    if (!modules || modules.length === 0) return all;
    const allow = new Set(modules.map((m) => m.toLowerCase()));
    return all.filter((entry: any) => {
      const m = String(entry?.run?.module || entry?.summary?.module || '').toLowerCase();
      return allow.has(m);
    });
  }, [queueRunsQuery.data, modules]);
  const pendingRuns = queueRuns.filter((entry: any) => String(entry?.run?.approval_status || '').toLowerCase() === 'pending');
  const approvedRuns = queueRuns.filter((entry: any) => {
    const a = String(entry?.run?.approval_status || '').toLowerCase();
    const s = String(entry?.run?.status || '').toLowerCase();
    // Belt and braces: drop anything with execution_logs entries even if the
    // upstream filter let it slip. Backend sets status='completed' after
    // execute (NOT 'executed'), so checking logs is the only reliable test.
    const logs = Array.isArray(entry?.execution_logs) ? entry.execution_logs : [];
    if (logs.length > 0) return false;
    return (a === 'approved' || a === 'auto') && s !== 'executed' && s !== 'failed';
  });

  if (permsLoading) {
    return (
      <div className="flex h-64 items-center justify-center">
        <Loader2 className="h-8 w-8 animate-spin text-[var(--color-base)]" />
      </div>
    );
  }

  if (!canViewRuns) {
    return (
      <div className="card">
        <div className="flex items-center gap-3 text-[var(--color-danger)]">
          <AlertCircle className="h-5 w-5" />
          <p>You do not have permission to view pending approvals.</p>
        </div>
      </div>
    );
  }

  // GRC-plan paywall — approving a run dispatches paid execution to Main GRC,
  // so this second checkpoint requires the GRC plan tier (the first checkpoint
  // was system-access on the landing page). Pricing page redirects back here
  // via ?redirect= once the user activates a plan. Use the *current* path so
  // a per-agent approvals page (e.g. /policy-agent/approvals) bounces back to
  // itself, not to the legacy /pending-approvals route.
  if (mounted && !hasGrcPlan) {
    const currentPath = (typeof window !== 'undefined' ? window.location.pathname : '') || '/policy-agent/approvals';
    const here = `${currentPath}${returnTo ? `?return_to=${encodeURIComponent(returnTo)}` : ''}`;
    return (
      <div className="mx-auto max-w-2xl px-6 py-16">
        <div className="rounded-2xl border border-indigo-200 bg-gradient-to-br from-indigo-50 to-white p-8 text-center shadow-sm">
          <Lock className="mx-auto mb-4 h-10 w-10 text-indigo-600" />
          <h1 className="mb-2 text-2xl font-bold text-slate-900">Approving runs requires an active plan</h1>
          <p className="mb-6 text-slate-600">
            Reasoning is free. Approving a run dispatches its plan into Main GRC for execution
            (write findings, generate remediation drafts, start review workflow), which is part
            of the paid tier. Activate a plan to approve and execute.
          </p>
          <button
            onClick={() => router.push(`/pricing?redirect=${encodeURIComponent(here)}`)}
            className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-indigo-700"
          >
            <Sparkles className="h-4 w-4" />
            See plans and activate
          </button>
          <div className="mt-6">
            <Link href={returnTo || '/'} className="text-sm text-slate-500 hover:text-slate-900">
              ← Back
            </Link>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="page-header flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="page-title">{agentName ? `${agentName} · Pending Approvals` : 'Pending Agent Approvals'}</h1>
          <p className="page-description">{description || 'Review and decide on agent runs awaiting approval'}</p>
        </div>
        <div className="flex items-center gap-2">
          {returnTo && (
            <Link
              href={returnTo}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
              title="Jump back to the page you came from"
            >
              ← Back to session
            </Link>
          )}
          <Link href="/activity" className="btn-secondary">Agent Activity</Link>
          <button
            onClick={() => {
              queueRunsQuery.refetch();
              pendingCountQuery.refetch();
            }}
            className="btn-ghost"
            disabled={queueRunsQuery.isFetching}
          >
            {queueRunsQuery.isFetching ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
            Refresh
          </button>
        </div>
      </div>

      {healthQuery.data?.grc_connection !== 'connected' && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-amber-900">
          <p className="text-sm font-semibold">Main GRC is currently disconnected</p>
          <p className="mt-1 text-sm">
            Approval queues are shown in readiness mode with fallback data. Final approval and execution actions will sync once Main GRC is reachable.
          </p>
        </div>
      )}

      {/* Persistent success banner — shows after a successful execute. The
          "Open in Main GRC" button is a real anchor click, so window.open
          fires from a user gesture and the new tab is NOT popup-blocked
          (which is what was happening with the old auto-open setTimeout). */}
      {lastExecuted && (
        (lastExecuted.module === 'evidence' && lastExecuted.evidenceId) ||
        (lastExecuted.module === 'framework' && lastExecuted.frameworkId)
      ) && (
        <div className="rounded-xl border border-emerald-300 bg-emerald-50 p-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="flex items-center gap-2 text-sm font-semibold text-emerald-900">
                <CheckCircle2 className="h-4 w-4" />
                Run #{lastExecuted.runId} executed
                {lastExecuted.module === 'evidence' ? ' — links written to Main GRC' : ' — framework coverage analyzed'}
              </p>
              <p className="mt-1 text-sm text-emerald-800">
                {lastExecuted.module === 'evidence' ? (
                  <>
                    Open Main GRC&apos;s evidence detail to verify entries under
                    <span className="mx-1 font-mono">Linked Controls</span>
                    and
                    <span className="mx-1 font-mono">Cross-Module Links</span>.
                  </>
                ) : (
                  <>
                    The execute step created placeholder evidence records (named
                    <span className="mx-1 font-mono">&quot;AI Draft: ...&quot;</span>) and linked each to its
                    framework control. Open the Main GRC evidence list to see them, then
                    upload the real artifact to replace each placeholder file — the link
                    to the control survives the swap.
                  </>
                )}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <a
                href={
                  lastExecuted.module === 'evidence'
                    ? `${GRC_FRONTEND_URL}/evidence/${lastExecuted.evidenceId}`
                    : `${GRC_FRONTEND_URL}/evidence?search=AI+Draft`
                }
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700"
              >
                Open in Main GRC ↗
              </a>
              <button
                onClick={() => setLastExecuted(null)}
                className="rounded-md border border-emerald-300 bg-white px-3 py-2 text-xs text-emerald-700 hover:bg-emerald-100"
                title="Dismiss this banner"
              >
                Dismiss
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Compact one-line summary. Replaces three stat cards (Pending Count,
          Who Approves, Approval Chains) which the user flagged as noise on
          the per-agent approvals page. The same info is still available via
          the row counts on the two tables below — and the chain breakdown
          rendered as small chips beside the count. */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm text-slate-700">
        <span>
          <strong className="text-slate-900">{pendingCountQuery.data?.count ?? pendingRuns.length}</strong> pending
          {' · '}
          <strong className="text-slate-900">{approvedRuns.length}</strong> ready to execute
        </span>
        {(approvalChainsQuery.data?.chains || []).filter((c: any) => Number(c.pending_count) > 0).length > 0 && (
          <span className="flex flex-wrap items-center gap-1 text-xs text-slate-500">
            <span>·</span>
            {(approvalChainsQuery.data?.chains || [])
              .filter((c: any) => Number(c.pending_count) > 0)
              .map((chain: any) => (
                <span key={chain.chain_key} className="rounded-full border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px]">
                  {chain.label} · {chain.pending_count}
                </span>
              ))}
          </span>
        )}
      </div>

      {/* Approved & ready-to-execute queue */}
      {approvedRuns.length > 0 && (
        <div className="card overflow-x-auto">
          <div className="flex items-center justify-between border-b border-[var(--color-border)] pb-2">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4 text-emerald-600" />
              <h2 className="text-sm font-semibold text-[var(--color-text)]">Approved · Ready to Execute</h2>
              <span className="text-xs text-[var(--color-muted)]">{approvedRuns.length}</span>
            </div>
            <p className="text-xs text-[var(--color-muted)]">Click Execute to dispatch the run to Main GRC.</p>
          </div>
          <table className="mt-2 w-full min-w-[860px]">
            <thead className="bg-emerald-50/60">
              <tr>
                <th className="px-3 py-2 text-left text-xs font-semibold uppercase tracking-wider">Session</th>
                <th className="px-3 py-2 text-left text-xs font-semibold uppercase tracking-wider">Module</th>
                <th className="px-3 py-2 text-left text-xs font-semibold uppercase tracking-wider">Intent</th>
                <th className="px-3 py-2 text-left text-xs font-semibold uppercase tracking-wider">Risk</th>
                <th className="px-3 py-2 text-left text-xs font-semibold uppercase tracking-wider">Approved By</th>
                <th className="px-3 py-2 text-left text-xs font-semibold uppercase tracking-wider">Approved At</th>
                <th className="px-3 py-2 text-right text-xs font-semibold uppercase tracking-wider">Actions</th>
              </tr>
            </thead>
            <tbody>
              {approvedRuns.map((entry: any) => {
                const run = entry.run || {};
                const summary = entry.summary || {};
                const docId = Number(run?.payload?.document_id || run?.trace?.document_id || 0) || null;
                const isExecuting = executeOrchestrator.open && executeOrchestrator.subtitle?.includes(`Run #${run.id}`);
                return (
                  <tr key={`approved-${run.id}`} className="border-t border-[var(--color-border)]">
                    <td className="px-3 py-3 text-sm font-medium">
                      <div>#{summary.session_number ?? '-'}</div>
                      <div className="text-xs text-[var(--color-muted)]">Run ID: {run.id}</div>
                    </td>
                    <td className="px-3 py-3 text-sm capitalize">{run.module || '-'}</td>
                    <td className="px-3 py-3 text-sm">{formatIntentLabel(run.intent)}</td>
                    <td className="px-3 py-3 text-sm capitalize">{run.risk_level || '-'}</td>
                    <td className="px-3 py-3 text-sm">{run.approved_by || run.approver_name || '—'}</td>
                    <td className="px-3 py-3 text-sm">{formatDate(run.approved_at)}</td>
                    <td className="px-3 py-3 text-sm">
                      <div className="flex items-center justify-end gap-2">
                        <button
                          onClick={() => {
                            if (mounted && !hasGrcPlan) {
                              router.push(`/pricing?redirect=${encodeURIComponent(typeof window !== 'undefined' ? window.location.pathname : '/policy-agent/approvals')}&tier=grc`);
                              return;
                            }
                            const evidenceIdForRun = Number(run?.payload?.evidence_id || run?.trace?.evidence_id || 0) || null;
                            const frameworkIdForRun = Number(run?.payload?.framework_id || run?.trace?.framework_id || 0) || null;
                            startExecute(run.id, docId, false, evidenceIdForRun, frameworkIdForRun);
                          }}
                          disabled={executeOrchestrator.open}
                          className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                          title={mounted && !hasGrcPlan ? 'Buy a Main GRC plan to execute' : undefined}
                        >
                          {isExecuting ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : mounted && !hasGrcPlan ? (
                            <Lock className="h-3.5 w-3.5" />
                          ) : (
                            <Play className="h-3.5 w-3.5" />
                          )}
                          Execute
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <div className="card overflow-x-auto">
        <div className="flex items-center gap-2 border-b border-[var(--color-border)] pb-2">
          <AlertCircle className="h-4 w-4 text-amber-600" />
          <h2 className="text-sm font-semibold text-[var(--color-text)]">Pending decision</h2>
          <span className="text-xs text-[var(--color-muted)]">{pendingRuns.length}</span>
        </div>
        {queueRunsQuery.isLoading ? (
          <div className="flex h-44 items-center justify-center">
            <Loader2 className="h-7 w-7 animate-spin text-[var(--color-base)]" />
          </div>
        ) : queueRunsQuery.isError ? (
          <div className="flex items-center gap-3 text-[var(--color-danger)]">
            <AlertCircle className="h-5 w-5" />
            <p>Failed to load pending approvals.</p>
          </div>
        ) : pendingRuns.length === 0 ? (
          <div className="empty-state py-10">
            <CheckCircle2 className="h-8 w-8 text-[var(--color-success)]" />
            <p className="empty-state-title">No pending approvals</p>
            <p className="empty-state-description">All agent runs are currently approved or completed.</p>
          </div>
        ) : (
          <table className="mt-2 w-full min-w-[980px]">
            <thead className="bg-[var(--color-hover)]">
              <tr>
                <th className="px-3 py-3 text-left text-xs font-semibold uppercase tracking-wider">Session</th>
                <th className="px-3 py-3 text-left text-xs font-semibold uppercase tracking-wider">Module</th>
                <th className="px-3 py-3 text-left text-xs font-semibold uppercase tracking-wider">Intent</th>
                <th className="px-3 py-3 text-left text-xs font-semibold uppercase tracking-wider">Risk</th>
                <th className="px-3 py-3 text-left text-xs font-semibold uppercase tracking-wider">Approval Route</th>
                <th className="px-3 py-3 text-left text-xs font-semibold uppercase tracking-wider">Who Can Approve</th>
                <th className="px-3 py-3 text-left text-xs font-semibold uppercase tracking-wider">Why Pending</th>
                <th className="px-3 py-3 text-left text-xs font-semibold uppercase tracking-wider">Created At</th>
                <th className="px-3 py-3 text-left text-xs font-semibold uppercase tracking-wider">Actions</th>
              </tr>
            </thead>
            <tbody>
              {pendingRuns.map((entry: any) => {
                const run = entry.run || {};
                const summary = entry.summary || {};
                // Comments textbox removed — most users never used it. The
                // approve/reject mutation still accepts comments; we just
                // pass empty string from here.
                const comments = '';
                return (
                  <tr key={run.id} className="border-t border-[var(--color-border)]">
                    <td className="px-3 py-3 text-sm font-medium">
                      <div>#{summary.session_number ?? '-'}</div>
                      <div className="text-xs text-[var(--color-muted)]">Run ID: {run.id}</div>
                    </td>
                    <td className="px-3 py-3 text-sm capitalize">{run.module || '-'}</td>
                    <td className="px-3 py-3 text-sm">{formatIntentLabel(run.intent)}</td>
                    <td className="px-3 py-3 text-sm capitalize">{run.risk_level || '-'}</td>
                    <td className="px-3 py-3 text-sm">{getApprovalChainLabel(run.risk_level)}</td>
                    <td className="px-3 py-3 text-sm">
                      <div>Approver group</div>
                      <div className="text-xs text-[var(--color-muted)]">Users with plan approval permission</div>
                    </td>
                    <td className="px-3 py-3 text-sm">
                      <div>{getPendingReason(entry)}</div>
                      <div className="mt-1 text-xs text-[var(--color-muted)]">Requested by: {run.requested_by || run.requested_by_id || 'Unknown'}</div>
                    </td>
                    <td className="px-3 py-3 text-sm">{formatDate(run.created_at)}</td>
                    <td className="px-3 py-3 text-sm">
                      {canApprove ? (
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            onClick={() => {
                              if (mounted && !hasGrcPlan) {
                                router.push(`/pricing?redirect=${encodeURIComponent(typeof window !== 'undefined' ? window.location.pathname : '/policy-agent/approvals')}&tier=grc`);
                                return;
                              }
                              approveRejectMutation.mutate({ runId: run.id, approved: true, comments });
                            }}
                            disabled={approveRejectMutation.isPending}
                            className="inline-flex items-center gap-1 rounded-lg border border-[var(--color-success)] px-2.5 py-1.5 text-[var(--color-success)] hover:bg-[var(--color-success-soft)] disabled:opacity-50"
                            title={mounted && !hasGrcPlan ? 'Buy a Main GRC plan to approve and execute' : undefined}
                          >
                            {mounted && !hasGrcPlan ? <Lock className="h-3.5 w-3.5" /> : <CheckCircle2 className="h-4 w-4" />}
                            Approve
                          </button>
                          <button
                            onClick={() => {
                              if (mounted && !hasGrcPlan) {
                                router.push(`/pricing?redirect=${encodeURIComponent(typeof window !== 'undefined' ? window.location.pathname : '/policy-agent/approvals')}&tier=grc`);
                                return;
                              }
                              const docId = Number(run?.payload?.document_id || run?.trace?.document_id || 0) || null;
                              const evidenceIdForRun = Number(run?.payload?.evidence_id || run?.trace?.evidence_id || 0) || null;
                              const frameworkIdForRun = Number(run?.payload?.framework_id || run?.trace?.framework_id || 0) || null;
                              startExecute(run.id, docId, true, evidenceIdForRun, frameworkIdForRun);
                            }}
                            disabled={executeOrchestrator.open}
                            className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                            title={mounted && !hasGrcPlan ? 'Buy a Main GRC plan to approve and execute' : 'Approve and execute in one click'}
                          >
                            {mounted && !hasGrcPlan ? <Lock className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
                            Approve &amp; Execute
                          </button>
                          <button
                            onClick={() => approveRejectMutation.mutate({ runId: run.id, approved: false, comments })}
                            disabled={approveRejectMutation.isPending}
                            className="inline-flex items-center gap-1 rounded-lg border border-[var(--color-danger)] px-2.5 py-1.5 text-[var(--color-danger)] hover:bg-[var(--color-danger-soft)] disabled:opacity-50"
                          >
                            <XCircle className="h-4 w-4" />
                            Reject
                          </button>
                        </div>
                      ) : (
                        <span className="text-[var(--color-muted)]">No approval permission</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* Animated Execute progress overlay */}
      <ProcessingOverlay
        open={executeOrchestrator.open}
        title={executeOrchestrator.title}
        subtitle={executeOrchestrator.subtitle}
        steps={executeOrchestrator.steps}
        error={executeOrchestrator.error}
        onClose={executeOrchestrator.close}
      />
    </div>
  );
}

// Legacy /pending-approvals route: this used to render a mixed list of
// PolicyAgent + ComplyAgent runs, which the user explicitly rejected. Each
// agent now has its own approval page at /<agent>/approvals. Redirect any
// stale bookmarks / deep links to the workspace hub.
export default function PendingApprovalsPage() {
  if (typeof window !== 'undefined') {
    window.location.replace('/');
  }
  return (
    <div className="flex h-64 items-center justify-center text-sm text-gray-500">
      Redirecting to workspace…
    </div>
  );
}
