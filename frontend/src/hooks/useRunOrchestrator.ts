'use client';

import { useCallback, useState } from 'react';
import { agenticApi, governanceApi } from '@/lib/api';
import type { ProcessingStep, StepState } from '@/components/ProcessingOverlay';

/**
 * Full reasoning flow that the user sees animated in the ProcessingOverlay.
 *
 *   1. Verify document content exists (read from Main GRC)
 *   2. Ensure policy has parsed statements — trigger parse-policy if missing
 *   3. Resolve target frameworks (from UI or active list)
 *   4. Launch reasoning on the agent server (POST /agentic-orchestrator/plans/generate)
 *   5. Persist run id so the UI can jump to it
 *
 * Each phase updates a step in the overlay so the user always knows what's
 * happening. If any phase fails, the overlay stops with an error.
 */
export interface RunOrchestratorInput {
  documentId: number;
  frameworkIds?: number[];
  intent?: 'gap_detect' | 'document_full_analysis' | 'quality_analyze' | 'review_prioritize' | 'conflict_detect' | 'regulatory_impact';
}

export interface RunOrchestratorResult {
  runId: number;
  runUuid?: string;
  skippedParse: boolean;
}

type StepKey = 'verify_doc' | 'parse_check' | 'parse_run' | 'resolve_frameworks' | 'reason';

function makeInitialSteps(): ProcessingStep[] {
  return [
    { key: 'verify_doc',         label: 'Verify policy document',        state: 'pending' },
    { key: 'parse_check',        label: 'Check parsed policy statements', state: 'pending' },
    { key: 'parse_run',          label: 'Parse policy into statements',   state: 'pending' },
    { key: 'resolve_frameworks', label: 'Resolve framework scope',        state: 'pending' },
    { key: 'reason',             label: 'Run AI reasoning',               state: 'pending' },
  ];
}

function setStep(
  steps: ProcessingStep[],
  key: StepKey,
  state: StepState,
  detail?: string,
): ProcessingStep[] {
  return steps.map((s) =>
    s.key === key ? { ...s, state, detail: detail ?? s.detail } : s,
  );
}

export function useRunOrchestrator() {
  const [open, setOpen] = useState(false);
  const [steps, setSteps] = useState<ProcessingStep[]>(makeInitialSteps());
  const [error, setError] = useState<string | null>(null);
  const [title, setTitle] = useState('Running AI reasoning');
  const [subtitle, setSubtitle] = useState<string | undefined>();
  const [lastResult, setLastResult] = useState<RunOrchestratorResult | null>(null);

  const close = useCallback(() => {
    setOpen(false);
    setError(null);
    setSteps(makeInitialSteps());
    setLastResult(null);
  }, []);

  const run = useCallback(
    async (input: RunOrchestratorInput): Promise<RunOrchestratorResult | null> => {
      setTitle('Running AI reasoning');
      setSubtitle(`Policy #${input.documentId}${input.frameworkIds?.length ? ` · ${input.frameworkIds.length} framework(s)` : ''}`);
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
        // -------- 1. Verify document exists and has content --------
        advance('verify_doc', 'running', 'Loading policy from Main GRC…');
        const docResp = await governanceApi.getDocument(input.documentId);
        const doc = docResp.data as any;
        if (!doc || !doc.id) {
          throw new Error(`Document #${input.documentId} not found in Main GRC.`);
        }
        if (!doc.content) {
          throw new Error(`Policy "${doc.title || `#${input.documentId}`}" has no content — upload a file or add content first.`);
        }
        advance('verify_doc', 'done', `${doc.title || `Policy #${input.documentId}`}`);

        // -------- 2. Check for parsed statements --------
        advance('parse_check', 'running', 'Looking for parsed policy statements…');
        let statementCount = 0;
        let skippedParse = false;
        try {
          const stmtResp = await governanceApi.getDocumentPolicyStatements(input.documentId);
          const stmts = Array.isArray(stmtResp.data)
            ? stmtResp.data
            : (stmtResp.data as any)?.items || (stmtResp.data as any)?.statements || [];
          statementCount = stmts.length;
        } catch {
          statementCount = 0;
        }

        if (statementCount > 0) {
          advance('parse_check', 'done', `${statementCount} statement(s) already parsed`);
          advance('parse_run', 'skipped', 'Already parsed');
          skippedParse = true;
        } else {
          advance('parse_check', 'done', 'No statements found');
          // -------- 3. Trigger parse --------
          advance('parse_run', 'running', 'Parsing policy into statements on Main GRC…');
          try {
            await governanceApi.parsePolicy(input.documentId);
            advance('parse_run', 'done', 'Policy parsed');
          } catch (exc: any) {
            const detail =
              exc?.response?.data?.detail ||
              exc?.response?.data?.message ||
              exc?.message ||
              'Parse failed';
            // Non-fatal — reasoning can still proceed without parsed statements.
            advance('parse_run', 'skipped', `Parse skipped (${detail}). Continuing with raw content.`);
          }
        }

        // -------- 4. Resolve frameworks --------
        advance('resolve_frameworks', 'running', 'Resolving framework scope…');
        const frameworkIds = input.frameworkIds && input.frameworkIds.length > 0 ? input.frameworkIds : undefined;
        if (frameworkIds) {
          advance('resolve_frameworks', 'done', `${frameworkIds.length} framework(s) selected`);
        } else {
          advance('resolve_frameworks', 'done', 'Auto-selecting all active frameworks');
        }

        // -------- 5. Run reasoning --------
        advance('reason', 'running', 'Calling OpenAI for clause-by-clause analysis (this may take a bit)…');
        const resp = await agenticApi.generatePlan({
          module: 'policy',
          intent: input.intent || 'gap_detect',
          trigger_type: 'manual',
          context: {
            document_id: input.documentId,
            ...(frameworkIds ? { framework_ids: frameworkIds } : {}),
          },
        });
        const data = resp.data as any;
        const runId = Number(data?.run_id || data?.run?.id || 0);
        const runUuid = data?.run_uuid as string | undefined;
        if (!runId) {
          throw new Error('Reasoning completed but no run id was returned.');
        }
        advance('reason', 'done', `Run #${runId} ready`);

        const result: RunOrchestratorResult = { runId, runUuid, skippedParse };
        setLastResult(result);
        return result;
      } catch (exc: any) {
        const detail =
          exc?.response?.data?.detail ||
          exc?.response?.data?.message ||
          exc?.message ||
          'Reasoning failed';
        setError(detail);
        // Mark any still-running step as failed, pending steps remain pending.
        current = current.map((s) => (s.state === 'running' ? { ...s, state: 'failed' as StepState } : s));
        setSteps(current);
        return null;
      }
    },
    [],
  );

  return {
    open,
    steps,
    error,
    title,
    subtitle,
    lastResult,
    run,
    close,
  };
}
