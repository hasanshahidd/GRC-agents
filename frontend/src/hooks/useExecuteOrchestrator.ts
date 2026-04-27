'use client';

import { useCallback, useState } from 'react';
import { agenticApi, governanceApi } from '@/lib/api';
import type { ProcessingStep, StepState } from '@/components/ProcessingOverlay';

/**
 * Animated execution flow that the user sees in ProcessingOverlay.
 *
 *   1. Verify approval (auto-approve here if requested + not yet approved)
 *   2. Dispatch execution to Main GRC (POST /agentic-orchestrator/plans/{id}/execute)
 *   3. Wait for execution_logs to appear
 *   4. Pull rich gap analysis findings from Main GRC for this document
 *   5. Done — caller can navigate to /gap-analysis/[documentId] inside the agent UI
 *
 * Each phase updates a step in the overlay. If any phase fails, the overlay
 * stops with an error.
 */
export interface ExecuteOrchestratorInput {
  runId: number;
  documentId?: number;
  /** When true and the run is still pending, auto-approve before executing. */
  autoApprove?: boolean;
  comments?: string;
}

export interface ExecuteOrchestratorResult {
  runId: number;
  documentId: number | null;
  findingsCount: number;
  /** Run's module — 'policy' | 'evidence' | 'framework'. Carried so the
   * caller can decide where to redirect after a successful execution
   * (PolicyAgent → /gap-analysis, ComplyAgent evidence → Main GRC evidence
   * detail page where the linked controls show up, etc). */
  module?: string;
  /** For ComplyAgent evidence runs, the evidence id whose linking just got
   * persisted into Main GRC. Populated from the run payload. */
  evidenceId?: number | null;
  /** For ComplyAgent framework-coverage runs, the framework id. */
  frameworkId?: number | null;
}

type StepKey = 'approval' | 'execute' | 'await_logs' | 'fetch_findings';

// Labels are policy-shaped by default (step 4 says "Pull gap analysis findings")
// because PolicyAgent was the first caller. relabelStepsForModule rewrites the
// labels at runtime once we know the run's module so ComplyAgent runs don't
// show "gap analysis" jargon.
function makeInitialSteps(): ProcessingStep[] {
  return [
    { key: 'approval',       label: 'Verify approval',                 state: 'pending' },
    { key: 'execute',        label: 'Dispatch execution to Main GRC',  state: 'pending' },
    { key: 'await_logs',     label: 'Run execution steps',             state: 'pending' },
    { key: 'fetch_findings', label: 'Pull gap analysis findings',      state: 'pending' },
  ];
}

function relabelStepsForModule(steps: ProcessingStep[], module: string | undefined): ProcessingStep[] {
  if (!module) return steps;
  if (module === 'evidence') {
    return steps.map((s) => {
      if (s.key === 'execute') return { ...s, label: 'Write control + policy links to Main GRC' };
      if (s.key === 'await_logs') return { ...s, label: 'Wait for each link to be persisted' };
      if (s.key === 'fetch_findings') return { ...s, label: 'Open Main GRC evidence page' };
      return s;
    });
  }
  if (module === 'framework') {
    return steps.map((s) => {
      if (s.key === 'execute') return { ...s, label: 'Send coverage actions to Main GRC' };
      if (s.key === 'await_logs') return { ...s, label: 'Wait for coverage updates to apply' };
      if (s.key === 'fetch_findings') return { ...s, label: 'Refresh framework coverage view' };
      return s;
    });
  }
  return steps;
}

function setStep(steps: ProcessingStep[], key: StepKey, state: StepState, detail?: string): ProcessingStep[] {
  return steps.map((s) => (s.key === key ? { ...s, state, detail: detail ?? s.detail } : s));
}

