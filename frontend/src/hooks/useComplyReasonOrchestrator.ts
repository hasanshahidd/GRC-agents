'use client';

import { useCallback, useRef, useState } from 'react';
import { agenticApi, complyAgentApi, frameworkApi } from '@/lib/api';
import type { ProcessingStep, StepState } from '@/components/ProcessingOverlay';

/**
 * Rotating "what's happening behind the scenes" hints used to keep the
 * reasoning step alive while a long OpenAI call is in flight. Backed by no
 * real progress signal — they're a UX engagement device. The pattern is the
 * same one ChatGPT uses while waiting for a response.
 */
const EVIDENCE_HINTS = [
  'Fetching all active framework controls from Main GRC…',
  'Pulling parsed policy statements from every governance document…',
  'Splitting controls + policy statements into batches of 15…',
  'Dispatching ~8 OpenAI batches in parallel (asyncio.gather)…',
  'Asking OpenAI which controls each clause covers…',
  'Asking OpenAI which policy statements the evidence aligns with…',
  'Reading per-clause confidence scores…',
  'Filtering matches above 40% confidence threshold…',
  'Bucketing remaining clauses as "not yet addressed"…',
  'Building action plan: link_control + link_policy_statement steps…',
  'Computing average per-finding confidence across all sources…',
];

const FRAMEWORK_HINTS = [
  'Pulling all parsed controls of the framework…',
  'Loading the evidence catalog for cross-reference…',
  'Looking up which controls already have linked evidence…',
  'Computing covered vs uncovered split…',
  'Asking OpenAI what evidence each uncovered control needs…',
  'Suggesting concrete artifacts an auditor would accept…',
  'Building the per-control coverage table…',
  'Computing weighted coverage percentage…',
];

/**
 * Animated reasoning flow for ComplyAgent. Mirrors PolicyAgent's
 * useRunOrchestrator but for the two ComplyAgent task_keys:
 *
 *   evidence_link_suggest → 4 steps:
 *     1. Verify evidence (load from Main GRC)
 *     2. Resolve framework scope
 *     3. Run AI linking on the agent server (analyze controls in batches)
 *     4. Wait for result trace and render
 *
 *   framework_evidence_gap → 4 steps:
 *     1. Verify framework
 *     2. Pull existing evidence catalog
 *     3. Run AI gap analysis (batches)
 *     4. Wait for result trace
 */

export interface ComplyReasonInput {
  mode: 'evidence' | 'framework';
  evidenceId?: number;
  frameworkId?: number;
  frameworkScope?: number[];
  documentScope?: number[];
}

export interface ComplyReasonResult {
  runId: number;
  trace: any;
}

type StepKey = 'verify' | 'scope' | 'reason' | 'finalize';

function makeInitialSteps(mode: 'evidence' | 'framework'): ProcessingStep[] {
  if (mode === 'evidence') {
    return [
      { key: 'verify',   label: 'Verify evidence',           state: 'pending' },
      { key: 'scope',    label: 'Resolve framework scope',   state: 'pending' },
      { key: 'reason',   label: 'Link evidence to controls', state: 'pending' },
      { key: 'finalize', label: 'Render result panel',       state: 'pending' },
    ];
  }
  return [
    { key: 'verify',   label: 'Verify framework',          state: 'pending' },
    { key: 'scope',    label: 'Load existing evidence',    state: 'pending' },
    { key: 'reason',   label: 'Compute coverage gaps',     state: 'pending' },
    { key: 'finalize', label: 'Render result panel',       state: 'pending' },
  ];
}

function setStep(steps: ProcessingStep[], key: StepKey, state: StepState, detail?: string): ProcessingStep[] {
  return steps.map((s) => (s.key === key ? { ...s, state, detail: detail ?? s.detail } : s));
}

