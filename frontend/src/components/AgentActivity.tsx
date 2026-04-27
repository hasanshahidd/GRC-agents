'use client';

import { Fragment, useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { AlertCircle, BookOpen, Bot, ChevronDown, ChevronUp, Eye, FileText, Layers, Loader2, RefreshCw, Sparkles, Trash2 } from 'lucide-react';
import { agenticApi, frameworkApi, governanceApi } from '@/lib/api';
import { useToast } from '@/components/ui/ToastProvider';
import { usePermissions } from '@/hooks/usePermissions';
import { useExecuteOrchestrator } from '@/hooks/useExecuteOrchestrator';
import ProcessingOverlay from '@/components/ProcessingOverlay';

// Safely convert any value to a renderable string (prevents "Objects are not valid as React child")
function safeStr(value: any): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'object') {
    // Try common text fields first
    for (const key of ['summary', 'change_instruction', 'description', 'message', 'text', 'detail', 'name', 'title']) {
      if (typeof value[key] === 'string' && value[key]) return value[key];
    }
    return JSON.stringify(value);
  }
  return String(value);
}

function severityRank(value?: string) {
  const v = String(value || '').toLowerCase();
  if (v === 'critical') return 4;
  if (v === 'high') return 3;
  if (v === 'medium') return 2;
  return 1;
}

function extractTopGaps(trace: any) {
  const detailedResults = Array.isArray(trace?.detailed_results)
    ? trace.detailed_results
    : (Array.isArray(trace?.component_traces?.gap_detect?.detailed_results)
      ? trace.component_traces.gap_detect.detailed_results
      : []);
  const allFindings: any[] = [];

  for (const frameworkResult of detailedResults) {
    const frameworkName = frameworkResult?.framework_name || 'Framework';
    const findings = Array.isArray(frameworkResult?.findings) ? frameworkResult.findings : [];
    for (const finding of findings) {
      const status = String(finding?.compliance_status || '').toLowerCase();
      if (status === 'fully_compliant' || status === 'not_applicable') continue;
      allFindings.push({
        framework_name: frameworkName,
        clause_reference: finding?.clause_reference,
        clause_title: finding?.clause_title,
        risk_severity: finding?.risk_severity,
        remediation_recommendation: finding?.remediation_recommendation,
        ai_reasoning: finding?.ai_reasoning,
        fix_plan_template: finding?.fix_plan_template,
      });
    }
  }

  allFindings.sort((a, b) => severityRank(b.risk_severity) - severityRank(a.risk_severity));
  return allFindings;
}

function getGapBreakdown(trace: any, apiMetrics?: any) {
  const metrics = apiMetrics && typeof apiMetrics === 'object' ? apiMetrics : null;
  const metricControls = Number(metrics?.controls_analyzed ?? NaN);
  const metricActionable = Number(metrics?.actionable_gaps ?? NaN);
  const metricNotApplicable = Number(metrics?.not_applicable ?? NaN);

  if (Number.isFinite(metricControls) && Number.isFinite(metricActionable)) {
    const controlsAnalyzed = metricControls;
    const actionable = metricActionable;
    const notApplicable = Number.isFinite(metricNotApplicable) ? metricNotApplicable : 0;
    const fullyCompliant = Math.max(0, controlsAnalyzed - actionable - notApplicable);
    return { controlsAnalyzed, actionable, fullyCompliant, notApplicable };
  }

  const detailedResults = Array.isArray(trace?.detailed_results)
    ? trace.detailed_results
    : (Array.isArray(trace?.component_traces?.gap_detect?.detailed_results)
      ? trace.component_traces.gap_detect.detailed_results
      : []);

  let controlsAnalyzed = 0;
  let actionable = 0;
  let fullyCompliant = 0;
  let notApplicable = 0;

  for (const frameworkResult of detailedResults) {
    const findings = Array.isArray(frameworkResult?.findings) ? frameworkResult.findings : [];
    for (const finding of findings) {
      controlsAnalyzed += 1;
      const status = String(finding?.compliance_status || '').toLowerCase();
      if (status === 'fully_compliant') {
        fullyCompliant += 1;
      } else if (status === 'not_applicable') {
        notApplicable += 1;
      } else {
        actionable += 1;
      }
    }
  }

  return { controlsAnalyzed, actionable, fullyCompliant, notApplicable };
}

function formatDate(value?: string) {
  if (!value) return '-';
  return new Date(value).toLocaleString();
}

function formatActionName(actionName?: string) {
  const raw = String(actionName || 'step')
    .replace(/^policy\.execution\./i, '')
    .replace(/^policy\./i, '')
    .replace(/[._]+/g, ' ')
    .trim();

  if (!raw) return 'Step';
  return raw.replace(/\b\w/g, (char) => char.toUpperCase());
}

function extractPrimaryPolicyId(payload: any): number | null {
  const p = payload && typeof payload === 'object' ? payload : {};
  const rawDocumentId = p?.document_id
    ?? p?.policy_id
    ?? (Array.isArray(p?.document_ids) ? p.document_ids[0] : undefined)
    ?? (Array.isArray(p?.policy_ids) ? p.policy_ids[0] : undefined);
  const id = Number(rawDocumentId);
  return Number.isFinite(id) && id > 0 ? id : null;
}

function getExecutionActionRoute(actionName?: string, actionPayload?: any) {
  const action = String(actionName || '').toLowerCase();
  const payload = actionPayload && typeof actionPayload === 'object' ? actionPayload : {};
  const policyId = extractPrimaryPolicyId(payload);
  const hasDocumentId = policyId != null;

  if (hasDocumentId) {
    return `/gap-analysis/${policyId}`;
  }

  return null;
}

function getExecutionPlanRoute(actions: any[]) {
  if (!Array.isArray(actions)) return null;

  // Prefer document gap tab when gap analysis execution is part of the plan.
  const gapAction = actions.find((action) => String(action?.action_name || '').includes('gap_analysis_runner'));
  if (gapAction) {
    const policyId = extractPrimaryPolicyId(gapAction?.parameters);
    if (policyId != null) {
      return `/gap-analysis/${policyId}`;
    }
  }

  for (const action of actions) {
    const route = getExecutionActionRoute(action?.action_name, action?.parameters);
    if (route) return route;
  }
  return null;
}

function extractLatestGapAnalysisRunIdFromExecutionLogs(executionLogs: any[]): number | null {
  if (!Array.isArray(executionLogs) || executionLogs.length === 0) return null;
  let latest: number | null = null;

  for (const log of executionLogs) {
    const actionName = String(log?.action_name || '').toLowerCase();
    if (!actionName.includes('gap_analysis_runner')) continue;

    const results = Array.isArray(log?.output?.results) ? log.output.results : [];
    for (const result of results) {
      const runs = Array.isArray(result?.runs) ? result.runs : [];
      for (const run of runs) {
        const runId = Number(run?.id || 0);
        if (!Number.isFinite(runId) || runId <= 0) continue;
        if (latest == null || runId > latest) latest = runId;
      }
    }
  }

  return latest;
}

function formatIntentLabel(intent?: string) {
  if (!intent) return 'Unknown reasoning task';
  const map: Record<string, string> = {
    policy_gap_detector: 'Policy Gap Detection',
    policy_conflict_detector: 'Policy Conflict Detection',
    policy_review_prioritizer: 'Policy Review Prioritization',
    policy_quality_analyzer: 'Policy Quality Analysis',
    policy_document_full_analysis: 'Policy Full AI Analysis',
    regulatory_impact_assessor: 'Regulatory Impact Assessment',
    'manual_trigger:gap_detect': 'Policy Gap Analysis',
    'manual_trigger:conflict_detect': 'Cross-Policy Conflict Check',
    'manual_trigger:review_prioritize': 'Policy Review Prioritization',
    'manual_trigger:quality_analyze': 'Policy Quality Analysis',
    'manual_trigger:document_full_analysis': 'Policy Full AI Analysis',
    'manual_trigger:regulatory_impact': 'Regulatory Impact Assessment',
  };
  return map[intent] || intent.replace(/_/g, ' ');
}

function getReasoningCategory(intent?: string) {
  const value = String(intent || '').toLowerCase();
  if (value.includes('document_full_analysis') || value.includes('full_analysis')) return 'full';
  if (value.includes('gap')) return 'gap';
  if (value.includes('conflict')) return 'conflict';
  if (value.includes('review_prioritize') || value.includes('review_prioritizer')) return 'prioritize';
  if (value.includes('quality')) return 'quality';
  if (value.includes('regulatory_impact') || value.includes('impact_assessor')) return 'impact';
  if (value.includes('evidence_link_suggest')) return 'evidence_link';
  if (value.includes('evidence_coverage')) return 'evidence_coverage';
  if (value.includes('framework_evidence_gap') || value.includes('framework_full_analysis')) return 'framework_gap';
  if (value.includes('combined_compliance')) return 'combined';
  return 'generic';
}

function getReasoningTypeLabel(intent?: string) {
  const category = getReasoningCategory(intent);
  if (category === 'full') return 'Full Plan';
  if (category === 'gap') return 'Gap';
  if (category === 'conflict') return 'Conflict';
  if (category === 'prioritize') return 'Prioritize';
  if (category === 'quality') return 'Quality';
  if (category === 'impact') return 'Impact';
  if (category === 'evidence_link') return 'Evidence Link';
  if (category === 'evidence_coverage') return 'Evidence Coverage';
  if (category === 'framework_gap') return 'Framework Gap';
  if (category === 'combined') return 'Combined';
  return 'General';
}

function getReasoningTypeBadgeClasses(intent?: string) {
  const category = getReasoningCategory(intent);
  if (category === 'full') return 'bg-indigo-100 text-indigo-800 border-indigo-200';
  if (category === 'gap') return 'bg-blue-100 text-blue-800 border-blue-200';
  if (category === 'conflict') return 'bg-orange-100 text-orange-800 border-orange-200';
  if (category === 'prioritize') return 'bg-emerald-100 text-emerald-800 border-emerald-200';
  if (category === 'quality') return 'bg-violet-100 text-violet-800 border-violet-200';
  if (category === 'impact') return 'bg-amber-100 text-amber-800 border-amber-200';
  if (category === 'evidence_link') return 'bg-cyan-100 text-cyan-800 border-cyan-200';
  if (category === 'evidence_coverage') return 'bg-teal-100 text-teal-800 border-teal-200';
  if (category === 'framework_gap') return 'bg-purple-100 text-purple-800 border-purple-200';
  if (category === 'combined') return 'bg-rose-100 text-rose-800 border-rose-200';
  return 'bg-slate-100 text-slate-700 border-slate-200';
}

function getRiskBadgeClasses(risk?: string) {
  const value = String(risk || '').toLowerCase();
  if (value === 'high') return 'bg-red-100 text-red-800 border-red-200';
  if (value === 'medium') return 'bg-amber-100 text-amber-800 border-amber-200';
  return 'bg-emerald-100 text-emerald-800 border-emerald-200';
}

function getStatusBadgeClasses(status?: string) {
  const value = String(status || '').toLowerCase();
  if (value.includes('failed') || value.includes('rejected')) return 'bg-red-100 text-red-800 border-red-200';
  if (value.includes('pending') || value.includes('awaiting')) return 'bg-amber-100 text-amber-800 border-amber-200';
  if (value.includes('executed') || value.includes('completed')) return 'bg-emerald-100 text-emerald-800 border-emerald-200';
  return 'bg-blue-100 text-blue-800 border-blue-200';
}

function getGapSeverityClasses(severity?: string) {
  const value = String(severity || '').toLowerCase();
  if (value === 'critical') return 'bg-red-100 text-red-800 border-red-200';
  if (value === 'high') return 'bg-orange-100 text-orange-800 border-orange-200';
  if (value === 'medium') return 'bg-amber-100 text-amber-800 border-amber-200';
  return 'bg-slate-100 text-slate-700 border-slate-200';
}

function getConfidenceExplanation(plan: any, trace: any) {
  const intentCategory = getReasoningCategory(plan?.intent);
  const rationale = String(trace?.confidence_rationale || '').trim();
  if (rationale) return rationale;

  const analysisConfidence = Number(trace?.analysis_confidence ?? plan?.confidence ?? 0);
  const complianceCoverage = Number(trace?.compliance_coverage ?? 0);
  const summaries = Array.isArray(trace?.framework_summaries) ? trace.framework_summaries : [];
  const analysisErrors = Array.isArray(trace?.analysis_errors) ? trace.analysis_errors : [];

  if (intentCategory === 'conflict') {
    const docs = Number(trace?.documents_analyzed || 0);
    const statements = Number(trace?.statements_analyzed || 0);
    const totalConflicts = Number(trace?.conflict_summary?.total_conflicts || 0);
    if (String(trace?.health_status || '').toLowerCase() === 'not_ready') {
      return `Analysis confidence is ${analysisConfidence}/100. Conflict scope is not ready yet (${docs} documents, ${statements} active statements analyzed).`;
    }
    if (totalConflicts === 0) {
      return `Analysis confidence is ${analysisConfidence}/100. Rule-based contradiction checks found no direct policy conflicts across ${docs} document(s) and ${statements} statement(s).`;
    }
    return `Analysis confidence is ${analysisConfidence}/100 for contradiction checks across ${docs} document(s) and ${statements} statement(s), with ${totalConflicts} conflict(s) detected.`;
  }

  if (intentCategory === 'prioritize') {
    const docs = Number(trace?.documents_evaluated || 0);
    const topScore = Number(trace?.top_priority_score || 0);
    const avg = Number(trace?.average_priority_score || 0);
    return `Analysis confidence is ${analysisConfidence}/100. Prioritization was computed for ${docs} document(s) with top score ${topScore.toFixed(1)} and average score ${avg.toFixed(1)}.`;
  }

  if (intentCategory === 'full') {
    const gapTrace = trace?.component_traces?.gap_detect || {};
    const fullSummaries = Array.isArray(gapTrace?.framework_summaries) ? gapTrace.framework_summaries : [];
    const fullCoverage = Number(gapTrace?.compliance_coverage ?? 0);
    if (fullSummaries.length > 0) {
      return `Full-plan reasoning confidence is ${analysisConfidence}/100. Gap coverage across selected frameworks is ${fullCoverage.toFixed(1)}%.`;
    }
    return `Full-plan reasoning confidence is ${analysisConfidence}/100. Coverage is unavailable until framework-level findings are produced.`;
  }

  if (!summaries.length) {
    if (analysisErrors.length > 0) {
      return `Analysis confidence is ${analysisConfidence}/100 and is reduced due to analysis retries/failures. Coverage is not available for this run.`;
    }
    return `Analysis confidence is ${analysisConfidence}/100. Coverage is not available because no framework findings were produced.`;
  }

  return `Coverage is ${complianceCoverage}% (policy alignment), while analysis confidence is ${analysisConfidence}/100 (quality and reliability of this assessment).`;
}