export function useExecuteOrchestrator() {
  const [open, setOpen] = useState(false);
  const [steps, setSteps] = useState<ProcessingStep[]>(makeInitialSteps());
  const [error, setError] = useState<string | null>(null);
  const [title, setTitle] = useState('Executing plan');
  const [subtitle, setSubtitle] = useState<string | undefined>();
  const [lastResult, setLastResult] = useState<ExecuteOrchestratorResult | null>(null);

  const close = useCallback(() => {
    setOpen(false);
    setError(null);
    setSteps(makeInitialSteps());
    setLastResult(null);
  }, []);

  const run = useCallback(
    async (input: ExecuteOrchestratorInput): Promise<ExecuteOrchestratorResult | null> => {
      setTitle('Executing plan');
      setSubtitle(`Run #${input.runId}${input.documentId ? ` · Policy #${input.documentId}` : ''}`);
      setError(null);
      setLastResult(null);
      let current = makeInitialSteps();
      setSteps(current);
      setOpen(true);

      const advance = (key: StepKey, state: StepState, detail?: string) => {
        current = setStep(current, key, state, detail);
        setSteps(current);
      };

      try {
        // -------- 1. Approval --------
        advance('approval', 'running', 'Checking run state…');
        const initialResp = await agenticApi.getRun(input.runId);
        const initial = initialResp.data as any;
        const initialRun = initial?.run || {};
        const approvalStatus = String(initialRun.approval_status || '').toLowerCase();
        const docId = Number(input.documentId || initialRun.payload?.document_id || initialRun.trace?.document_id || 0) || null;

        // Relabel the steps now that we know the module — turns generic
        // "Pull gap analysis findings" into module-aware text. Also retitle
        // the overlay header so ComplyAgent runs read as ComplyAgent runs.
        const moduleEarly = String(initialRun?.module || '').toLowerCase() || undefined;
        if (moduleEarly === 'evidence') {
          setTitle('Linking evidence in Main GRC');
        } else if (moduleEarly === 'framework') {
          setTitle('Updating framework coverage in Main GRC');
        }
        const planActionCount = Array.isArray(initial?.plans?.[0]?.actions)
          ? initial.plans[0].actions.length
          : Array.isArray(initialRun?.trace?.actions)
            ? initialRun.trace.actions.length
            : 0;
        if (planActionCount > 0 && moduleEarly === 'evidence') {
          setSubtitle(`Run #${input.runId} · ${planActionCount} link(s) to write`);
        }
        current = relabelStepsForModule(current, moduleEarly);
        setSteps(current);

        if (approvalStatus === 'rejected') {
          throw new Error('This run was rejected and cannot be executed.');
        }
        if (approvalStatus === 'pending') {
          if (input.autoApprove) {
            advance('approval', 'running', 'Auto-approving the run…');
            await agenticApi.approvePlan(input.runId, { approved: true, comments: input.comments || 'auto-approved on execute' });
            advance('approval', 'done', 'Auto-approved');
          } else {
            throw new Error('Approve this run from Pending Approvals before executing.');
          }
        } else {
          advance('approval', 'done', approvalStatus === 'auto' ? 'Auto-approved (low risk)' : 'Already approved');
        }

        // -------- 2. Dispatch execution --------
        // Honest detail: this single POST stays open until ALL action steps
        // finish on the backend (each one is a Main GRC link write at ~1-3s).
        // Tell the user the count + rough estimate so the "stuck" feeling
        // goes away even though the per-step indicator can't update mid-call.
        const dispatchEstimate = planActionCount > 0
          ? `Writing ${planActionCount} link(s) — ~${Math.max(5, planActionCount * 2)}s`
          : 'Dispatching to Main GRC…';
        advance('execute', 'running', dispatchEstimate);
        try {
          await agenticApi.executePlan(input.runId, { comments: input.comments || 'execute via orchestrator' });
          advance('execute', 'done', planActionCount > 0 ? `Dispatched (${planActionCount} action(s))` : 'Dispatched');
        } catch (exc: any) {
          // Some valid runs return non-2xx because the upstream took >timeout.
          // We poll for logs to confirm; if logs appear, treat as success.
          const recovery = await agenticApi.getRun(input.runId).catch(() => null);
          const logs = Array.isArray(recovery?.data?.execution_logs) ? recovery!.data.execution_logs : [];
          if (logs.length === 0) throw exc;
          advance('execute', 'done', 'Dispatched (timeout recovered)');
        }

        // -------- 3. Wait for execution logs --------
        advance('await_logs', 'running', 'Waiting for action steps to complete…');
        let logs: any[] = [];
        const start = Date.now();
        const maxMs = 90_000;
        while (Date.now() - start < maxMs) {
          await new Promise((r) => setTimeout(r, 1500));
          try {
            const r = await agenticApi.getRun(input.runId);
            logs = Array.isArray(r.data?.execution_logs) ? r.data.execution_logs : [];
            const allDone = logs.length > 0 && logs.every((l: any) =>
              ['completed', 'skipped', 'failed'].includes(String(l.status).toLowerCase()),
            );
            advance('await_logs', 'running', `${logs.length} step(s) complete…`);
            if (allDone) break;
          } catch {
            // ignore transient errors; keep polling
          }
        }
        const failedSteps = logs.filter((l: any) => String(l.status).toLowerCase() === 'failed');
        if (failedSteps.length > 0) {
          advance('await_logs', 'failed', `${failedSteps.length}/${logs.length} action(s) failed`);
        } else {
          advance('await_logs', 'done', `${logs.length} action(s) complete`);
        }

        // -------- 4. Verify (PolicyAgent: pull findings; ComplyAgent: count
        // successful link writes from execution_logs) --------
        let findingsCount = 0;
        if (docId) {
          advance('fetch_findings', 'running', 'Loading gap findings from Main GRC…');
          try {
            const fr = await governanceApi.getGapFindings(docId);
            const fdata = fr.data as any;
            const findings = Array.isArray(fdata) ? fdata : fdata?.items || fdata?.findings || [];
            findingsCount = findings.length;
            advance('fetch_findings', 'done', `${findingsCount} finding(s) persisted`);
          } catch (exc: any) {
            // Findings may take a moment to materialize — non-fatal.
            advance('fetch_findings', 'skipped', 'Findings not yet available — open the gap-analysis page to refresh');
          }
        } else if (moduleEarly === 'evidence') {
          // For ComplyAgent evidence runs, the verification is the count of
          // successful link writes — pulled from the same execution_logs we
          // already polled above. Counts each link the executor confirmed
          // landed in Main GRC (as opposed to "already_linked" which we
          // also count as success).
          advance('fetch_findings', 'running', 'Counting successful link writes…');
          const linkOk = logs.filter((l: any) => String(l.status).toLowerCase() === 'completed').length;
          advance(
            'fetch_findings',
            'done',
            `${linkOk} link(s) written. Opening Main GRC evidence page…`,
          );
        } else if (moduleEarly === 'framework') {
          advance('fetch_findings', 'done', 'Coverage updates applied');
        } else {
          advance('fetch_findings', 'skipped', 'No document_id on run — skipping');
        }

        // moduleEarly was already pulled at step 1; we just need the
        // evidence/framework ids to feed into the result so the caller can
        // redirect to the right post-execute page (Main GRC evidence detail
        // page for ComplyAgent evidence runs, /gap-analysis for PolicyAgent).
        const moduleStr = moduleEarly;
        const evidenceIdNum = Number(
          initialRun?.payload?.evidence_id || initialRun?.trace?.evidence_id || 0,
        ) || null;
        const frameworkIdNum = Number(
          initialRun?.payload?.framework_id || initialRun?.trace?.framework_id || 0,
        ) || null;

        // Don't claim success when steps failed. We mark the run as failed in
        // the orchestrator state AND skip lastResult so the caller's
        // post-execute redirect doesn't fire — the user shouldn't be sent to
        // the Main GRC evidence page when nothing was actually written.
        if (failedSteps.length > 0) {
          setError(
            `${failedSteps.length} of ${logs.length} action(s) failed. ` +
            (failedSteps[0]?.message ? `First error: ${String(failedSteps[0].message).slice(0, 240)}` : '')
          );
          return null;
        }

        const result: ExecuteOrchestratorResult = {
          runId: input.runId,
          documentId: docId,
          findingsCount,
          module: moduleStr,
          evidenceId: evidenceIdNum,
          frameworkId: frameworkIdNum,
        };
        setLastResult(result);
        return result;
      } catch (exc: any) {
        const detail =
          exc?.response?.data?.detail ||
          exc?.response?.data?.message ||
          exc?.message ||
          'Execution failed';
        setError(detail);
        current = current.map((s) => (s.state === 'running' ? { ...s, state: 'failed' as StepState } : s));
        setSteps(current);
        return null;
      }
    },
    [],
  );

  return { open, steps, error, title, subtitle, lastResult, run, close };
}