export function useComplyReasonOrchestrator() {
  const [open, setOpen] = useState(false);
  const [steps, setSteps] = useState<ProcessingStep[]>(() => makeInitialSteps('evidence'));
  const [error, setError] = useState<string | null>(null);
  const [title, setTitle] = useState('Running ComplyAgent reasoning');
  const [subtitle, setSubtitle] = useState<string | undefined>();
  const [lastResult, setLastResult] = useState<ComplyReasonResult | null>(null);
  // Rotation timer for the live hints during step 3 (the long OpenAI call).
  const hintTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const stopHintRotation = () => {
    if (hintTimerRef.current) {
      clearInterval(hintTimerRef.current);
      hintTimerRef.current = null;
    }
  };

  const close = useCallback(() => {
    stopHintRotation();
    setOpen(false);
    setError(null);
  }, []);

  const run = useCallback(
    async (input: ComplyReasonInput): Promise<ComplyReasonResult | null> => {
      setTitle(input.mode === 'evidence' ? 'Linking evidence to controls + policies' : 'Computing framework coverage gaps');
      setSubtitle(input.mode === 'evidence'
        ? `Evidence #${input.evidenceId}${input.frameworkScope?.length ? ` · ${input.frameworkScope.length} framework(s) selected` : ' · all active frameworks + all policies'}`
        : `Framework #${input.frameworkId}`);
      setError(null);
      setLastResult(null);
      let current = makeInitialSteps(input.mode);
      setSteps(current);
      setOpen(true);

      const advance = (key: StepKey, state: StepState, detail?: string) => {
        current = setStep(current, key, state, detail);
        setSteps(current);
      };

      try {
        // 1. Verify input
        advance('verify', 'running', input.mode === 'evidence' ? 'Loading evidence…' : 'Loading framework…');
        // (No separate fetch — the agent server fetches inside its dispatcher.)
        advance('verify', 'done', input.mode === 'evidence' ? `Evidence #${input.evidenceId}` : `Framework #${input.frameworkId}`);

        // 2. Resolve scope — show what the backend will actually analyze.
        //    For evidence mode the backend now scans ALL active frameworks
        //    + ALL policy documents in parallel (asyncio.gather), no cap.
        advance('scope', 'running', 'Resolving scope…');
        if (input.mode === 'evidence') {
          if (input.frameworkScope?.length) {
            advance('scope', 'done', `${input.frameworkScope.length} framework(s) selected · plus all policy documents`);
          } else {
            try {
              const r = await frameworkApi.getFrameworks();
              const data = r.data as any;
              const items = Array.isArray(data) ? data : data?.items || data?.frameworks || [];
              const activeCount = (items as any[]).filter((f) => f?.is_active && (f?.upload_status === 'parsed' || f?.upload_status === 'published')).length;
              advance('scope', 'done', `${activeCount} active framework${activeCount === 1 ? '' : 's'} + all policy documents (parallel batches)`);
            } catch {
              advance('scope', 'done', 'All active frameworks + all policies (auto-resolved)');
            }
          }
        } else {
          advance('scope', 'done', 'Evidence catalog loaded');
        }

        // 3. Trigger reasoning — long OpenAI call (batches of 15). Rotate
        //    "what's happening" hints every 3.5s so the overlay feels alive
        //    instead of frozen on a static message for 30+ seconds.
        const hints = input.mode === 'evidence' ? EVIDENCE_HINTS : FRAMEWORK_HINTS;
        let hintIdx = 0;
        advance('reason', 'running', hints[0]);
        stopHintRotation();
        hintTimerRef.current = setInterval(() => {
          hintIdx = (hintIdx + 1) % hints.length;
          // Update only the running step's detail without disturbing other steps.
          current = current.map((s) => s.key === 'reason' && s.state === 'running'
            ? { ...s, detail: hints[hintIdx] }
            : s);
          setSteps(current);
        }, 3500);
        let runId = 0;
        if (input.mode === 'evidence') {
          if (!input.evidenceId) throw new Error('evidence_id is required');
          const r = await complyAgentApi.triggerEvidenceLink({
            evidence_id: input.evidenceId,
            framework_ids: input.frameworkScope?.length ? input.frameworkScope : undefined,
            document_ids: input.documentScope?.length ? input.documentScope : undefined,
          });
          runId = Number(r.data?.run_id || 0);
        } else {
          if (!input.frameworkId) throw new Error('framework_id is required');
          const r = await complyAgentApi.triggerFrameworkGap({ framework_id: input.frameworkId });
          runId = Number(r.data?.run_id || 0);
        }
        if (!runId) throw new Error('Reasoning completed but no run id was returned.');

        // 4. Pull final trace so the result panel can render immediately
        stopHintRotation();
        advance('reason', 'done', `Run #${runId} ready`);
        advance('finalize', 'running', 'Fetching trace…');
        let trace: any = null;
        try {
          const detail = await agenticApi.getRun(runId);
          trace = detail.data?.run?.trace || {};
          const links = Array.isArray(trace?.framework_links) ? trace.framework_links.length : 0;
          const ctrl = Array.isArray(trace?.control_status) ? trace.control_status.length : 0;
          advance('finalize', 'done', input.mode === 'evidence'
            ? `${links} link(s) found`
            : `${ctrl} control(s) analyzed`);
        } catch {
          advance('finalize', 'done', 'Open the result panel below');
        }

        const result: ComplyReasonResult = { runId, trace };
        setLastResult(result);
        return result;
      } catch (exc: any) {
        stopHintRotation();
        const detail = exc?.response?.data?.detail || exc?.response?.data?.message || exc?.message || 'Reasoning failed';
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