function buildStakeholderSummary(plan: any, run: any) {
  const trace = plan?.trace || {};
  const intent = plan?.intent || run?.intent || '';
  const actions = Array.isArray(plan?.actions) ? plan.actions : [];

  if (intent === 'policy_document_full_analysis' || intent === 'manual_trigger:document_full_analysis') {
    const gapTrace = trace?.component_traces?.gap_detect || {};
    const summaries = Array.isArray(gapTrace?.framework_summaries) ? gapTrace.framework_summaries : [];
    const selectedFrameworkIds = trace?.selected_framework_ids || [];
    const coverage = Number(gapTrace?.compliance_coverage ?? trace?.compliance_coverage ?? 0);
    const highCritical = summaries.reduce(
      (acc: number, item: any) => acc + Number(item?.high_or_critical_gaps || 0), 0,
    );
    const totalActionable = summaries.reduce(
      (acc: number, item: any) => acc + Number(item?.actionable_gaps || item?.gaps_count || 0), 0,
    );
    const frameworkNames = summaries.map((s: any) => s.framework_name || s.name || '').filter(Boolean);
    const docTitle = trace?.document_title || (trace?.document_id ? `Policy #${trace.document_id}` : 'Selected policy');

    return {
      title: `Full AI Analysis — ${docTitle}`,
      findings: [
        `Policy: "${docTitle}" analyzed against ${frameworkNames.length > 0 ? frameworkNames.join(', ') : `${summaries.length} framework(s)`}.`,
        `Compliance coverage: ${coverage.toFixed(1)}% across ${frameworkNames.length > 0 ? frameworkNames.join(', ') : `${summaries.length} framework(s)`}.`,
        `${highCritical} high/critical gap(s), ${totalActionable} total actionable gap(s) identified.`,
        `${actions.length} execution step(s): gap analysis persist, remediation draft, review workflow.`,
      ],
      recommendation: `Review the ${actions.length} planned actions below, approve if required, then execute to persist gap findings and generate remediation drafts.`,
    };
  }

  if (trace?.generator && !trace?.source) {
    return {
      title: 'Reasoning output is still generic for this run',
      findings: [
        'This run returned the orchestrator fallback plan instead of rich business reasoning.',
        'Use the latest runs after the backend reasoning-dispatch fix to see stakeholder summaries.',
      ],
      recommendation: 'Re-run the action from Governance, then open the newest run in this page.',
    };
  }

  if (intent === 'policy_review_prioritizer') {
    const prioritized = trace?.prioritized_documents || [];
    const top = prioritized[0];
    const highPriorityCount = prioritized.filter((doc: any) => Number(doc?.priority_score || 0) >= 75).length;
    const mediumPriorityCount = prioritized.filter((doc: any) => {
      const score = Number(doc?.priority_score || 0);
      return score >= 50 && score < 75;
    }).length;
    return {
      title: 'Policy review priorities generated',
      findings: [
        `${trace?.documents_evaluated ?? prioritized.length ?? 0} document(s) evaluated.`,
        `Top priority document: ${top?.title || 'N/A'}${top?.priority_score != null ? ` (score ${top.priority_score})` : ''}.`,
        `Average priority score: ${trace?.average_priority_score ?? 'N/A'}.`,
        `High priority queue: ${highPriorityCount} document(s); medium priority queue: ${mediumPriorityCount} document(s).`,
      ],
      recommendation: 'Use this ranking to schedule review waves: immediate action for high-priority items, planned cycle for medium-priority items.',
    };
  }

  if (intent === 'policy_gap_detector') {
    const frameworkSummaries = trace?.framework_summaries || [];
    const highCritical = frameworkSummaries.reduce(
      (acc: number, item: any) => acc + Number(item?.high_or_critical_gaps || 0),
      0
    );
    const selectedFrameworkIds = trace?.selected_framework_ids || [];
    const selectedPolicy = trace?.document_title || (trace?.document_id ? `Policy #${trace.document_id}` : 'Selected policy');
    const health = trace?.health_status || 'unknown';
    return {
      title: trace?.executive_summary || 'Policy gap reasoning completed',
      findings: [
        `Policy analyzed: ${selectedPolicy}.`,
        `${trace?.framework_count ?? frameworkSummaries.length ?? 0} framework(s) analyzed${selectedFrameworkIds.length ? ` (selected: ${selectedFrameworkIds.join(', ')})` : ''}.`,
        `${highCritical} high/critical gap(s) identified across analyzed frameworks.`,
        `Overall health: ${String(health).replace(/_/g, ' ')}.`,
      ],
      recommendation: trace?.priority_action || 'Prioritize high-severity gaps first and route high-risk remediation for approval.',
    };
  }

  if (intent === 'policy_conflict_detector') {
    if (String(trace?.health_status || '').toLowerCase() === 'not_ready') {
      return {
        title: 'Conflict check needs better input scope',
        findings: [
          `${trace?.documents_analyzed ?? 0} eligible document(s) analyzed.`,
          `${trace?.statements_analyzed ?? 0} active policy statement(s) analyzed.`,
          trace?.guidance || 'Prepare document/statement scope, then rerun conflict detection.',
        ],
        recommendation: 'Prepare policy scope first (publish/select docs and parse statements), then rerun conflict check.',
      };
    }

    const summary = trace?.conflict_summary || {};
    const totalConflicts = Number(summary?.total_conflicts || 0);
    const docsAnalyzed = Number(trace?.documents_analyzed || 0);
    const statementsAnalyzed = Number(trace?.statements_analyzed || 0);
    if (totalConflicts === 0) {
      return {
        title: 'No direct cross-policy conflicts found in the current scope',
        findings: [
          `${docsAnalyzed} policy document(s) and ${statementsAnalyzed} active statement(s) were compared.`,
          'Checks covered retention, classification, and approval-threshold contradiction patterns.',
          'Result: no explicit conflicts detected in this analysis snapshot.',
        ],
        recommendation: 'Record this as a baseline assurance result and rerun after policy updates to detect drift early.',
      };
    }
    return {
      title: 'Cross-policy conflict scan completed',
      findings: [
        `${totalConflicts} total conflict(s) detected.`,
        `${docsAnalyzed} document(s) and ${statementsAnalyzed} statement(s) analyzed for contradiction patterns.`,
        `Retention conflicts: ${summary?.retention_conflicts ?? 0}, classification conflicts: ${summary?.classification_conflicts ?? 0}.`,
        `Approval threshold conflicts: ${summary?.approval_threshold_conflicts ?? 0}.`,
      ],
      recommendation: 'Prioritize high-severity contradictions, assign owners, and align policies into a single harmonized requirement set.',
    };
  }

  if (intent === 'policy_quality_analyzer') {
    const score = trace?.quality_score;
    const topGaps = trace?.priority_improvement_areas || [];
    return {
      title: 'Policy quality analysis completed',
      findings: [
        `Overall quality score: ${score != null ? score : 'N/A'}.`,
        `${topGaps.length} prioritized improvement area(s) identified.`,
        `Risk level: ${plan?.risk_level || 'N/A'} with confidence ${plan?.confidence ?? 'N/A'}.`,
      ],
      recommendation: 'Address top rubric gaps first (SMART clarity, enforceability, ownership) before approval cycle.',
    };
  }

  if (intent === 'regulatory_impact_assessor') {
    const impacts = trace?.impact_summary || {};
    return {
      title: 'Regulatory impact assessment completed',
      findings: [
        `Impacted policies: ${impacts?.impacted_policies_count ?? 0}.`,
        `Impacted controls: ${impacts?.impacted_controls_count ?? 0}.`,
        `Implementation readiness: ${impacts?.implementation_readiness ?? 'N/A'}.`,
      ],
      recommendation: 'Assign implementation tasks to affected owners and monitor closure readiness.',
    };
  }

  return {
    title: formatIntentLabel(intent),
    findings: [
      `${actions.length} advisory item(s) generated.`,
      `Risk level: ${plan?.risk_level || 'N/A'}.`,
      `Confidence: ${plan?.confidence ?? 'N/A'}.`,
    ],
    recommendation: 'Review reasoning output and continue in existing manual module workflows.',
  };
}

function toRenderText(value: any, fallback: string): string {
  if (value == null) return fallback;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (Array.isArray(value)) {
    const flat = value
      .map((item) => toRenderText(item, ''))
      .filter((item) => item.trim().length > 0);
    return flat.length ? flat.join(', ') : fallback;
  }
  if (typeof value === 'object') {
    const target = value as Record<string, any>;
    const concise = [target.framework_name, target.clause_reference, target.clause_title]
      .filter((part) => part != null && String(part).trim().length > 0)
      .map((part) => String(part));
    if (concise.length > 0) return concise.join(' - ');

    try {
      return JSON.stringify(value);
    } catch {
      return fallback;
    }
  }
  return fallback;
}

function summarizeActionParameters(parameters: any) {
  if (!parameters || typeof parameters !== 'object') return {};
  const cloned: Record<string, any> = { ...parameters };

  const trimArray = (key: string, max = 3) => {
    if (!Array.isArray(cloned[key])) return;
    const arr = cloned[key] as any[];
    if (arr.length <= max) return;
    cloned[key] = [...arr.slice(0, max), `... (${arr.length - max} more)`];
  };

  trimArray('related_gaps', 3);
  trimArray('gap_targets', 3);
  trimArray('framework_ids', 5);
  trimArray('document_ids', 5);
  trimArray('priority_document_ids', 5);

  return cloned;
}

function buildActionParameterLines(parameters: any): string[] {
  const p = summarizeActionParameters(parameters || {});
  const lines: string[] = [];

  const documentId = Number(p.document_id || p.policy_id || 0);
  if (Number.isFinite(documentId) && documentId > 0) {
    lines.push(`Policy: #${documentId}`);
  }

  if (Array.isArray(p.document_ids) && p.document_ids.length > 0) {
    lines.push(`Policies: ${p.document_ids.join(', ')}`);
  }

  if (Array.isArray(p.framework_ids) && p.framework_ids.length > 0) {
    lines.push(`Framework IDs: ${p.framework_ids.join(', ')}`);
  }

  if (p.priority) {
    lines.push(`Priority: ${String(p.priority)}`);
  }

  if (p.mode) {
    lines.push(`Mode: ${String(p.mode)}`);
  }

  if (p.reason) {
    lines.push(`Reason: ${String(p.reason).replace(/_/g, ' ')}`);
  }

  if (p.title) {
    lines.push(`Title: ${String(p.title)}`);
  }

  const target = p.target;
  if (target && typeof target === 'object') {
    const targetParts = [target.framework_name, target.clause_reference, target.clause_title]
      .filter((part: any) => part != null && String(part).trim().length > 0)
      .map((part: any) => String(part));
    if (targetParts.length > 0) {
      lines.push(`Target: ${targetParts.join(' - ')}`);
    }
  }

  if (Array.isArray(p.related_gaps) && p.related_gaps.length > 0) {
    lines.push(`Related Gaps: ${p.related_gaps.length}`);
  }
  if (Array.isArray(p.gap_targets) && p.gap_targets.length > 0) {
    lines.push(`Gap Targets: ${p.gap_targets.length}`);
  }

  return lines.length > 0 ? lines : ['No additional parameters'];
}

function buildRecommendedActionPreview(plan: any, trace: any) {
  const fromPlan = Array.isArray(plan?.actions) ? plan.actions : [];
  if (fromPlan.length > 0) {
    const actionNameLabelMap: Record<string, string> = {
      'policy.conflicts.prepare_scope': 'Prepare Conflict Scope',
      'policy.conflicts.review_results': 'Review Conflict Results',
      'policy.execution.review_workflow_initiator': 'Initiate Review Workflow',
      'policy.execution.version_diff_generator': 'Generate Version Diff',
      'policy.reviews.review_priorities': 'Review Priority Queue',
      'policy.execution.review_workflow_start': 'Start Prioritized Reviews',
    };

    const actionTargetMap: Record<string, string> = {
      'policy.conflicts.review_results': 'Cross-policy contradiction report',
      'policy.execution.review_workflow_initiator': 'Governance review workflow queue',
      'policy.execution.version_diff_generator': 'Selected policy versions',
      'policy.reviews.review_priorities': 'Portfolio priority list',
    };

    const mapped = fromPlan.map((action: any, index: number) => ({
      actionName: String(action?.action_name || ''),
      key: `${action?.action_name || 'action'}-${index}`,
      title: toRenderText(
        action?.parameters?.title ||
          actionNameLabelMap[String(action?.action_name || '')] ||
          String(action?.action_name || 'Recommended action').replace(/\./g, ' ').replace(/_/g, ' '),
        'Recommended action'
      ),
      target: toRenderText(
        action?.parameters?.target ||
          ((action?.parameters?.document_id || action?.parameters?.policy_id)
            ? `Policy #${action?.parameters?.document_id || action?.parameters?.policy_id}`
            : null) ||
          (Array.isArray(action?.parameters?.document_ids) && action.parameters.document_ids.length > 0
            ? `${action.parameters.document_ids.length} selected document(s)`
            : null) ||
          actionTargetMap[String(action?.action_name || '')] ||
          'No target provided by backend.',
        'No target provided by backend.'
      ),
      description: toRenderText(
        action?.parameters?.fix_plan_template?.summary ||
          action?.parameters?.fix_plan_template?.change_instruction ||
          action?.parameters?.remediation_recommendation ||
          action?.parameters?.missing_requirement ||
          action?.parameters?.description ||
          action?.parameters?.guidance ||
          action?.parameters?.business_rationale ||
          ({
            'policy.execution.auto_draft_generator': 'Generate AI-powered policy draft addressing identified compliance gaps.',
            'policy.execution.gap_analysis_runner': 'Persist gap findings to the document Gap Analysis table for tracking.',
            'policy.execution.review_workflow_initiator': 'Start policy review and approval workflow for stakeholder sign-off.',
            'policy.execution.parse_and_link_mapper': 'Parse policy statements and link to framework controls.',
            'policy.execution.version_diff_generator': 'Compare policy versions to highlight changes.',
            'policy.execution.attestation_campaign_launcher': 'Launch attestation campaign for policy compliance.',
            'evidence.execution.link_control': 'Link evidence to framework control based on AI analysis.',
            'evidence.execution.link_policy': 'Link evidence to matching policy statement.',
            'evidence.execution.link_assessment_item': 'Link evidence to compliance assessment item.',
            'framework.execution.parse_framework': 'Parse framework document to extract controls.',
            'framework.execution.map_existing_evidence': 'Auto-map existing evidence to framework controls.',
          } as Record<string, string>)[String(action?.action_name || '')] ||
          'Execution step planned by AI reasoning.',
        'Execution step planned by AI reasoning.'
      ),
      requiresApproval: !!action?.requires_approval,
    }));

    // Deduplicate repeated recommendations by title + target + action name for cleaner activity cards.
    const deduped = new Map<string, any>();
    for (const item of mapped) {
      const dedupeKey = `${String(item.actionName).toLowerCase()}|${String(item.title).toLowerCase()}|${String(item.target).toLowerCase()}`;
      if (!deduped.has(dedupeKey)) {
        deduped.set(dedupeKey, item);
      }
    }
    return Array.from(deduped.values());
  }

  const intentCategory = getReasoningCategory(plan?.intent);
  if (intentCategory === 'conflict') {
    const healthNotReady = String(trace?.health_status || '').toLowerCase() === 'not_ready';
    const totalConflicts = Number(trace?.conflict_summary?.total_conflicts || 0);
    if (healthNotReady) {
      return [
        {
          key: 'conflict-prepare-scope',
          title: 'Prepare Conflict Scope',
          target: 'At least two published policies with parsed statements',
          description: 'Select multiple policies and ensure statements are parsed before rerunning conflict detection.',
          requiresApproval: false,
        },
        {
          key: 'conflict-rerun-check',
          title: 'Rerun Cross-Policy Conflict Check',
          target: 'Selected policy set',
          description: 'Run a fresh contradiction scan once the policy scope is complete.',
          requiresApproval: false,
        },
      ];
    }

    if (totalConflicts === 0) {
      return [
        {
          key: 'conflict-assurance-note',
          title: 'Publish Assurance Note',
          target: 'Governance review record',
          description: 'Capture this no-conflict result as an assurance baseline with analysis scope and date.',
          requiresApproval: false,
        },
        {
          key: 'conflict-monitoring-cadence',
          title: 'Set Conflict Monitoring Cadence',
          target: 'Policy lifecycle calendar',
          description: 'Schedule automatic reruns after policy updates to catch future drift early.',
          requiresApproval: false,
        },
      ];
    }

    return [
      {
        key: 'conflict-remediation-workshop',
        title: 'Launch Conflict Remediation Review',
        target: 'Policy owners and governance committee',
        description: 'Review detected contradictions, assign owners, and define target-language harmonization.',
        requiresApproval: true,
      },
      {
        key: 'conflict-change-requests',
        title: 'Create Policy Change Requests',
        target: 'Conflicting clauses',
        description: 'Track clause-level updates and approvals to remove contradictory requirements.',
        requiresApproval: true,
      },
    ];
  }

  if (intentCategory === 'prioritize') {
    const prioritizedDocuments = Array.isArray(trace?.prioritized_documents) ? trace.prioritized_documents : [];
    const topDocument = prioritizedDocuments[0];
    return [
      {
        key: 'prioritize-highest-first',
        title: 'Start Highest Priority Reviews',
        target: topDocument?.title || 'Top-priority policy set',
        description: 'Open review workflows for the highest-scoring policies first to reduce governance lag.',
        requiresApproval: false,
      },
      {
        key: 'prioritize-quarterly-wave',
        title: 'Plan Review Waves',
        target: 'Monthly/quarterly review calendar',
        description: 'Group remaining policies by score bands and assign staged review windows.',
        requiresApproval: false,
      },
    ];
  }

  const topGaps = extractTopGaps(trace);
  return topGaps.map((gap: any, index: number) => ({
    key: `${gap?.clause_reference || 'gap'}-${index}`,
    title: index === 0 ? 'Draft policy update recommendation' : 'Gap remediation recommendation',
    target: `${gap?.framework_name || 'Framework'}${gap?.clause_reference ? ` - ${gap.clause_reference}` : ''}`,
    description: gap?.remediation_recommendation || gap?.ai_reasoning || 'Review and remediate this high-priority gap.',
    requiresApproval: String(gap?.risk_severity || '').toLowerCase() === 'high' || String(gap?.risk_severity || '').toLowerCase() === 'critical',
  }));
}

