'use client';

import { Fragment, useEffect, useState } from 'react';
import { CheckCircle2, Loader2, AlertCircle, XCircle, Circle, Sparkles } from 'lucide-react';

export type StepState = 'pending' | 'running' | 'done' | 'skipped' | 'failed';

export interface ProcessingStep {
  key: string;
  label: string;
  detail?: string;
  state: StepState;
}

interface ProcessingOverlayProps {
  open: boolean;
  title?: string;
  subtitle?: string;
  steps: ProcessingStep[];
  error?: string | null;
  onClose?: () => void;
  /**
   * When true (default), blocks all interactions behind the overlay. Set false for
   * a non-blocking toast-style indicator at the bottom-right.
   */
  blocking?: boolean;
}

const stateClasses: Record<StepState, string> = {
  pending: 'text-slate-400',
  running: 'text-indigo-600',
  done: 'text-emerald-600',
  skipped: 'text-slate-400',
  failed: 'text-red-600',
};

function StateIcon({ state }: { state: StepState }) {
  const common = 'h-5 w-5 flex-shrink-0';
  switch (state) {
    case 'running':
      return <Loader2 className={`${common} animate-spin text-indigo-600`} />;
    case 'done':
      return <CheckCircle2 className={`${common} text-emerald-500`} />;
    case 'failed':
      return <XCircle className={`${common} text-red-500`} />;
    case 'skipped':
      return <Circle className={`${common} text-slate-300`} />;
    default:
      return <Circle className={`${common} text-slate-300`} />;
  }
}

export default function ProcessingOverlay({
  open,
  title = 'Working on it',
  subtitle,
  steps,
  error,
  onClose,
  blocking = true,
}: ProcessingOverlayProps) {
  // Smooth fade + shimmer counter
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!open) return;
    const t = setInterval(() => setTick((x) => x + 1), 250);
    return () => clearInterval(t);
  }, [open]);

  if (!open) return null;

  const anyFailed = !!error || steps.some((s) => s.state === 'failed');
  const allDone = steps.length > 0 && steps.every((s) => s.state === 'done' || s.state === 'skipped');
  const runningStep = steps.find((s) => s.state === 'running');

  const wrapperCls = blocking
    ? 'fixed inset-0 z-[100] flex items-center justify-center bg-slate-900/60 backdrop-blur-sm transition-opacity'
    : 'fixed bottom-6 right-6 z-[100] w-[380px] transition-transform';

  const cardCls = blocking
    ? 'w-full max-w-lg rounded-2xl border border-slate-200 bg-white shadow-2xl animate-in fade-in zoom-in-95 duration-200'
    : 'rounded-2xl border border-slate-200 bg-white shadow-xl';

  return (
    <Fragment>
      <div
        className={wrapperCls}
        role="dialog"
        aria-modal={blocking}
        aria-live="polite"
        onClick={(e) => {
          // Block click-through when blocking
          if (blocking) e.stopPropagation();
        }}
      >
        <div className={cardCls}>
          {/* Header */}
          <div className="relative overflow-hidden rounded-t-2xl border-b border-slate-200 bg-gradient-to-r from-indigo-50 via-blue-50 to-emerald-50 p-5">
            {/* Shimmer bar */}
            {!allDone && !anyFailed && (
              <div
                className="absolute inset-x-0 top-0 h-0.5 bg-gradient-to-r from-transparent via-indigo-500 to-transparent"
                style={{ transform: `translateX(${(tick * 15) % 400 - 200}px)` }}
              />
            )}
            <div className="flex items-start gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-white shadow-sm">
                {anyFailed ? (
                  <AlertCircle className="h-5 w-5 text-red-500" />
                ) : allDone ? (
                  <CheckCircle2 className="h-5 w-5 text-emerald-500" />
                ) : (
                  <Sparkles className="h-5 w-5 text-indigo-600" />
                )}
              </div>
              <div className="flex-1">
                <h3 className="text-base font-semibold text-slate-900">
                  {anyFailed ? 'Something went wrong' : allDone ? 'All done' : title}
                </h3>
                {subtitle && <p className="mt-0.5 text-xs text-slate-600">{subtitle}</p>}
                {runningStep && !anyFailed && (
                  <p className="mt-1 text-xs font-medium text-indigo-700">
                    {runningStep.label}
                    {runningStep.detail ? <span className="text-slate-500"> — {runningStep.detail}</span> : null}
                  </p>
                )}
              </div>
            </div>
          </div>

          {/* Step list */}
          <ul className="space-y-1 px-5 py-4">
            {steps.map((step, idx) => (
              <li
                key={step.key}
                className={`flex items-start gap-3 rounded-lg px-2 py-2 text-sm transition-colors ${
                  step.state === 'running' ? 'bg-indigo-50/70' : ''
                }`}
              >
                <StateIcon state={step.state} />
                <div className="min-w-0 flex-1">
                  <div className={`font-medium ${stateClasses[step.state]}`}>
                    <span className="mr-1 text-xs text-slate-400">{String(idx + 1).padStart(2, '0')}.</span>
                    {step.label}
                  </div>
                  {step.detail && (
                    <div className="mt-0.5 truncate text-xs text-slate-500">{step.detail}</div>
                  )}
                </div>
              </li>
            ))}
          </ul>

          {/* Error */}
          {error && (
            <div className="mx-5 mb-4 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-900">
              <div className="font-semibold">Error</div>
              <div className="mt-1">{error}</div>
            </div>
          )}

          {/* Footer */}
          <div className="flex items-center justify-between rounded-b-2xl border-t border-slate-200 bg-slate-50 px-5 py-3">
            <div className="text-xs text-slate-500">
              {allDone ? 'Completed successfully' : anyFailed ? 'Stopped — see error above' : 'Please wait, this may take a moment…'}
            </div>
            {(allDone || anyFailed) && onClose && (
              <button
                onClick={onClose}
                className="rounded-md bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800"
              >
                Close
              </button>
            )}
          </div>
        </div>
      </div>
    </Fragment>
  );
}