interface AgentActivityPageProps {
  embedded?: boolean;
  forceModule?: string;
  forceModules?: string[];
  agentName?: string;
  description?: string;
  initialRunId?: number | null;
}

export function AgentActivityPage({ embedded = false, forceModule, forceModules, agentName, description, initialRunId }: AgentActivityPageProps) {
  const [selectedRunId, setSelectedRunId] = useState<number | null>(initialRunId ?? null);
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [moduleFilter, setModuleFilter] = useState<string>(forceModule || 'all');
  const moduleAllowList = forceModules && forceModules.length > 0 ? forceModules.map((m) => m.toLowerCase()) : null;
  const router = useRouter();
  const searchParams = useSearchParams();
  const { toast } = useToast();
  const { hasPermission, isLoading: permsLoading } = usePermissions();
  const queryClient = useQueryClient();
  const executeOrchestrator = useExecuteOrchestrator();

  // After Execute completes, route into the agent UI's own gap-analysis page,
  // which renders Main GRC's persisted findings inline (no Main-GRC tab pop-out).
  useEffect(() => {
    const r = executeOrchestrator.lastResult;
    if (!r) return;
    queryClient.invalidateQueries({ queryKey: ['agentic-runs'] });
    queryClient.invalidateQueries({ queryKey: ['agentic-run-detail', r.runId] });
    queryClient.invalidateQueries({ queryKey: ['gap-findings'] });
    if (r.documentId) {
      const t = setTimeout(() => {
        executeOrchestrator.close();
        if (!embedded) router.push(`/gap-analysis/${r.documentId}?runId=${r.runId}`);
      }, 1500);
      return () => clearTimeout(t);
    }
  }, [executeOrchestrator.lastResult]);

  useEffect(() => {
    const runIdParam = searchParams.get('runId');
    if (!runIdParam) return;
    const parsed = Number(runIdParam);
    if (!Number.isNaN(parsed) && parsed > 0) {
      setSelectedRunId(parsed);
    }
  }, [searchParams]);

  // Track external run-id changes (e.g. parent page just finished a run and
  // wants the new session detail auto-expanded).
  useEffect(() => {
    if (initialRunId && initialRunId > 0) {
      setSelectedRunId(initialRunId);
    }
  }, [initialRunId]);

  const canViewRuns = hasPermission('agentic_orchestrator:runs:view');
  const canExecutePlans = hasPermission('agentic_orchestrator:plan:execute');

  const deleteRunMutation = useMutation({
    mutationFn: async (runId: number) => {
      await agenticApi.deleteRun(runId);
      return runId;
    },
    onSuccess: (runId: number) => {
      if (selectedRunId === runId) {
        setSelectedRunId(null);
      }
      queryClient.invalidateQueries({ queryKey: ['agentic-runs'] });
      queryClient.invalidateQueries({ queryKey: ['agentic-run-detail', runId] });
    },
  });

  const executePlanMutation = useMutation({
    mutationFn: async ({ runId }: { runId: number; routeTo: string | null }) => {
      await agenticApi.executePlan(runId, {});
      return runId;
    },
    onSuccess: async (runId: number) => {
      // Refresh state so the inline ExecutionResultsPanel below the run
      // detail re-reads execution_logs and pulls in the persisted findings.
      await queryClient.invalidateQueries({ queryKey: ['agentic-runs'] });
      await queryClient.invalidateQueries({ queryKey: ['agentic-run-detail', runId] });
      await queryClient.invalidateQueries({ queryKey: ['gap-findings'] });
      if (selectedRunId === runId) {
        await runDetailQuery.refetch();
      }
      toast({
        type: 'success',
        title: 'Execution dispatched',
        message: `Run #${runId} executed. Loading gap findings inline below...`,
      });
    },
    onError: async (error: any, variables: { runId: number; routeTo: string | null }) => {
      const runId = variables.runId;
      try {
        const latest = await agenticApi.getRun(runId);
        const runStatus = String(latest?.data?.run?.status || '').toLowerCase();
        const executionLogs = Array.isArray(latest?.data?.execution_logs) ? latest.data.execution_logs : [];
        const hasExecution = executionLogs.length > 0;

        if (runStatus.includes('executed') || hasExecution) {
          await queryClient.invalidateQueries({ queryKey: ['agentic-runs'] });
          await queryClient.invalidateQueries({ queryKey: ['agentic-run-detail', runId] });
          await queryClient.invalidateQueries({ queryKey: ['gap-findings'] });
          if (selectedRunId === runId) {
            await runDetailQuery.refetch();
          }
          toast({
            type: 'success',
            title: 'Execution completed',
            message: 'Run executed. Gap findings will load below.',
          });
          return;
        }
      } catch {
        // Fall through to standard error toast when state verification is unavailable.
      }

      toast({
        type: 'error',
        title: 'Execution failed',
        message: error?.response?.data?.detail || 'Unable to execute this run right now.',
      });
    },
  });

  const handleDeleteRun = async (runId: number) => {
    if (!window.confirm(`Delete session #${runId}? This cannot be undone.`)) return;
    await deleteRunMutation.mutateAsync(runId);
  };

  const runsQuery = useQuery({
    queryKey: ['agentic-runs'],
    queryFn: async () => {
      const response = await agenticApi.listRuns({ limit: 100 });
      return (response.data || []) as any[];
    },
    enabled: canViewRuns,
  });

  const runDetailQuery = useQuery({
    queryKey: ['agentic-run-detail', selectedRunId],
    queryFn: async () => {
      if (!selectedRunId) return null;
      const response = await agenticApi.getRun(selectedRunId);
      return response.data as any;
    },
    enabled: !!selectedRunId && canViewRuns,
    refetchOnWindowFocus: true,
    refetchOnMount: 'always',
  });

  useEffect(() => {
    const runIdParam = searchParams.get('runId');
    if (!runIdParam || !canViewRuns) return;
    const parsed = Number(runIdParam);
    if (Number.isNaN(parsed) || parsed <= 0) return;

    let attempts = 0;
    const maxAttempts = 8;

    const tick = async () => {
      attempts += 1;
      await runsQuery.refetch();
      await runDetailQuery.refetch();

      const detailRunId = Number(runDetailQuery.data?.run?.id || 0);
      if (detailRunId === parsed || attempts >= maxAttempts) {
        return;
      }
    };

    tick();
    const timer = setInterval(() => {
      if (attempts >= maxAttempts) {
        clearInterval(timer);
        return;
      }
      tick();
    }, 2500);

    return () => clearInterval(timer);
  }, [searchParams, canViewRuns]);

  const filteredRuns = useMemo(() => {
    const runs = runsQuery.data || [];
    return runs.filter((run) => {
      const runModule = String(run?.module || '').toLowerCase();
      const allowListMatches = moduleAllowList ? moduleAllowList.includes(runModule) : true;
      const moduleMatches = moduleFilter === 'all' || run.module === moduleFilter;
      const statusMatches = statusFilter === 'all' || run.status === statusFilter;
      return allowListMatches && moduleMatches && statusMatches;
    });
  }, [runsQuery.data, moduleFilter, statusFilter, moduleAllowList]);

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
          <p>You do not have permission to view agent activity.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="page-header flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="page-title">{agentName ? `${agentName} Activity` : 'Agent Activity'}</h1>
          <p className="page-description">{description || 'Review policy reasoning traces and suggested next steps'}</p>
        </div>
        <div className="flex items-center gap-2">
          {/* Route to the agent-specific approvals page. forceModule tells us
              which agent this activity view belongs to; default to PolicyAgent
              (the original caller). The legacy /pending-approvals is gone. */}
          <Link
            href={
              forceModule === 'evidence' || forceModule === 'framework'
                ? '/comply-agent/approvals'
                : '/policy-agent/approvals'
            }
            className="btn-secondary"
          >
            Pending Approvals
          </Link>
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

      <div className="card">
        <div className={`grid grid-cols-1 gap-3 ${forceModule ? '' : 'sm:grid-cols-2'}`}>
          {!forceModule && (
            <select
              value={moduleFilter}
              onChange={(e) => setModuleFilter(e.target.value)}
              className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-sm"
            >
              <option value="all">All Modules</option>
              <option value="policy">Policy</option>
              <option value="evidence">Evidence</option>
            </select>
          )}
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-sm"
          >
            <option value="all">All Statuses</option>
            <option value="pending">Pending</option>
            <option value="queued">Queued</option>
            <option value="running">Running</option>
            <option value="completed">Completed</option>
            <option value="failed">Failed</option>
            <option value="rejected">Rejected</option>
          </select>
        </div>
      </div>

      <div className="card overflow-x-auto">
        {runsQuery.isLoading ? (
          <div className="flex h-44 items-center justify-center">
            <Loader2 className="h-7 w-7 animate-spin text-[var(--color-base)]" />
          </div>
        ) : runsQuery.isError ? (
          <div className="flex items-center gap-3 text-[var(--color-danger)]">
            <AlertCircle className="h-5 w-5" />
            <p>Failed to load runs.</p>
          </div>
        ) : filteredRuns.length === 0 ? (
          <div className="empty-state py-10">
            <Bot className="h-8 w-8 text-[var(--color-muted)]" />
            <p className="empty-state-title">No runs found</p>
            <p className="empty-state-description">Trigger a reasoning action from Governance to create a run.</p>
          </div>
        ) : (
          <table className="w-full min-w-[960px]">
            <thead className="bg-[var(--color-hover)]">
              <tr>
                <th className="px-3 py-3 text-left text-xs font-semibold uppercase tracking-wider">Session</th>
                <th className="px-3 py-3 text-left text-xs font-semibold uppercase tracking-wider">Module</th>
                <th className="px-3 py-3 text-left text-xs font-semibold uppercase tracking-wider">Intent</th>
                <th className="px-3 py-3 text-left text-xs font-semibold uppercase tracking-wider">Reasoning Type</th>
                <th className="px-3 py-3 text-left text-xs font-semibold uppercase tracking-wider">Risk</th>
                <th className="px-3 py-3 text-left text-xs font-semibold uppercase tracking-wider">Confidence</th>
                <th className="px-3 py-3 text-left text-xs font-semibold uppercase tracking-wider">Status</th>
                <th className="px-3 py-3 text-left text-xs font-semibold uppercase tracking-wider">Created At</th>
                <th className="px-3 py-3 text-left text-xs font-semibold uppercase tracking-wider">Action</th>
              </tr>
            </thead>
            <tbody>
              {filteredRuns.map((run) => (
                <Fragment key={`group-${run.id}`}>
                  <tr
                    key={`row-${run.id}`}
                    className={`border-t border-[var(--color-border)] ${selectedRunId === run.id ? 'bg-blue-50/40' : ''}`}
                  >
                    <td className="px-3 py-3 text-sm font-medium">
                      <div>#{run.session_number ?? '-'}</div>
                      <div className="text-xs font-normal text-[var(--color-muted)]">Run ID: {run.id}</div>
                    </td>
                    <td className="px-3 py-3 text-sm capitalize">{run.module || '-'}</td>
                    <td className="px-3 py-3 text-sm">{formatIntentLabel(run.intent)}</td>
                    <td className="px-3 py-3 text-sm">
                      <span className={`inline-flex rounded-full border px-2 py-0.5 text-xs font-semibold ${getReasoningTypeBadgeClasses(run.intent)}`}>
                        {getReasoningTypeLabel(run.intent)}
                      </span>
                    </td>
                    <td className="px-3 py-3 text-sm capitalize">
                      <span className={`inline-flex rounded-full border px-2 py-0.5 text-xs font-semibold ${getRiskBadgeClasses(run.risk_level)}`}>
                        {run.risk_level || '-'}
                      </span>
                    </td>
                    <td className="px-3 py-3 text-sm font-semibold text-blue-700">{run.confidence != null ? Number(run.confidence).toFixed(1) : '-'}</td>
                    <td className="px-3 py-3 text-sm capitalize">
                      <span className={`inline-flex rounded-full border px-2 py-0.5 text-xs font-semibold ${getStatusBadgeClasses(run.status)}`}>
                        {run.status || '-'}
                      </span>
                    </td>
                    <td className="px-3 py-3 text-sm">{formatDate(run.created_at)}</td>
                    <td className="px-3 py-3 text-sm">
                      <div className="flex items-center gap-2">
                        <button
                          onClick={() => setSelectedRunId(selectedRunId === run.id ? null : run.id)}
                          className="inline-flex items-center gap-1 rounded-lg border border-blue-200 bg-blue-50 px-2.5 py-1.5 text-blue-700 hover:bg-blue-100"
                        >
                          {selectedRunId === run.id ? <ChevronUp className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                          {selectedRunId === run.id ? 'Hide' : 'View'}
                        </button>
                        <button
                          onClick={() => handleDeleteRun(run.id)}
                          disabled={deleteRunMutation.isPending}
                          className="inline-flex items-center gap-1 rounded-lg border border-red-200 bg-red-50 px-2.5 py-1.5 text-red-700 hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-60"
                        >
                          <Trash2 className="h-4 w-4" />
                          Delete
                        </button>
                      </div>
                    </td>
                  </tr>
                  {selectedRunId === run.id && (
                    <tr key={`detail-${run.id}`} className="border-t border-[var(--color-border)] bg-gradient-to-r from-blue-50 to-indigo-50">
                      <td colSpan={9} className="px-3 py-3">
                        {runDetailQuery.isLoading ? (
                          <div className="flex h-24 items-center justify-center rounded-lg border border-blue-200 bg-white">
                            <Loader2 className="h-6 w-6 animate-spin text-[var(--color-base)]" />
                          </div>
                        ) : runDetailQuery.isError ? (
                          <div className="flex items-center gap-3 rounded-lg border border-red-200 bg-red-50 p-3 text-[var(--color-danger)]">
                            <AlertCircle className="h-5 w-5" />
                            <p>Failed to load run detail.</p>
                          </div>
                        ) : (
                          <div className="space-y-4 rounded-lg border border-blue-200 bg-white p-4 shadow-sm">
                            <div className="flex items-center justify-between">
                              <h3 className="text-sm font-semibold text-blue-800">Session Detail #{run.session_number ?? '-'}</h3>
                              <div className="flex items-center gap-2 text-xs text-[var(--color-muted)]">
                                <span>Run ID: {run.id}</span>
                                <ChevronDown className="h-4 w-4 text-blue-700" />
                              </div>
                            </div>

                            {(() => {
                              const detailRun = runDetailQuery.data?.run || run;
                              const failed = String(detailRun?.status || '').toLowerCase() === 'failed';
                              if (!failed) return null;
                              const errMsg = String(detailRun?.error || '').trim();
                              const errType = String(detailRun?.error_type || '').trim();
                              const errChain = String(detailRun?.error_chain || '').trim();
                              const isQuota = /insufficient_quota|quota|429|billing/i.test(errMsg);
                              const isAuth = /401|403|invalid_api_key|incorrect api key/i.test(errMsg);
                              const headline = isQuota
                                ? 'OpenAI quota exhausted — top up the API key to resume reasoning.'
                                : isAuth
                                ? 'OpenAI authentication failed — check the API key.'
                                : 'This run failed during reasoning.';
                              return (
                                <div className="rounded-lg border border-red-200 bg-red-50 p-3">
                                  <div className="flex items-start gap-2">
                                    <AlertCircle className="mt-0.5 h-5 w-5 flex-shrink-0 text-red-600" />
                                    <div className="min-w-0 flex-1">
                                      <p className="text-sm font-semibold text-red-900">Run failed</p>
                                      <p className="mt-1 text-sm text-red-800">{headline}</p>
                                      {errMsg && (
                                        <details className="mt-2">
                                          <summary className="cursor-pointer text-xs font-medium text-red-700 hover:text-red-900">
                                            Error detail
                                          </summary>
                                          <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded border border-red-200 bg-white p-2 text-[11px] text-red-900">
                                            {errType ? `[${errType}] ` : ''}{errMsg}
                                            {errChain ? `\n\n${errChain}` : ''}
                                          </pre>
                                        </details>
                                      )}
                                    </div>
                                  </div>
                                </div>
                              );
                            })()}

                            {(() => {
                              const plan = (runDetailQuery.data?.plans || [])[0] || {};
                              const trace = plan?.trace || {};
                              const intentCategory = getReasoningCategory(plan?.intent || runDetailQuery.data?.run?.intent || run?.intent);
                              const stakeholder = buildStakeholderSummary(plan, runDetailQuery.data?.run || {});
                              const topGaps = extractTopGaps(trace);
                              const displayedReasoningGaps = topGaps;
                              const apiGapMetrics = runDetailQuery.data?.gap_metrics;
                              const gapBreakdown = getGapBreakdown(trace, apiGapMetrics);
                              const totalGapCount = gapBreakdown.actionable;
                              const previewActions = buildRecommendedActionPreview(plan, trace);
                              const frameworkSummaries = Array.isArray(trace?.framework_summaries) ? trace.framework_summaries : [];
                              const retentionConflicts = Array.isArray(trace?.retention_period_conflicts) ? trace.retention_period_conflicts : [];
                              const classificationConflicts = Array.isArray(trace?.classification_conflicts) ? trace.classification_conflicts : [];
                              const approvalConflicts = Array.isArray(trace?.approval_threshold_conflicts) ? trace.approval_threshold_conflicts : [];
                              const nearConflicts = Array.isArray(trace?.near_conflicts) ? trace.near_conflicts : [];
                              const conflictSummary = trace?.conflict_summary || {};
                              const gapTrace = trace?.component_traces?.gap_detect || {};
                              const prioritizedDocuments = Array.isArray(trace?.prioritized_documents) ? trace.prioritized_documents : [];
                              const prioritizeWeights = trace?.weights || {};
                              const priorityBands = trace?.priority_bands || {};
                              const totalConflicts = Number(conflictSummary?.total_conflicts || 0);
                              const topConflictExamples = [
                                ...retentionConflicts.map((item: any) => ({ ...item, conflict_type: 'Retention' })),
                                ...classificationConflicts.map((item: any) => ({ ...item, conflict_type: 'Classification' })),
                                ...approvalConflicts.map((item: any) => ({ ...item, conflict_type: 'Approval Threshold' })),
                              ].slice(0, 3);
                              const highCriticalGaps = (frameworkSummaries.length > 0 ? frameworkSummaries : (Array.isArray(gapTrace?.framework_summaries) ? gapTrace.framework_summaries : [])).reduce(
                                (acc: number, item: any) => acc + Number(item?.high_or_critical_gaps || 0),
                                0,
                              );
                              const coverage = Number(apiGapMetrics?.coverage_percent ?? trace?.compliance_coverage ?? gapTrace?.compliance_coverage ?? 0);
                              const analysisConfidence = Number(apiGapMetrics?.analysis_confidence ?? trace?.analysis_confidence ?? plan?.confidence ?? 0);
                              const confidenceExplanation = getConfidenceExplanation(plan, trace);
                              const whyThisMatters = String(trace?.why_this_matters || '').trim();
                              const scopeMeta = trace?.scope || {};
                              const evidence = trace?.evidence_context || {};
                              const approvalStatus = String(runDetailQuery.data?.run?.approval_status || run?.approval_status || 'not_required');
                              const runStatus = String(runDetailQuery.data?.run?.status || run?.status || '').toLowerCase();
                              const requiredApprovals = Number(plan?.required_approvals || 0);
                              const planActions = Array.isArray(plan?.actions) ? plan.actions : [];
                              const executionLogs = Array.isArray(runDetailQuery.data?.execution_logs) ? runDetailQuery.data.execution_logs : [];
                              const persistedGapRunId = extractLatestGapAnalysisRunIdFromExecutionLogs(executionLogs);
                              const traceDocumentId = Number(trace?.document_id);
                              // Agent UI's local gap-analysis route. (Main GRC's URL is
                              // `/governance/documents/[id]?tab=gap-analysis` but that doesn't
                              // exist in this Next.js app — using it here would 404.)
                              const traceRoute = Number.isFinite(traceDocumentId) && traceDocumentId > 0
                                ? `/gap-analysis/${traceDocumentId}`
                                : null;
                              const executionRoute = traceRoute;
                              const fullGapAnalysisRoute = traceRoute
                                ? `${traceRoute}?runId=${persistedGapRunId || run.id}`
                                : null;
                              const healthStatus = String(trace?.health_status || '').toLowerCase();
                              const analysisErrors = Array.isArray(trace?.analysis_errors) ? trace.analysis_errors : [];
                              const noExecutionActions = planActions.length === 0;
                              const hasAnalysisIssues = analysisErrors.length > 0 || healthStatus === 'degraded' || healthStatus === 'not_ready';
                              const showNoActionSuccess = intentCategory === 'gap' && noExecutionActions && !hasAnalysisIssues;
                              const showNoActionWarning = noExecutionActions && hasAnalysisIssues;
                              const actionApprovalRequired = planActions.some((action: any) => !!action?.requires_approval);
                              const approvalNeeded = requiredApprovals > 0 || actionApprovalRequired || String(plan?.risk_level || '').toLowerCase() === 'high';
                              const approvalRoute = String(plan?.risk_level || '').toLowerCase() === 'high'
                                ? 'High Risk Mandatory Approval'
                                : approvalNeeded
                                  ? 'Medium Risk Review'
                                  : 'No Approval Required';
                              // Auto-approved low-risk runs have approval_status='auto'
                              // and don't need a human Approve click — they're ready to execute.
                              const approvalGranted = approvalStatus === 'approved' || approvalStatus === 'not_required' || approvalStatus === 'auto';
                              const hasExecutionLogs = executionLogs.length > 0;
                              // Run is "already executed" only when execution_logs are present or
                              // status explicitly says "executed". `status === 'completed'` only
                              // means reasoning finished — execution is a separate phase.
                              const alreadyExecuted = hasExecutionLogs || runStatus === 'executed' || runStatus.startsWith('executed');
                              const rejected = approvalStatus === 'rejected';
                              // Strict gate: Execute Run is only allowed after the run has been
                              // approved (or auto-approved for low-risk). Pending runs must go
                              // through the Pending Approvals page first.
                              const canExecuteThisRun = canExecutePlans && approvalGranted && !alreadyExecuted && !rejected && !noExecutionActions;

                              let executeBlockedReason = '';
                              if (!canExecutePlans) {
                                executeBlockedReason = 'You do not have execution permission for agent plans.';
                              } else if (rejected) {
                                executeBlockedReason = 'This run was rejected and cannot be executed.';
                              } else if (!approvalGranted) {
                                executeBlockedReason = 'Approve this run first from Pending Approvals.';
                              } else if (alreadyExecuted) {
                                executeBlockedReason = 'This run has already been executed.';
                              } else if (noExecutionActions) {
                                executeBlockedReason = hasAnalysisIssues
                                  ? 'This run has no executable actions because analysis needs additional input or a retry.'
                                  : 'No remediation actions were generated because no actionable gaps were detected.';
                              }

                              return (
                                <>
                                  <div>
                                    <div className="space-y-4">
                                  <RunContextCards run={runDetailQuery.data?.run || run} trace={trace} />
                                  {/* Slim execution-done banner with CTA into rich gap analysis page.
                                      The verbose step-by-step ExecutionResultsPanel is kept available
                                      via the "Step details" disclosure for power-users only. */}
                                  {hasExecutionLogs && (() => {
                                    const docId = Number(
                                      runDetailQuery.data?.run?.payload?.document_id
                                      ?? run?.payload?.document_id
                                      ?? runDetailQuery.data?.run?.trace?.document_id
                                      ?? 0,
                                    );
                                    const completedCount = executionLogs.filter((l: any) => String(l?.status || '').toLowerCase() === 'completed').length;
                                    const failedCount = executionLogs.filter((l: any) => String(l?.status || '').toLowerCase() === 'failed').length;
                                    return (
                                      <div className="rounded-lg border border-emerald-200 bg-emerald-50/40 p-3">
                                        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                                          <div className="flex items-center gap-2">
                                            <CheckCircle2Icon />
                                            <div>
                                              <p className="text-sm font-semibold text-emerald-900">Execution complete</p>
                                              <p className="text-xs text-slate-700">
                                                {completedCount} of {executionLogs.length} action(s) completed
                                                {failedCount > 0 ? ` · ${failedCount} failed` : ''}
                                                {' · '}
                                                Findings persisted to Main GRC.
                                              </p>
                                            </div>
                                          </div>
                                          <div className="flex items-center gap-2">
                                            {docId > 0 && (
                                              <Link
                                                href={`/gap-analysis/${docId}?runId=${run.id}`}
                                                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700"
                                              >
                                                <Sparkles className="h-3.5 w-3.5" />
                                                Open Gap Analysis
                                              </Link>
                                            )}
                                          </div>
                                        </div>
                                        <details className="mt-2">
                                          <summary className="cursor-pointer text-[11px] font-medium text-emerald-800 hover:text-emerald-900">
                                            Step details ({executionLogs.length})
                                          </summary>
                                          <div className="mt-2">
                                            <ExecutionResultsPanel logs={executionLogs} run={runDetailQuery.data?.run || run} />
                                          </div>
                                        </details>
                                      </div>
                                    );
                                  })()}
                                  <div className="rounded-lg border border-blue-100 bg-blue-50/40 p-3">
                                    <div className="flex items-center gap-2">
                                      <Sparkles className="h-4 w-4 text-blue-700" />
                                      <p className="text-sm font-semibold text-blue-900">Executive Summary</p>
                                    </div>
                                    <p className="mt-1 text-sm text-slate-800">{stakeholder.title}</p>
                                    <p className="mt-2 text-sm text-slate-700">{confidenceExplanation}</p>
                                    {whyThisMatters && <p className="mt-2 text-sm text-slate-700">{whyThisMatters}</p>}
                                    <p className="mt-2 text-sm font-medium text-slate-800">Priority: {stakeholder.recommendation}</p>
                                  </div>

                                  {/* Inline Run Controls */}
                                  <div className="flex flex-wrap items-center gap-3 rounded-lg border border-[var(--color-border)] bg-white p-3">
                                    <div className="flex items-center gap-2 text-xs">
                                      <span className="text-[var(--color-muted)]">Status:</span>
                                      <span className={`rounded-full px-2 py-0.5 font-medium ${approvalStatus === 'approved' || approvalStatus === 'not_required' ? 'bg-emerald-100 text-emerald-800' : approvalStatus === 'rejected' ? 'bg-red-100 text-red-800' : 'bg-amber-100 text-amber-800'}`}>{approvalStatus.replace('_', ' ')}</span>
                                    </div>
                                    <div className="flex items-center gap-2 text-xs">
                                      <span className="text-[var(--color-muted)]">Route:</span>
                                      <span className="font-medium">{approvalRoute}</span>
                                    </div>
                                    <div className="flex items-center gap-2 ml-auto">
                                      {!embedded && fullGapAnalysisRoute && (
                                        <Link href={fullGapAnalysisRoute} className="btn-secondary btn-sm text-xs">Gap Analysis</Link>
                                      )}
                                      {/* Single "Approval" CTA — routes to the *agent-specific*
                                          approvals page (PolicyAgent runs go to /policy-agent/approvals,
                                          evidence + framework runs go to /comply-agent/approvals).
                                          The mixed /pending-approvals route is gone. */}
                                      {approvalStatus === 'pending' && (
                                        <Link
                                          href={(() => {
                                            const here = typeof window !== 'undefined'
                                              ? `${window.location.pathname}${window.location.search || ''}`
                                              : '';
                                            const here_with_run = (() => {
                                              if (!here) return `/?runId=${run.id}`;
                                              const sep = here.includes('?') ? '&' : '?';
                                              return here.includes('runId=') ? here : `${here}${sep}runId=${run.id}`;
                                            })();
                                            const mod = String(run?.module || '').toLowerCase();
                                            const approvalRoute = mod === 'policy'
                                              ? '/policy-agent/approvals'
                                              : (mod === 'evidence' || mod === 'framework')
                                                ? '/comply-agent/approvals'
                                                : '/policy-agent/approvals';
                                            return `${approvalRoute}?return_to=${encodeURIComponent(here_with_run)}&runId=${run.id}`;
                                          })()}
                                          className="inline-flex items-center gap-1 rounded-lg border border-amber-400 bg-amber-50 px-2.5 py-1.5 text-xs font-semibold text-amber-800 hover:bg-amber-100"
                                        >
                                          Approval needed →
                                        </Link>
                                      )}
                                      {!noExecutionActions && (
                                        <button
                                          onClick={() => {
                                            const docId = Number(run?.payload?.document_id || runDetailQuery.data?.run?.payload?.document_id || 0) || null;
                                            executeOrchestrator.run({
                                              runId: Number(run.id),
                                              documentId: docId || undefined,
                                              autoApprove: false,
                                              comments: 'execute via session detail',
                                            });
                                          }}
                                          disabled={!canExecuteThisRun || executeOrchestrator.open}
                                          className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-50"
                                          title={executeBlockedReason || undefined}
                                        >
                                          {executeOrchestrator.open ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                                          Execute Run
                                        </button>
                                      )}
                                    </div>
                                    {executeBlockedReason && <p className="w-full text-xs text-[var(--color-muted)]">{executeBlockedReason}</p>}
                                  </div>

                                  {(intentCategory === 'conflict' || intentCategory === 'prioritize') && (
                                    <div className="rounded-lg border border-[var(--color-border)] bg-white p-3">
                                      <p className="text-sm font-semibold">Scope and Model</p>
                                      <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
                                        <div className="rounded border border-[var(--color-border)] bg-[var(--color-surface)] p-2">
                                          <p className="text-xs text-[var(--color-muted)]">Analysis Dimension</p>
                                          <p className="mt-1 text-xs font-medium">{String(scopeMeta?.analysis_dimension || 'N/A').replace(/_/g, ' ')}</p>
                                        </div>
                                        <div className="rounded border border-[var(--color-border)] bg-[var(--color-surface)] p-2">
                                          <p className="text-xs text-[var(--color-muted)]">Relationship Model</p>
                                          <p className="mt-1 text-xs font-medium">{String(scopeMeta?.relationship_model || 'N/A').replace(/_/g, ' ')}</p>
                                        </div>
                                        <div className="rounded border border-[var(--color-border)] bg-[var(--color-surface)] p-2">
                                          <p className="text-xs text-[var(--color-muted)]">Scope Mode</p>
                                          <p className="mt-1 text-xs font-medium">{String(scopeMeta?.scope_mode || 'N/A').replace(/_/g, ' ')}</p>
                                        </div>
                                        <div className="rounded border border-[var(--color-border)] bg-[var(--color-surface)] p-2">
                                          <p className="text-xs text-[var(--color-muted)]">Scope Type</p>
                                          <p className="mt-1 text-xs font-medium">{String(scopeMeta?.scope_type || 'N/A').replace(/_/g, ' ')}</p>
                                        </div>
                                      </div>
                                    </div>
                                  )}

                                  {(intentCategory === 'gap' || intentCategory === 'full') && (
                                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-6">
                                      <div className="rounded-lg border border-[var(--color-border)] bg-white p-2.5">
                                        <p className="text-xs text-[var(--color-muted)]">Risk</p>
                                        <p className="mt-1 text-sm font-semibold capitalize">{plan?.risk_level || '-'}</p>
                                      </div>
                                      <div className="rounded-lg border border-[var(--color-border)] bg-white p-2.5">
                                        <p className="text-xs text-[var(--color-muted)]">Coverage</p>
                                        <p className="mt-1 text-sm font-semibold">{Number.isFinite(coverage) ? `${coverage.toFixed(1)}%` : '-'}</p>
                                      </div>
                                      <div className="rounded-lg border border-[var(--color-border)] bg-white p-2.5">
                                        <p className="text-xs text-[var(--color-muted)]">Analysis Confidence</p>
                                        <p className="mt-1 text-sm font-semibold">{Number.isFinite(analysisConfidence) ? `${analysisConfidence.toFixed(1)}/100` : '-'}</p>
                                      </div>
                                      <div className="rounded-lg border border-[var(--color-border)] bg-white p-2.5">
                                        <p className="text-xs text-[var(--color-muted)]">Actionable Gaps (Exact)</p>
                                        <p className="mt-1 text-sm font-semibold">{totalGapCount}</p>
                                      </div>
                                      <div className="rounded-lg border border-[var(--color-border)] bg-white p-2.5">
                                        <p className="text-xs text-[var(--color-muted)]">Controls Analyzed</p>
                                        <p className="mt-1 text-sm font-semibold">{gapBreakdown.controlsAnalyzed}</p>
                                      </div>
                                      <div className="rounded-lg border border-[var(--color-border)] bg-white p-2.5">
                                        <p className="text-xs text-[var(--color-muted)]">Not Applicable</p>
                                        <p className="mt-1 text-sm font-semibold">{gapBreakdown.notApplicable}</p>
                                      </div>
                                    </div>
                                  )}

                                  {showNoActionSuccess && (
                                    <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-3">
                                      <p className="text-sm font-semibold text-emerald-900">Policy assessed: no compliance gaps identified</p>
                                      <p className="mt-1 text-xs text-emerald-800">
                                        This run produced no execution actions because the policy is aligned for the analyzed scope.
                                      </p>
                                      {traceDocumentId > 0 && (
                                        <div className="mt-2">
                                          <a
                                            href={`https://demo.compliverse.ai/governance/documents/${traceDocumentId}`}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className="btn-secondary btn-sm"
                                          >
                                            Open Source Document
                                          </a>
                                        </div>
                                      )}
                                    </div>
                                  )}

                                  {showNoActionWarning && (
                                    <div className="rounded-lg border border-amber-200 bg-amber-50 p-3">
                                      <p className="text-sm font-semibold text-amber-900">No executable actions generated</p>
                                      <p className="mt-1 text-xs text-amber-800">
                                        Analysis returned warnings or insufficient context. Review trace details and retry with better scope/data.
                                      </p>
                                    </div>
                                  )}

                                  {intentCategory === 'conflict' && (
                                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-4">
                                      <div className="rounded-lg border border-[var(--color-border)] bg-white p-2.5">
                                        <p className="text-xs text-[var(--color-muted)]">Risk</p>
                                        <p className="mt-1 text-sm font-semibold capitalize">{plan?.risk_level || '-'}</p>
                                      </div>
                                      <div className="rounded-lg border border-[var(--color-border)] bg-white p-2.5">
                                        <p className="text-xs text-[var(--color-muted)]">Total Conflicts</p>
                                        <p className="mt-1 text-sm font-semibold">{Number(conflictSummary?.total_conflicts || 0)}</p>
                                      </div>
                                      <div className="rounded-lg border border-[var(--color-border)] bg-white p-2.5">
                                        <p className="text-xs text-[var(--color-muted)]">High Conflicts</p>
                                        <p className="mt-1 text-sm font-semibold">{Number(conflictSummary?.high_conflicts || 0)}</p>
                                      </div>
                                      <div className="rounded-lg border border-[var(--color-border)] bg-white p-2.5">
                                        <p className="text-xs text-[var(--color-muted)]">Statements Analyzed</p>
                                        <p className="mt-1 text-sm font-semibold">{Number(trace?.statements_analyzed || 0)}</p>
                                      </div>
                                    </div>
                                  )}

                                  {intentCategory === 'prioritize' && (
                                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-4">
                                      <div className="rounded-lg border border-[var(--color-border)] bg-white p-2.5">
                                        <p className="text-xs text-[var(--color-muted)]">Risk</p>
                                        <p className="mt-1 text-sm font-semibold capitalize">{plan?.risk_level || '-'}</p>
                                      </div>
                                      <div className="rounded-lg border border-[var(--color-border)] bg-white p-2.5">
                                        <p className="text-xs text-[var(--color-muted)]">Documents Evaluated</p>
                                        <p className="mt-1 text-sm font-semibold">{Number(trace?.documents_evaluated || 0)}</p>
                                      </div>
                                      <div className="rounded-lg border border-[var(--color-border)] bg-white p-2.5">
                                        <p className="text-xs text-[var(--color-muted)]">Top Priority Score</p>
                                        <p className="mt-1 text-sm font-semibold">{Number(trace?.top_priority_score || 0).toFixed(1)}</p>
                                      </div>
                                      <div className="rounded-lg border border-[var(--color-border)] bg-white p-2.5">
                                        <p className="text-xs text-[var(--color-muted)]">Average Priority Score</p>
                                        <p className="mt-1 text-sm font-semibold">{Number(trace?.average_priority_score || 0).toFixed(1)}</p>
                                      </div>
                                    </div>
                                  )}

                                  {intentCategory !== 'gap' && intentCategory !== 'full' && intentCategory !== 'conflict' && intentCategory !== 'prioritize' && (
                                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                                      <div className="rounded-lg border border-[var(--color-border)] bg-white p-2.5">
                                        <p className="text-xs text-[var(--color-muted)]">Risk</p>
                                        <p className="mt-1 text-sm font-semibold capitalize">{plan?.risk_level || '-'}</p>
                                      </div>
                                      <div className="rounded-lg border border-[var(--color-border)] bg-white p-2.5">
                                        <p className="text-xs text-[var(--color-muted)]">Analysis Confidence</p>
                                        <p className="mt-1 text-sm font-semibold">{Number.isFinite(analysisConfidence) ? `${analysisConfidence.toFixed(1)}/100` : '-'}</p>
                                      </div>
                                      <div className="rounded-lg border border-[var(--color-border)] bg-white p-2.5">
                                        <p className="text-xs text-[var(--color-muted)]">Actions Proposed</p>
                                        <p className="mt-1 text-sm font-semibold">{previewActions.length}</p>
                                      </div>
                                    </div>
                                  )}

                                  <div className="rounded-lg border border-[var(--color-border)] p-3">
                                    <p className="text-sm font-semibold">Planned Action Steps ({planActions.length})</p>
                                    <p className="mt-1 text-xs text-[var(--color-muted)]">
                                      Auto = runs automatically after approval rules are satisfied. Approval Required = a human must approve before that step can run.
                                    </p>
                                    {planActions.length === 0 ? (
                                      <p className="mt-2 text-sm text-[var(--color-muted)]">No actionable execution steps were generated for this run.</p>
                                    ) : (
                                      <div className="mt-2 max-h-[30rem] space-y-2 overflow-y-auto pr-1">
                                        {planActions.map((action: any, index: number) => (
                                          <div key={`planned-step-${index}`} className="rounded border border-[var(--color-border)] bg-white p-2.5">
                                            <div className="flex items-center justify-between gap-2">
                                              <p className="text-sm font-semibold text-slate-900">{formatActionName(action?.action_name)}</p>
                                              <span className={`inline-flex rounded-full border px-2 py-0.5 text-xs font-semibold ${action?.requires_approval ? 'bg-amber-100 text-amber-800 border-amber-200' : 'bg-emerald-100 text-emerald-800 border-emerald-200'}`}>
                                                {action?.requires_approval ? 'Approval Required' : 'Auto'}
                                              </span>
                                            </div>
                                            <ul className="mt-2 list-disc pl-5 text-xs text-[var(--color-muted)]">
                                              {buildActionParameterLines(action?.parameters || {}).map((line, lineIdx) => (
                                                <li key={`planned-step-line-${index}-${lineIdx}`}>{line}</li>
                                              ))}
                                            </ul>
                                          </div>
                                        ))}
                                      </div>
                                    )}
                                  </div>

                                  {executionLogs.length > 0 && (
                                    <div className="rounded-lg border border-[var(--color-border)] p-3">
                                      <p className="text-sm font-semibold">Execution Steps and Results ({executionLogs.length})</p>
                                      <div className="mt-2 max-h-[30rem] space-y-2 overflow-y-auto pr-1">
                                        {executionLogs.map((log: any, logIdx: number) => (
                                          <div key={`exec-log-${log?.id || logIdx}`} className="rounded border border-[var(--color-border)] bg-white p-2.5">
                                            <div className="flex items-center justify-between gap-2">
                                              <p className="text-sm font-semibold text-slate-900">{formatActionName(log?.action_name)}</p>
                                              <span className={`inline-flex rounded-full border px-2 py-0.5 text-xs font-semibold ${getStatusBadgeClasses(log?.result_status || 'pending')}`}>
                                                {String(log?.result_status || 'pending')}
                                              </span>
                                            </div>
                                            {log?.result_message && <p className="mt-1 text-xs text-slate-700">{String(log.result_message)}</p>}
                                            <p className="mt-1 text-[11px] text-[var(--color-muted)]">{formatDate(log?.created_at || log?.executed_at)}</p>
                                          </div>
                                        ))}
                                      </div>
                                    </div>
                                  )}

                                  {(intentCategory === 'gap' || intentCategory === 'full') && (
                                    <div className="rounded-lg border border-[var(--color-border)] p-3">
                                      <p className="text-sm font-semibold">Actionable Gaps &amp; Recommendations ({displayedReasoningGaps.length} of {totalGapCount})</p>
                                      <p className="mt-1 text-xs text-[var(--color-muted)]">All gaps with their specific recommendation and fix plan. Scroll to see more. Click Execute Run to persist all findings.</p>
                                      {displayedReasoningGaps.length === 0 ? (
                                        <p className="mt-2 text-sm text-[var(--color-muted)]">No priority gaps were returned for this run.</p>
                                      ) : (
                                        <div className="mt-2 max-h-[40rem] space-y-2 overflow-y-auto pr-1">
                                          {displayedReasoningGaps.map((gap: any, gapIndex: number) => {
                                            const recText = safeStr(gap?.remediation_recommendation)
                                              || safeStr(gap?.fix_plan_template?.change_instruction)
                                              || safeStr(gap?.missing_requirement)
                                              || safeStr(gap?.ai_reasoning)
                                              || '';
                                            const fixText = safeStr(gap?.fix_plan_template?.summary)
                                              || safeStr(gap?.fix_plan_template?.change_instruction)
                                              || '';
                                            return (
                                              <div key={`${gap?.clause_reference || 'gap'}-${gapIndex}`} className="rounded border border-[var(--color-border)] bg-white p-2.5">
                                                <div className="flex items-center justify-between gap-2">
                                                  <p className="text-sm font-medium">
                                                    {gap?.framework_name || 'Framework'} - {gap?.clause_reference || 'Unknown clause'}
                                                  </p>
                                                  <span className={`inline-flex rounded-full border px-2 py-0.5 text-xs font-semibold ${getGapSeverityClasses(gap?.risk_severity)}`}>
                                                    {String(gap?.risk_severity || 'medium')}
                                                  </span>
                                                </div>
                                                <p className="mt-1 text-xs text-[var(--color-muted)]">{gap?.clause_title || 'No clause title provided.'}</p>
                                                {recText && (
                                                  <div className="mt-2 rounded bg-blue-50 border border-blue-200 p-2">
                                                    <p className="text-[11px] font-semibold text-blue-800 uppercase tracking-wider mb-0.5">Recommendation</p>
                                                    <p className="text-xs text-blue-900">{recText}</p>
                                                  </div>
                                                )}
                                                {fixText && (
                                                  <div className="mt-1.5 rounded bg-emerald-50 border border-emerald-200 p-2">
                                                    <p className="text-[11px] font-semibold text-emerald-800 uppercase tracking-wider mb-0.5">How to Fix</p>
                                                    <p className="text-xs text-emerald-900">{fixText}</p>
                                                  </div>
                                                )}
                                              </div>
                                            );
                                          })}
                                        </div>
                                      )}
                                    </div>
                                  )}

                                  {/* ComplyAgent: Evidence Link Suggestions */}
                                  {intentCategory === 'evidence_link' && (() => {
                                    const suggestedLinks = Array.isArray(plan?.actions) ? plan.actions.filter((a: any) => String(a?.action_name || '').includes('link_control')) : [];
                                    const traceData = trace || {};
                                    return (
                                      <div className="rounded-lg border border-[var(--color-border)] p-3">
                                        <p className="text-sm font-semibold">Evidence Link Suggestions ({suggestedLinks.length})</p>
                                        <p className="mt-1 text-xs text-[var(--color-muted)]">Evidence: {safeStr(traceData.evidence_name) || `#${traceData.evidence_id}`} | AI suggests linking to these controls.</p>
                                        {traceData.assessment_scores && (
                                          <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
                                            {Object.entries(traceData.assessment_scores).map(([key, val]: [string, any]) => (
                                              <div key={key} className="rounded border border-[var(--color-border)] bg-white p-2 text-center">
                                                <p className="text-xs text-[var(--color-muted)] capitalize">{key.replace(/_/g, ' ')}</p>
                                                <p className="text-lg font-bold">{val ?? '—'}</p>
                                              </div>
                                            ))}
                                          </div>
                                        )}
                                        {suggestedLinks.length > 0 && (
                                          <div className="mt-3 overflow-x-auto">
                                            <table className="w-full text-xs">
                                              <thead><tr className="border-b border-[var(--color-border)] text-left text-[var(--color-muted)]">
                                                <th className="py-2 pr-3">Framework</th><th className="py-2 pr-3">Control</th><th className="py-2 pr-3">Confidence</th><th className="py-2 pr-3">Match</th><th className="py-2">Rationale</th>
                                              </tr></thead>
                                              <tbody>
                                                {suggestedLinks.map((action: any, i: number) => {
                                                  const p = action?.parameters || {};
                                                  return (
                                                    <tr key={i} className="border-b border-[var(--color-border)]">
                                                      <td className="py-2 pr-3 font-medium">{safeStr(p.framework_name)}</td>
                                                      <td className="py-2 pr-3 font-mono">{safeStr(p.control_id)}</td>
                                                      <td className="py-2 pr-3"><span className={`rounded-full px-2 py-0.5 ${Number(p.confidence || 0) >= 80 ? 'bg-green-100 text-green-800' : 'bg-amber-100 text-amber-800'}`}>{p.confidence || 0}%</span></td>
                                                      <td className="py-2 pr-3 capitalize">{safeStr(p.match_type)}</td>
                                                      <td className="py-2 text-[var(--color-muted)] max-w-[300px] truncate">{safeStr(p.matching_rationale)}</td>
                                                    </tr>
                                                  );
                                                })}
                                              </tbody>
                                            </table>
                                          </div>
                                        )}
                                      </div>
                                    );
                                  })()}

                                  {/* ComplyAgent (new dispatcher shape): render
                                      framework_links + policy_links + uncovered_controls
                                      + control_status when present in the run trace. The
                                      old "evidence_coverage" block below handles legacy
                                      evidence_coverage_analyze runs from main GRC. */}
                                  {(() => {
                                    const fwLinks = Array.isArray(trace?.framework_links) ? trace.framework_links : [];
                                    const polLinks = Array.isArray(trace?.policy_links) ? trace.policy_links : [];
                                    const uncov = Array.isArray(trace?.uncovered_controls) ? trace.uncovered_controls : [];
                                    const ctrlStatus = Array.isArray(trace?.control_status) ? trace.control_status : [];
                                    if (!fwLinks.length && !polLinks.length && !uncov.length && !ctrlStatus.length) return null;
                                    return (
                                      <div className="space-y-3">
                                        {/* Stat strip — shows the agent's link/gap counts at a glance */}
                                        <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
                                          <div className="rounded-lg border border-emerald-200 bg-emerald-50/40 p-2">
                                            <p className="text-[10px] font-semibold uppercase tracking-wider text-emerald-700">Framework links</p>
                                            <p className="mt-0.5 text-lg font-semibold text-emerald-900">{fwLinks.length}</p>
                                          </div>
                                          <div className="rounded-lg border border-blue-200 bg-blue-50/40 p-2">
                                            <p className="text-[10px] font-semibold uppercase tracking-wider text-blue-700">Policy links</p>
                                            <p className="mt-0.5 text-lg font-semibold text-blue-900">{polLinks.length}</p>
                                          </div>
                                          <div className="rounded-lg border border-amber-200 bg-amber-50/40 p-2">
                                            <p className="text-[10px] font-semibold uppercase tracking-wider text-amber-700">Coverage gaps</p>
                                            <p className="mt-0.5 text-lg font-semibold text-amber-900">{uncov.length}</p>
                                          </div>
                                          <div className="rounded-lg border border-slate-200 bg-slate-50/40 p-2">
                                            <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-700">Controls scanned</p>
                                            <p className="mt-0.5 text-lg font-semibold text-slate-900">{ctrlStatus.length || (fwLinks.length + uncov.length)}</p>
                                          </div>
                                        </div>

                                        {/* Linked framework controls — full per-row detail */}
                                        {fwLinks.length > 0 && (
                                          <div className="rounded-lg border border-emerald-200 bg-emerald-50/30 p-3">
                                            <p className="text-xs font-semibold uppercase tracking-wider text-emerald-700">
                                              Linked framework controls ({fwLinks.length})
                                            </p>
                                            <p className="mt-0.5 text-[11px] text-slate-600">
                                              These controls are what THIS evidence covers. Each row shows the AI's confidence and rationale.
                                            </p>
                                            <div className="mt-2 max-h-[28rem] space-y-1.5 overflow-y-auto pr-1">
                                              {fwLinks.map((link: any, i: number) => {
                                                const conf = Number(link.confidence || 0);
                                                const confPct = conf > 0 ? (conf <= 1 ? Math.round(conf * 100) : Math.round(conf)) : null;
                                                return (
                                                  <details key={i} className="rounded border border-emerald-100 bg-white px-2 py-1.5 text-xs">
                                                    <summary className="flex items-start justify-between gap-2 cursor-pointer">
                                                      <div className="min-w-0 flex-1">
                                                        <p className="font-mono text-[11px] font-semibold text-emerald-800">
                                                          {link.framework_name || `Framework ${link.framework_id || ''}`} · {link.clause_ref || link.control_id || '?'}
                                                        </p>
                                                        {(link.title || link.clause_title) && (
                                                          <p className="text-gray-900">{link.title || link.clause_title}</p>
                                                        )}
                                                      </div>
                                                      {confPct != null && (
                                                        <span className={`flex-shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                                                          confPct >= 80 ? 'bg-emerald-100 text-emerald-800'
                                                          : confPct >= 50 ? 'bg-amber-100 text-amber-800'
                                                          : 'bg-gray-100 text-gray-700'
                                                        }`}>{confPct}%</span>
                                                      )}
                                                    </summary>
                                                    {(link.rationale || link.gap_description || link.recommendation) && (
                                                      <div className="mt-1.5 space-y-1 border-t border-emerald-100 pt-1.5 text-[11px] text-slate-700">
                                                        {link.rationale && <p><strong>Why this matches:</strong> {link.rationale}</p>}
                                                        {link.gap_description && link.gap_description !== link.rationale && <p><strong>Gap notes:</strong> {link.gap_description}</p>}
                                                        {link.recommendation && <p><strong>Recommendation:</strong> {link.recommendation}</p>}
                                                      </div>
                                                    )}
                                                  </details>
                                                );
                                              })}
                                            </div>
                                          </div>
                                        )}

                                        {/* Linked policy / document statements */}
                                        {polLinks.length > 0 && (
                                          <div className="rounded-lg border border-blue-200 bg-blue-50/30 p-3">
                                            <p className="text-xs font-semibold uppercase tracking-wider text-blue-700">
                                              Linked policy statements ({polLinks.length})
                                            </p>
                                            <p className="mt-0.5 text-[11px] text-slate-600">
                                              Policy / document sections this evidence aligns with.
                                            </p>
                                            <div className="mt-2 max-h-[28rem] space-y-1.5 overflow-y-auto pr-1">
                                              {polLinks.map((link: any, i: number) => {
                                                const conf = Number(link.confidence || 0);
                                                const confPct = conf > 0 ? (conf <= 1 ? Math.round(conf * 100) : Math.round(conf)) : null;
                                                return (
                                                  <details key={i} className="rounded border border-blue-100 bg-white px-2 py-1.5 text-xs">
                                                    <summary className="flex items-start justify-between gap-2 cursor-pointer">
                                                      <div className="min-w-0 flex-1">
                                                        <p className="font-medium text-gray-900">{link.document_title || `Document ${link.document_id || ''}`}</p>
                                                        {link.statement_ref && <p className="font-mono text-[11px] text-blue-800">§{link.statement_ref}</p>}
                                                      </div>
                                                      {confPct != null && (
                                                        <span className="flex-shrink-0 rounded-full bg-blue-100 px-2 py-0.5 text-[10px] font-semibold text-blue-800">{confPct}%</span>
                                                      )}
                                                    </summary>
                                                    {(link.matched_text || link.title) && (
                                                      <div className="mt-1.5 space-y-1 border-t border-blue-100 pt-1.5 text-[11px] text-slate-700">
                                                        {link.title && <p><strong>Statement title:</strong> {link.title}</p>}
                                                        {link.matched_text && <p>"{link.matched_text}"</p>}
                                                      </div>
                                                    )}
                                                  </details>
                                                );
                                              })}
                                            </div>
                                          </div>
                                        )}

                                        {/* Coverage gaps — controls flagged as not_addressed */}
                                        {uncov.length > 0 && (
                                          <div className="rounded-lg border border-amber-200 bg-amber-50/30 p-3">
                                            <p className="text-xs font-semibold uppercase tracking-wider text-amber-700">
                                              Coverage gaps ({uncov.length})
                                            </p>
                                            <p className="mt-0.5 text-[11px] text-slate-600">
                                              Controls that the AI judged in-scope but NOT covered by THIS evidence. Worth uploading additional artifacts or running another evidence linking pass.
                                            </p>
                                            <div className="mt-2 max-h-[20rem] space-y-1.5 overflow-y-auto pr-1">
                                              {uncov.map((m: any, i: number) => (
                                                <div key={i} className="rounded border border-amber-100 bg-white px-2 py-1.5 text-xs">
                                                  <p className="font-mono text-[11px] font-semibold text-amber-900">
                                                    {m.framework_name || `Framework ${m.framework_id || ''}`} · {m.clause_ref || m.control_id || '?'}
                                                  </p>
                                                  {(m.title || m.clause_title) && (
                                                    <p className="text-gray-900">{m.title || m.clause_title}</p>
                                                  )}
                                                  {m.evidence_required && <p className="mt-0.5 text-slate-700">Needs: <span className="font-medium">{m.evidence_required}</span></p>}
                                                </div>
                                              ))}
                                            </div>
                                          </div>
                                        )}

                                        {/* Per-control coverage table (for framework_evidence_gap runs) */}
                                        {ctrlStatus.length > 0 && (
                                          <div className="rounded-lg border border-emerald-200 bg-white p-3">
                                            <p className="text-xs font-semibold uppercase tracking-wider text-emerald-700">
                                              Control coverage ({ctrlStatus.length})
                                            </p>
                                            <div className="mt-2 max-h-[28rem] overflow-y-auto">
                                              <table className="w-full text-xs">
                                                <thead>
                                                  <tr className="border-b border-gray-200">
                                                    <th className="px-2 py-1 text-left text-[10px] uppercase text-gray-600">Status</th>
                                                    <th className="px-2 py-1 text-left text-[10px] uppercase text-gray-600">Control</th>
                                                    <th className="px-2 py-1 text-left text-[10px] uppercase text-gray-600">Title</th>
                                                    <th className="px-2 py-1 text-left text-[10px] uppercase text-gray-600">Evidence / required</th>
                                                  </tr>
                                                </thead>
                                                <tbody className="divide-y divide-gray-100">
                                                  {ctrlStatus.map((s: any, i: number) => (
                                                    <tr key={i}>
                                                      <td className="px-2 py-1 align-top">
                                                        {s?.covered ? <span className="text-emerald-600">✓</span> : <span className="text-amber-600">✗</span>}
                                                      </td>
                                                      <td className="px-2 py-1 align-top font-mono text-[10px]">{s?.clause_ref || s?.control_id || '?'}</td>
                                                      <td className="px-2 py-1 align-top text-gray-800">{s?.title || s?.clause_title || ''}</td>
                                                      <td className="px-2 py-1 align-top text-gray-700">
                                                        {s?.covered
                                                          ? (Array.isArray(s?.evidence_ids) && s.evidence_ids.length > 0
                                                            ? `Linked: ${s.evidence_ids.slice(0, 3).map((e: number) => `#${e}`).join(', ')}`
                                                            : 'Covered')
                                                          : (s?.evidence_required || '—')}
                                                      </td>
                                                    </tr>
                                                  ))}
                                                </tbody>
                                              </table>
                                            </div>
                                          </div>
                                        )}
                                      </div>
                                    );
                                  })()}

                                  {/* ComplyAgent: Evidence Coverage */}
                                  {intentCategory === 'evidence_coverage' && (() => {
                                    const traceData = trace || {};
                                    const fwResults = Array.isArray(traceData.framework_results) ? traceData.framework_results : [];
                                    return (
                                      <div className="rounded-lg border border-[var(--color-border)] p-3">
                                        <p className="text-sm font-semibold">Evidence Coverage Analysis</p>
                                        <p className="mt-1 text-xs text-[var(--color-muted)]">{traceData.frameworks_analyzed || 0} frameworks | Coverage: {traceData.overall_coverage_percentage || 0}%</p>
                                        <div className="mt-3 space-y-3">
                                          {fwResults.map((fw: any, i: number) => (
                                            <div key={i}>
                                              <div className="flex items-center justify-between mb-1">
                                                <span className="text-sm font-medium">{safeStr(fw.framework_name)}</span>
                                                <span className={`text-sm font-bold ${fw.coverage_percentage >= 60 ? 'text-green-600' : 'text-red-600'}`}>{fw.coverage_percentage}%</span>
                                              </div>
                                              <div className="h-2 rounded-full bg-gray-100 overflow-hidden">
                                                <div className={`h-full rounded-full ${fw.coverage_percentage >= 60 ? 'bg-green-500' : 'bg-red-500'}`} style={{width: `${Math.max(fw.coverage_percentage, 1)}%`}} />
                                              </div>
                                              <p className="mt-0.5 text-xs text-[var(--color-muted)]">{fw.covered_controls}/{fw.total_controls} covered</p>
                                            </div>
                                          ))}
                                        </div>
                                      </div>
                                    );
                                  })()}

                                  {/* ComplyAgent: Framework Evidence Gap */}
                                  {intentCategory === 'framework_gap' && (() => {
                                    const traceData = trace || {};
                                    const controlStatus = Array.isArray(traceData.control_status) ? traceData.control_status : [];
                                    const uncovered = controlStatus.filter((c: any) => !c.has_evidence);
                                    return (
                                      <div className="rounded-lg border border-[var(--color-border)] p-3">
                                        <p className="text-sm font-semibold">Framework Evidence Gap: {safeStr(traceData.framework_name)}</p>
                                        <p className="mt-1 text-xs text-[var(--color-muted)]">{traceData.total_controls || 0} controls | {traceData.covered_controls || 0} with evidence | Coverage: {traceData.coverage_percentage || 0}%</p>
                                        <div className="mt-2 h-2.5 rounded-full bg-gray-100 overflow-hidden">
                                          <div className={`h-full rounded-full ${(traceData.coverage_percentage || 0) >= 60 ? 'bg-green-500' : 'bg-red-500'}`} style={{width: `${Math.max(traceData.coverage_percentage || 0, 1)}%`}} />
                                        </div>
                                        {uncovered.length > 0 && (
                                          <div className="mt-3">
                                            <p className="text-xs font-semibold text-red-700 mb-1">Controls Needing Evidence ({uncovered.length})</p>
                                            <div className="max-h-48 overflow-y-auto space-y-1">
                                              {uncovered.slice(0, 15).map((c: any, i: number) => (
                                                <div key={i} className="flex items-center gap-2 rounded border border-red-200 bg-red-50 px-2 py-1.5 text-xs">
                                                  <span className="font-mono font-medium text-red-800">{safeStr(c.control_id)}</span>
                                                  <span className="text-red-700">{safeStr(c.title)}</span>
                                                </div>
                                              ))}
                                            </div>
                                          </div>
                                        )}
                                      </div>
                                    );
                                  })()}

                                  {/* ComplyAgent: Combined */}
                                  {intentCategory === 'combined' && (() => {
                                    const ct = trace?.component_traces || {};
                                    return (
                                      <div className="rounded-lg border border-[var(--color-border)] p-3">
                                        <p className="text-sm font-semibold">Combined Compliance Analysis</p>
                                        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
                                          <div className={`rounded border p-2.5 ${ct.policy_gap ? 'border-blue-200 bg-blue-50' : 'border-gray-200 bg-gray-50'}`}>
                                            <p className="text-xs font-semibold text-blue-800">Policy Gaps</p>
                                            <p className="text-lg font-bold">{ct.policy_gap?.compliance_coverage != null ? `${ct.policy_gap.compliance_coverage}%` : '—'}</p>
                                          </div>
                                          <div className={`rounded border p-2.5 ${ct.evidence_coverage ? 'border-emerald-200 bg-emerald-50' : 'border-gray-200 bg-gray-50'}`}>
                                            <p className="text-xs font-semibold text-emerald-800">Evidence Coverage</p>
                                            <p className="text-lg font-bold">{ct.evidence_coverage?.overall_coverage_percentage != null ? `${ct.evidence_coverage.overall_coverage_percentage}%` : '—'}</p>
                                          </div>
                                          <div className={`rounded border p-2.5 ${Array.isArray(ct.framework_evidence_gaps) ? 'border-amber-200 bg-amber-50' : 'border-gray-200 bg-gray-50'}`}>
                                            <p className="text-xs font-semibold text-amber-800">Framework Gaps</p>
                                            <p className="text-lg font-bold">{Array.isArray(ct.framework_evidence_gaps) ? ct.framework_evidence_gaps.length : '—'}</p>
                                          </div>
                                        </div>
                                      </div>
                                    );
                                  })()}

                                  {intentCategory === 'conflict' && (
                                    <div className="rounded-lg border border-[var(--color-border)] p-3">
                                      <p className="text-sm font-semibold">Detected Conflict Groups</p>
                                      <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-3">
                                        <div className="rounded border border-[var(--color-border)] bg-white p-2.5">
                                          <p className="text-xs text-[var(--color-muted)]">Retention Conflicts</p>
                                          <p className="mt-1 text-sm font-semibold">{retentionConflicts.length}</p>
                                        </div>
                                        <div className="rounded border border-[var(--color-border)] bg-white p-2.5">
                                          <p className="text-xs text-[var(--color-muted)]">Classification Conflicts</p>
                                          <p className="mt-1 text-sm font-semibold">{classificationConflicts.length}</p>
                                        </div>
                                        <div className="rounded border border-[var(--color-border)] bg-white p-2.5">
                                          <p className="text-xs text-[var(--color-muted)]">Approval Threshold Conflicts</p>
                                          <p className="mt-1 text-sm font-semibold">{approvalConflicts.length}</p>
                                        </div>
                                      </div>
                                      {String(trace?.health_status || '').toLowerCase() !== 'not_ready' && totalConflicts === 0 && (
                                        <div className="mt-2 rounded border border-emerald-200 bg-emerald-50 p-2.5">
                                          <p className="text-sm font-medium text-emerald-900">Assurance Result: No direct contradictions detected</p>
                                          <p className="mt-1 text-xs text-emerald-800">
                                            This scope was evaluated for retention, classification, and approval-threshold contradictions. Keep this baseline and rerun after policy changes.
                                          </p>
                                        </div>
                                      )}
                                      {String(trace?.health_status || '').toLowerCase() !== 'not_ready' && topConflictExamples.length > 0 && (
                                        <div className="mt-2 space-y-2">
                                          {topConflictExamples.map((conflict: any, idx: number) => (
                                            <div key={`conflict-example-${idx}`} className="rounded border border-[var(--color-border)] bg-white p-2.5">
                                              <div className="flex items-center justify-between gap-2">
                                                <p className="text-sm font-medium">{conflict?.topic || 'Policy contradiction'}</p>
                                                <span className="inline-flex rounded-full border px-2 py-0.5 text-xs font-semibold bg-orange-100 text-orange-800 border-orange-200">
                                                  {conflict?.conflict_type || 'Conflict'}
                                                </span>
                                              </div>
                                              <p className="mt-1 text-xs text-[var(--color-muted)]">{conflict?.description || conflict?.rationale || 'Conflict details are available in the run trace payload.'}</p>
                                            </div>
                                          ))}
                                        </div>
                                      )}
                                      {String(trace?.health_status || '').toLowerCase() !== 'not_ready' && totalConflicts === 0 && nearConflicts.length > 0 && (
                                        <p className="mt-2 text-xs text-[var(--color-muted)]">
                                          {nearConflicts.length} near-conflict signal(s) were flagged for monitoring even though no hard contradictions were found.
                                        </p>
                                      )}
                                      <p className="mt-2 text-xs text-[var(--color-muted)]">
                                        This run is conflict-focused. Gap remediation and evidence sections are intentionally hidden to avoid mixed interpretation.
                                      </p>
                                    </div>
                                  )}

                                  {intentCategory === 'prioritize' && (
                                    <div className="rounded-lg border border-[var(--color-border)] p-3">
                                      <p className="text-sm font-semibold">Top Review Queue</p>
                                      <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-3">
                                        <div className="rounded border border-emerald-200 bg-emerald-50 p-2.5">
                                          <p className="text-xs text-emerald-800">High Priority</p>
                                          <p className="mt-1 text-sm font-semibold text-emerald-900">{Number(priorityBands?.high || 0)}</p>
                                        </div>
                                        <div className="rounded border border-amber-200 bg-amber-50 p-2.5">
                                          <p className="text-xs text-amber-800">Medium Priority</p>
                                          <p className="mt-1 text-sm font-semibold text-amber-900">{Number(priorityBands?.medium || 0)}</p>
                                        </div>
                                        <div className="rounded border border-slate-200 bg-slate-50 p-2.5">
                                          <p className="text-xs text-slate-700">Low Priority</p>
                                          <p className="mt-1 text-sm font-semibold text-slate-900">{Number(priorityBands?.low || 0)}</p>
                                        </div>
                                      </div>
                                      <div className="mt-2 rounded border border-[var(--color-border)] bg-[var(--color-surface)] p-2.5">
                                        <p className="text-xs font-semibold text-[var(--color-muted)]">How Scoring Works</p>
                                        <p className="mt-1 text-xs text-[var(--color-muted)]">
                                          Regulatory urgency {Number(prioritizeWeights?.regulatory_urgency || 0)}%, risk exposure {Number(prioritizeWeights?.risk_exposure || 0)}%, overdue age {Number(prioritizeWeights?.overdue_age || 0)}%, evidence freshness {Number(prioritizeWeights?.evidence_freshness || 0)}%.
                                        </p>
                                      </div>
                                      {prioritizedDocuments.length === 0 ? (
                                        <p className="mt-2 text-sm text-[var(--color-muted)]">No prioritized documents were returned for this run.</p>
                                      ) : (
                                        <div className="mt-2 space-y-2">
                                          {prioritizedDocuments.slice(0, 5).map((doc: any, idx: number) => (
                                            <div key={`prio-${doc?.document_id || idx}`} className="rounded border border-[var(--color-border)] bg-white p-2.5">
                                              <div className="flex items-center justify-between gap-2">
                                                <p className="text-sm font-medium">{doc?.title || `Document #${doc?.document_id || idx + 1}`}</p>
                                                <span className="inline-flex rounded-full border px-2 py-0.5 text-xs font-semibold bg-blue-100 text-blue-800 border-blue-200">
                                                  Score {Number(doc?.priority_score || 0).toFixed(1)}
                                                </span>
                                              </div>
                                              <p className="mt-1 text-xs text-[var(--color-muted)]">
                                                Days until review: {doc?.days_until_review ?? 'N/A'} | Classification: {doc?.classification || 'N/A'}
                                              </p>
                                              <p className="mt-1 text-xs text-[var(--color-muted)]">
                                                Breakdown: Reg {Number(doc?.score_breakdown?.regulatory_urgency || 0).toFixed(1)}, Risk {Number(doc?.score_breakdown?.risk_exposure || 0).toFixed(1)}, Overdue {Number(doc?.score_breakdown?.overdue_age || 0).toFixed(1)}, Evidence {Number(doc?.score_breakdown?.evidence_freshness || 0).toFixed(1)}
                                              </p>
                                            </div>
                                          ))}
                                        </div>
                                      )}
                                      <p className="mt-2 text-xs text-[var(--color-muted)]">
                                        This run is prioritization-focused. Gap/evidence detail cards are hidden to keep the result type clear.
                                      </p>
                                    </div>
                                  )}

                                  {intentCategory === 'gap' && (
                                    <>
                                      <div className="rounded-lg border border-[var(--color-border)] p-3">
                                        <p className="text-sm font-semibold">Evidence Readiness</p>
                                        <p className="mt-1 text-sm text-[var(--color-muted)]">{evidence?.assessment_summary || `Linked evidence items: ${Number(evidence?.linked_evidence_count || 0)}`}</p>
                                        {Array.isArray(evidence?.gap_evidence_assessment) && evidence.gap_evidence_assessment.length > 0 && (
                                          <div className="mt-2 space-y-2">
                                            {evidence.gap_evidence_assessment.map((item: any, itemIndex: number) => (
                                              <div key={`ev-gap-${itemIndex}`} className="rounded border border-[var(--color-border)] bg-white p-2.5">
                                                <p className="text-sm font-medium">{item?.gap_label || 'Control gap'}</p>
                                                <p className="mt-1 text-xs text-[var(--color-muted)]">Evidence match status: {item?.evidence_status || 'none'}</p>
                                                {Array.isArray(item?.missing_evidence_types) && item.missing_evidence_types.length > 0 && (
                                                  <p className="mt-1 text-xs text-[var(--color-muted)]">Still missing: {item.missing_evidence_types.join(', ')}.</p>
                                                )}
                                              </div>
                                            ))}
                                          </div>
                                        )}
                                        <div className="mt-3 flex flex-wrap gap-2">
                                          {/* These are Main GRC routes, not agent-UI routes. Use
                                              <a target="_blank"> so they open in a new tab and don't
                                              hit the agent frontend's 404 page. */}
                                          <a
                                            href={`https://demo.compliverse.ai/evidence`}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className="btn-secondary btn-sm"
                                          >
                                            Go to Evidence Library
                                          </a>
                                          <a
                                            href={`https://demo.compliverse.ai/governance/documents`}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className="btn-secondary btn-sm"
                                          >
                                            Open Documents
                                          </a>
                                          <a
                                            href={`https://demo.compliverse.ai/governance/reviews`}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className="btn-secondary btn-sm"
                                          >
                                            Open Reviews
                                          </a>
                                        </div>
                                      </div>

                                      <div className="rounded-lg border border-[var(--color-border)] p-3">
                                        <p className="text-sm font-semibold">How to Close Gaps</p>
                                        <ol className="mt-2 list-decimal space-y-1 pl-4 text-sm text-[var(--color-muted)]">
                                          <li>Start with the first priority gap and confirm the missing requirement language.</li>
                                          <li>Use Recommended Actions to draft or update policy clauses.</li>
                                          <li>Attach or link supporting evidence for each high/critical gap.</li>
                                          <li>Run analysis again to confirm improved coverage and confidence.</li>
                                          <li>Submit high-risk changes for approval before execution.</li>
                                        </ol>
                                      </div>
                                    </>
                                  )}
                                    </div>

                                      </div>
                                </>
                              );
                            })()}
                          </div>
                        )}
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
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

// ---------------------------------------------------------------------------
// Execution Results panel — renders the actual artifacts produced by each
// execution step (gap-analysis run created in Main GRC, draft remediation
// document, review workflow, etc.). Each step's output gets a tailored card
// with deep-links into Main GRC where applicable.
// ---------------------------------------------------------------------------

const ACTION_LABELS: Record<string, { title: string; icon: React.ComponentType<{ className?: string }>; color: string }> = {
  'policy.execution.parse_and_link_mapper':   { title: 'Policy parsed & statements linked',     icon: FileText,    color: 'indigo' },
  'policy.execution.gap_analysis_runner':     { title: 'Gap analysis run created in Main GRC',  icon: Sparkles,    color: 'emerald' },
  'policy.execution.auto_draft_generator':    { title: 'Remediation draft generated',           icon: BookOpen,    color: 'blue' },
  'policy.execution.review_workflow_initiator':{ title: 'Review workflow started',              icon: ChevronUp,   color: 'amber' },
  'policy.execution.version_diff_generator':  { title: 'Version diff generated',                icon: FileText,    color: 'slate' },
  'policy.execution.attestation_campaign_launcher':{ title: 'Attestation campaign launched',    icon: Sparkles,    color: 'violet' },
};

function ExecutionResultsPanel({ logs, run }: { logs: any[]; run: any }) {
  const docId = Number(
    run?.payload?.document_id
    ?? run?.trace?.document_id
    ?? (Array.isArray(run?.payload?.policy_ids) ? run.payload.policy_ids[0] : 0)
    ?? 0,
  );
  const completedCount = logs.filter((l: any) => String(l?.status || '').toLowerCase() === 'completed').length;
  const failedCount = logs.filter((l: any) => String(l?.status || '').toLowerCase() === 'failed').length;
  const skippedCount = logs.filter((l: any) => String(l?.status || '').toLowerCase() === 'skipped').length;
  const lastTs = logs.reduce((acc: string, l: any) => {
    const t = String(l?.timestamp || '');
    return t > acc ? t : acc;
  }, '');

  return (
    <div className="rounded-lg border border-emerald-200 bg-gradient-to-br from-emerald-50/50 to-teal-50/30 p-3 shadow-sm">
      <div className="mb-3 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <CheckCircle2Icon />
          <p className="text-sm font-semibold text-emerald-900">Execution Results ({logs.length})</p>
          <span className="text-xs text-slate-600">
            {completedCount} completed{failedCount > 0 ? ` · ${failedCount} failed` : ''}{skippedCount > 0 ? ` · ${skippedCount} skipped` : ''}
            {lastTs ? ` · ${new Date(lastTs).toLocaleString()}` : ''}
          </span>
        </div>
        {docId > 0 && (
          <a
            href={`https://demo.compliverse.ai/governance/documents/${docId}?tab=gap-analysis`}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-emerald-700"
          >
            Open in Main GRC
          </a>
        )}
      </div>

      <div className="space-y-2">
        {logs.map((log: any, i: number) => {
          const action = String(log?.action_name || '');
          const label = ACTION_LABELS[action] || { title: action.replace(/^policy\.execution\./, '').replace(/_/g, ' '), icon: FileText, color: 'slate' };
          const Icon = label.icon;
          const status = String(log?.status || '').toLowerCase();
          const output = log?.output || {};
          const ts = log?.timestamp ? new Date(log.timestamp).toLocaleString() : '';

          return (
            <div key={i} className="rounded-md border border-slate-200 bg-white p-3">
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-start gap-2">
                  <Icon className="mt-0.5 h-4 w-4 text-emerald-700" />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold text-slate-900">{label.title}</p>
                    <p className="font-mono text-[11px] text-slate-500">{action}</p>
                  </div>
                </div>
                <span className={`flex-shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase ${
                  status === 'completed' ? 'bg-emerald-100 text-emerald-800'
                  : status === 'failed' ? 'bg-red-100 text-red-800'
                  : 'bg-slate-100 text-slate-700'
                }`}>{status || 'unknown'}</span>
              </div>

              {/* Output — tailored per action */}
              <ExecutionStepOutput action={action} output={output} docId={docId} />

              {ts && <p className="mt-2 text-[10px] text-slate-400">{ts}</p>}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function CheckCircle2Icon() {
  // local mini-icon to avoid pulling in another lucide import here
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-emerald-700">
      <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
      <path d="m9 11 3 3L22 4" />
    </svg>
  );
}

function ExecutionStepOutput({ action, output, docId }: { action: string; output: any; docId: number }) {
  if (!output || typeof output !== 'object') return null;

  if (action === 'policy.execution.parse_and_link_mapper') {
    return (
      <div className="mt-2 rounded bg-indigo-50 border border-indigo-200 p-2 text-xs">
        <p className="text-slate-700">{output.message || 'Policy parsing dispatched.'}</p>
        {output.document_id && (
          <a
            href={`https://demo.compliverse.ai/governance/documents/${output.document_id}`}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-1 inline-block text-indigo-700 hover:underline"
          >
            View policy #{output.document_id} in Main GRC →
          </a>
        )}
      </div>
    );
  }

  if (action === 'policy.execution.gap_analysis_runner') {
    const runs: any[] = Array.isArray(output.runs) ? output.runs : [];
    return (
      <div className="mt-2 rounded bg-emerald-50 border border-emerald-200 p-2 text-xs">
        <p className="text-slate-700">{output.message || 'Gap analysis dispatched.'}</p>
        {runs.length > 0 && (
          <ul className="mt-1.5 space-y-1">
            {runs.map((gr: any, i: number) => (
              <li key={i} className="rounded border border-emerald-100 bg-white px-2 py-1">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <p className="font-mono text-[10px] text-emerald-800">GRC Gap Run #{gr.id}</p>
                    <p className="text-slate-900">{gr.framework_name || 'Framework'}</p>
                  </div>
                  <span className="rounded-full bg-emerald-100 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-800 capitalize">{gr.status}</span>
                </div>
                {gr.document_id && (
                  <a
                    href={`https://demo.compliverse.ai/governance/documents/${gr.document_id}?tab=gap-analysis&analysis_run_id=${gr.id}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="mt-0.5 inline-block text-[11px] text-emerald-700 hover:underline"
                  >
                    View this gap run in Main GRC →
                  </a>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  }

  if (action === 'policy.execution.auto_draft_generator') {
    const draftContent = String(output.generated_content || output.content || '');
    const draftDocId = Number(output.document_id || 0);
    return (
      <div className="mt-2 rounded bg-blue-50 border border-blue-200 p-2 text-xs">
        <div className="flex items-center justify-between gap-2">
          <p className="font-medium text-blue-900">Generated remediation draft ({draftContent.length.toLocaleString()} chars)</p>
          {draftDocId > 0 && (
            <a
              href={`https://demo.compliverse.ai/governance/documents/${draftDocId}`}
              target="_blank"
              rel="noopener noreferrer"
              className="text-[11px] text-blue-700 hover:underline"
            >
              Open draft #{draftDocId} →
            </a>
          )}
        </div>
        {draftContent && (
          <details className="mt-1.5">
            <summary className="cursor-pointer text-[11px] font-medium text-blue-700 hover:text-blue-900">Preview content</summary>
            <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap rounded border border-blue-100 bg-white p-2 text-[11px] text-slate-800">
              {draftContent.slice(0, 4000)}{draftContent.length > 4000 ? '\n\n... [truncated]' : ''}
            </pre>
          </details>
        )}
      </div>
    );
  }

  if (action === 'policy.execution.review_workflow_initiator') {
    return (
      <div className="mt-2 rounded bg-amber-50 border border-amber-200 p-2 text-xs">
        <div className="grid grid-cols-2 gap-x-3 gap-y-0.5">
          {output.id != null && <div><span className="text-slate-500">Workflow ID:</span> <span className="font-mono">#{output.id}</span></div>}
          {output.review_type && <div><span className="text-slate-500">Type:</span> <span className="capitalize">{output.review_type}</span></div>}
          {output.review_status && <div><span className="text-slate-500">Status:</span> <span className="capitalize">{String(output.review_status).replace(/_/g, ' ')}</span></div>}
          {output.started_at && <div><span className="text-slate-500">Started:</span> {new Date(output.started_at).toLocaleString()}</div>}
        </div>
        {output.message && <p className="mt-1 text-slate-700">{output.message}</p>}
        {docId > 0 && (
          <a
            href={`https://demo.compliverse.ai/governance/documents/${docId}?tab=review`}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-1 inline-block text-amber-800 hover:underline"
          >
            Open review workflow in Main GRC →
          </a>
        )}
      </div>
    );
  }

  // Unknown action — show JSON in a collapsed details block.
  return (
    <details className="mt-2">
      <summary className="cursor-pointer text-[11px] font-medium text-slate-600 hover:text-slate-900">Output</summary>
      <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap rounded border border-slate-200 bg-slate-50 p-2 text-[11px] text-slate-800">
        {JSON.stringify(output, null, 2)}
      </pre>
    </details>
  );
}

// ---------------------------------------------------------------------------
// Run context cards — show what policy and what framework(s) this run was
// reasoning over. Renders side-by-side at the top of the session detail.
// ---------------------------------------------------------------------------
function RunContextCards({ run, trace }: { run: any; trace: any }) {
  const documentId = Number(run?.payload?.document_id || trace?.document_id || 0);
  const frameworkIds: number[] = Array.isArray(run?.payload?.framework_ids) && run.payload.framework_ids.length > 0
    ? run.payload.framework_ids
    : Array.isArray(trace?.selected_framework_ids)
      ? trace.selected_framework_ids
      : [];

  const documentQuery = useQuery({
    queryKey: ['agent-run-context-document', documentId],
    queryFn: async () => (await governanceApi.getDocument(documentId)).data as any,
    enabled: documentId > 0,
    staleTime: 60000,
  });

  const frameworksQuery = useQuery({
    queryKey: ['agent-run-context-frameworks'],
    queryFn: async () => {
      const r = await frameworkApi.getFrameworks();
      const data = r.data as any;
      const items = Array.isArray(data) ? data : data?.items || data?.frameworks || [];
      return items as any[];
    },
    staleTime: 60000,
  });

  const doc = documentQuery.data;
  const selectedFws = (frameworksQuery.data || []).filter((fw: any) => frameworkIds.includes(Number(fw.id)));

  if (documentId === 0 && frameworkIds.length === 0) return null;

  return (
    <div className="grid gap-3 md:grid-cols-2">
      {/* Policy / Document card */}
      <div className="rounded-lg border border-indigo-200 bg-indigo-50/40 p-3">
        <div className="mb-2 flex items-center gap-2">
          <BookOpen className="h-4 w-4 text-indigo-700" />
          <p className="text-xs font-semibold uppercase tracking-wider text-indigo-800">Policy under review</p>
        </div>
        {documentId === 0 ? (
          <p className="text-sm text-slate-600">No document context found in this run's payload.</p>
        ) : documentQuery.isLoading ? (
          <div className="flex h-16 items-center"><Loader2 className="h-4 w-4 animate-spin text-indigo-600" /></div>
        ) : documentQuery.isError || !doc ? (
          <p className="text-sm text-slate-600">Could not load policy #{documentId}.</p>
        ) : (
          <div className="space-y-1.5">
            <p className="text-sm font-semibold text-slate-900">{doc.title || `Document #${doc.id}`}</p>
            <div className="flex flex-wrap gap-1.5">
              {doc.doc_type && <span className="rounded-full bg-white border border-indigo-200 px-2 py-0.5 text-[10px] font-semibold uppercase text-indigo-800">{doc.doc_type}</span>}
              {doc.status && <span className="rounded-full bg-white border border-slate-200 px-2 py-0.5 text-[10px] font-semibold uppercase text-slate-700">{String(doc.status).replace(/_/g, ' ')}</span>}
              {doc.classification && <span className="rounded-full bg-white border border-slate-200 px-2 py-0.5 text-[10px] font-semibold uppercase text-slate-700">{doc.classification}</span>}
              {doc.current_version && <span className="rounded-full bg-white border border-slate-200 px-2 py-0.5 text-[10px] font-semibold text-slate-700">v{doc.current_version}</span>}
            </div>
            {doc.description && (
              <p className="line-clamp-3 text-xs text-slate-700">{doc.description}</p>
            )}
            <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 pt-1 text-[11px] text-slate-600">
              <div><span className="text-slate-500">ID:</span> <span className="font-mono">#{doc.id}</span></div>
              {doc.owner_name && <div><span className="text-slate-500">Owner:</span> {doc.owner_name}</div>}
              {doc.policy_statement_count != null && <div><span className="text-slate-500">Statements:</span> {doc.policy_statement_count}</div>}
              {doc.updated_at && <div><span className="text-slate-500">Updated:</span> {String(doc.updated_at).slice(0, 10)}</div>}
            </div>
          </div>
        )}
      </div>

      {/* Framework card(s) */}
      <div className="rounded-lg border border-emerald-200 bg-emerald-50/40 p-3">
        <div className="mb-2 flex items-center gap-2">
          <Layers className="h-4 w-4 text-emerald-700" />
          <p className="text-xs font-semibold uppercase tracking-wider text-emerald-800">
            {frameworkIds.length === 1 ? 'Framework being checked' : `Frameworks being checked (${frameworkIds.length})`}
          </p>
        </div>
        {frameworkIds.length === 0 ? (
          <p className="text-sm text-slate-600">No specific framework selected — run scoped against all active frameworks.</p>
        ) : frameworksQuery.isLoading ? (
          <div className="flex h-16 items-center"><Loader2 className="h-4 w-4 animate-spin text-emerald-600" /></div>
        ) : selectedFws.length === 0 ? (
          <p className="text-sm text-slate-600">Framework IDs in payload: {frameworkIds.join(', ')} — could not load details.</p>
        ) : (
          <div className="max-h-44 space-y-2 overflow-y-auto">
            {selectedFws.map((fw: any) => (
              <div key={fw.id} className="rounded border border-emerald-100 bg-white p-2">
                <p className="text-sm font-semibold text-slate-900">{fw.name || `Framework #${fw.id}`}</p>
                <div className="mt-1 flex flex-wrap gap-1.5">
                  {fw.framework_type && <span className="rounded-full bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-[10px] font-semibold uppercase text-emerald-800">{fw.framework_type}</span>}
                  {fw.version && <span className="rounded-full bg-white border border-slate-200 px-2 py-0.5 text-[10px] font-semibold text-slate-700">v{fw.version}</span>}
                  {fw.short_code && <span className="rounded-full bg-white border border-slate-200 px-2 py-0.5 text-[10px] font-mono font-semibold text-slate-700">{fw.short_code}</span>}
                </div>
                {fw.description && (
                  <p className="mt-1 line-clamp-2 text-[11px] text-slate-700">{fw.description}</p>
                )}
                <div className="mt-1 grid grid-cols-2 gap-x-3 gap-y-0.5 text-[10px] text-slate-600">
                  <div><span className="text-slate-500">ID:</span> <span className="font-mono">#{fw.id}</span></div>
                  {fw.parsed_controls_count != null && <div><span className="text-slate-500">Controls:</span> {fw.parsed_controls_count}</div>}
                  {fw.regulatory_authority && <div className="col-span-2 truncate"><span className="text-slate-500">Authority:</span> {fw.regulatory_authority}</div>}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
