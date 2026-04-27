"""Agentic Orchestrator — the local control plane for the policy agent.

This service is completely self-contained on the agent server:
  - Numeric run IDs (what the frontend expects)
  - Run + plan + approval + execution-log storage (in-memory)
  - Reasoning dispatch by task_key (gap_detect, document_full_analysis, etc.)
  - Execution dispatched to Main GRC CRUD endpoints only at execute time

Main GRC is NEVER asked to track runs or plans. It is only called during
the execution phase for concrete GRC mutations (create doc, run gap persist, etc.).
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import time
import tempfile
import threading
import traceback
from datetime import datetime
from typing import Any, Dict, List, Optional

from ..grc_client import (
    get_document,
    get_document_policy_statements,
    get_evidence_detail,
    get_evidence_ocr_content,
    get_framework_controls,
    get_uploaded_frameworks,
    list_documents,
    list_evidence,
    trigger_evidence_ocr,
    trigger_reasoning as grc_trigger_reasoning,
)
from ..schemas.models import ActionPlan, ActionStep
from .execution_service import execute_plan_steps
from .reasoning_service import (
    build_execution_plan_from_gaps,
    link_evidence_to_clauses,
    run_full_gap_analysis,
    suggest_evidence_for_controls,
)

logger = logging.getLogger("ai_agent_server")

# ---------------------------------------------------------------------------
# Disk persistence: runs, plans, and execution logs survive server restarts.
# Lives next to the log file so operators find it easily.
# ---------------------------------------------------------------------------
_STORE_DIR = os.path.join(os.path.dirname(os.path.dirname(__file__)), "logs")
os.makedirs(_STORE_DIR, exist_ok=True)
_STORE_FILE = os.path.join(_STORE_DIR, "agentic_runs.json")


# ---------------------------------------------------------------------------
# Intent map: what the UI task_key means to the orchestrator
# ---------------------------------------------------------------------------
TASK_KEY_TO_INTENT: Dict[str, str] = {
    "document_full_analysis": "policy_document_full_analysis",
    "gap_detect": "policy_gap_detector",
    "quality_analyze": "policy_quality_analyzer",
    "conflict_detect": "policy_conflict_detector",
    "review_prioritize": "policy_review_prioritizer",
    "regulatory_impact": "regulatory_impact_assessor",
    # ComplyAgent task keys — reasoning lives in Main GRC (forwarded below).
    "evidence_link_suggest": "evidence_link_suggester",
    "evidence_coverage_analyze": "evidence_coverage_analyzer",
    "combined_compliance_analyze": "combined_compliance_analyzer",
    "framework_evidence_gap": "framework_evidence_gap",
    "framework_full_analysis": "framework_full_analysis",
}

# ComplyAgent task_keys that the agent server forwards to Main GRC instead of
# running locally. Reasoning logic for evidence + framework lives only in GRC.
# NOTE: evidence_link_suggest + framework_evidence_gap are now LOCAL
# dispatchers (the deployed Main GRC returns 404 on the orchestrator path).
# Anything left here still tries to forward to Main GRC.
_COMPLY_AGENT_FORWARD_TASKS = {
    "evidence_coverage_analyze",
    "combined_compliance_analyze",
    "framework_full_analysis",
}


# ---------------------------------------------------------------------------
# In-memory store (backed by _STORE_FILE on disk).
# ---------------------------------------------------------------------------
_store_lock = threading.Lock()
_next_id = 1
_runs: Dict[int, Dict[str, Any]] = {}
_plans: Dict[int, List[Dict[str, Any]]] = {}
_execution_logs: Dict[int, List[Dict[str, Any]]] = {}


def _persist_store_unlocked() -> None:
    """Write the current store to disk atomically. Caller must hold _store_lock."""
    payload = {
        "next_id": _next_id,
        # JSON object keys must be strings; convert int -> str on write.
        "runs": {str(k): v for k, v in _runs.items()},
        "plans": {str(k): v for k, v in _plans.items()},
        "execution_logs": {str(k): v for k, v in _execution_logs.items()},
        "saved_at": datetime.utcnow().isoformat(),
    }
    try:
        fd, tmp_path = tempfile.mkstemp(prefix="agentic_runs.", suffix=".tmp", dir=_STORE_DIR)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(payload, f, default=str)
        os.replace(tmp_path, _STORE_FILE)
    except Exception as exc:
        logger.warning("Failed to persist agentic runs store: %s", exc)


def _load_store_unlocked() -> None:
    """Hydrate in-memory state from disk on startup. Caller must hold _store_lock."""
    global _next_id
    if not os.path.exists(_STORE_FILE):
        return
    try:
        with open(_STORE_FILE, "r", encoding="utf-8") as f:
            payload = json.load(f)
    except Exception as exc:
        logger.warning("Could not load agentic runs store (%s): %s", _STORE_FILE, exc)
        return

    if not isinstance(payload, dict):
        return

    runs = payload.get("runs") or {}
    plans = payload.get("plans") or {}
    logs = payload.get("execution_logs") or {}

    loaded_runs = 0
    for k, v in runs.items():
        try:
            _runs[int(k)] = v
            loaded_runs += 1
        except (TypeError, ValueError):
            continue
    for k, v in plans.items():
        try:
            _plans[int(k)] = list(v) if isinstance(v, list) else []
        except (TypeError, ValueError):
            continue
    for k, v in logs.items():
        try:
            _execution_logs[int(k)] = list(v) if isinstance(v, list) else []
        except (TypeError, ValueError):
            continue

    try:
        _next_id = max(
            int(payload.get("next_id") or 1),
            (max(_runs.keys()) + 1) if _runs else 1,
        )
    except Exception:
        _next_id = 1

    logger.info(
        "Hydrated agentic runs store: runs=%s plans=%s next_id=%s (file=%s)",
        loaded_runs, sum(1 for v in plans.values() if v), _next_id, _STORE_FILE,
    )


# Load on import so the FIRST request already sees historical runs.
with _store_lock:
    _load_store_unlocked()


def _allocate_run_id() -> int:
    global _next_id
    with _store_lock:
        new_id = _next_id
        _next_id += 1
        return new_id


def _risk_from_gaps(actionable: int) -> str:
    if actionable > 10:
        return "high"
    if actionable > 3:
        return "medium"
    return "low"


def _required_approvals_for_risk(risk_level: str) -> int:
    if risk_level == "high":
        return 1
    if risk_level == "medium":
        return 1
    return 0


def _new_run_record(
    run_id: int,
    module: str,
    intent: str,
    task_key: str,
    payload: Dict[str, Any],
    requested_by: str,
) -> Dict[str, Any]:
    now = datetime.utcnow().isoformat()
    return {
        "id": run_id,
        "session_number": run_id,
        "module": module,
        "intent": intent,
        "task_key": task_key,
        "status": "running",
        "approval_status": "pending",
        "approval_comments": "",
        "risk_level": "low",
        "confidence": 0.0,
        "requested_by": requested_by,
        "requested_by_id": 0,
        "trigger_type": "manual",
        "trigger_source": "agent_server",
        "payload": payload,
        "created_at": now,
        "updated_at": now,
    }


# ---------------------------------------------------------------------------
# Listing / fetching
# ---------------------------------------------------------------------------
def list_runs(limit: int = 50) -> List[Dict[str, Any]]:
    with _store_lock:
        runs = sorted(_runs.values(), key=lambda r: r.get("created_at", ""), reverse=True)
    return runs[:limit]


def get_run_detail(run_id: int) -> Optional[Dict[str, Any]]:
    with _store_lock:
        run = _runs.get(run_id)
        if not run:
            return None
        plans = list(_plans.get(run_id, []))
        logs = list(_execution_logs.get(run_id, []))
    return {
        "run": run,
        "plans": plans,
        "execution_logs": logs,
        "summary": {
            "run_id": run_id,
            "session_number": run.get("session_number", run_id),
            "module": run.get("module"),
            "intent": run.get("intent"),
            "task_key": run.get("task_key"),
            "risk_level": run.get("risk_level"),
            "approval_status": run.get("approval_status"),
        },
    }


def delete_run(run_id: int) -> bool:
    with _store_lock:
        existed = _runs.pop(run_id, None) is not None
        _plans.pop(run_id, None)
        _execution_logs.pop(run_id, None)
        if existed:
            _persist_store_unlocked()
    return existed


def count_pending_approvals() -> int:
    with _store_lock:
        return sum(1 for r in _runs.values() if r.get("approval_status") == "pending")


def _run_document_id(run: Dict[str, Any]) -> Optional[int]:
    for source in (run.get("payload") or {}, run.get("trace") or {}):
        val = source.get("document_id") if isinstance(source, dict) else None
        try:
            if val is not None:
                return int(val)
        except (TypeError, ValueError):
            continue
    return None


def runs_by_document(document_id: int) -> List[Dict[str, Any]]:
    """All reasoning runs associated with a given Main GRC document id."""
    with _store_lock:
        matches = [
            r for r in _runs.values()
            if _run_document_id(r) == document_id
        ]
        matches.sort(key=lambda r: r.get("created_at", ""), reverse=True)
    return matches


def latest_run_for_document(document_id: int, task_key: Optional[str] = None) -> Optional[Dict[str, Any]]:
    """Most recent completed run for a document, optionally filtered by task_key."""
    for run in runs_by_document(document_id):
        if run.get("status") != "completed":
            continue
        if task_key and run.get("task_key") != task_key:
            continue
        return run
    return None


def handoff_bundle(run_id: int) -> Optional[Dict[str, Any]]:
    """Portable reasoning bundle for Main GRC execution consumption.

    Contains everything Main GRC needs to execute the reasoning outcome:
      - run metadata + module + task_key + risk
      - plan (actions) with parameters
      - gap analysis trace (findings, frameworks, coverage)
      - metrics
    No local-only IDs are hidden; Main GRC can store this as the source of truth
    for whichever execution workflow it runs.
    """
    with _store_lock:
        run = _runs.get(run_id)
        if not run:
            return None
        plans = list(_plans.get(run_id, []))

    plan = plans[0] if plans else None
    trace = run.get("trace") or {}
    document_id = _run_document_id(run)

    return {
        "handoff_version": "1",
        "source": "complyverse_agent_server",
        "run": {
            "id": run.get("id"),
            "module": run.get("module"),
            "intent": run.get("intent"),
            "task_key": run.get("task_key"),
            "status": run.get("status"),
            "approval_status": run.get("approval_status"),
            "risk_level": run.get("risk_level"),
            "confidence": run.get("confidence"),
            "created_at": run.get("created_at"),
            "updated_at": run.get("updated_at"),
            "requested_by": run.get("requested_by"),
        },
        "document": {
            "id": document_id,
            "title": trace.get("document_title"),
        },
        "plan": plan,
        "trace": trace,
        "metrics": run.get("metrics", {}),
        "payload": run.get("payload", {}),
    }


def approval_chains_snapshot() -> List[Dict[str, Any]]:
    with _store_lock:
        buckets: Dict[str, int] = {"high": 0, "medium": 0, "low": 0}
        for r in _runs.values():
            if r.get("approval_status") != "pending":
                continue
            lvl = str(r.get("risk_level", "low")).lower()
            buckets[lvl if lvl in buckets else "low"] += 1

    return [
        {"chain_key": "high_risk", "label": "High Risk Mandatory Approval", "pending_count": buckets["high"]},
        {"chain_key": "medium_risk", "label": "Medium Risk Review", "pending_count": buckets["medium"]},
        {"chain_key": "low_risk", "label": "Low Risk Auto-Execution", "pending_count": buckets["low"]},
    ]


# ---------------------------------------------------------------------------
# Reasoning dispatch
# ---------------------------------------------------------------------------
async def _reason_gap_detect(
    payload: Dict[str, Any],
) -> Dict[str, Any]:
    document_id = int(payload.get("document_id") or 0)
    if document_id <= 0:
        raise ValueError("document_id is required for gap_detect")

    logger.info("[GAP_DETECT] fetching document_id=%s", document_id)
    doc = await get_document(document_id)
    policy_text = doc.get("content") or ""
    document_title = doc.get("title") or f"Policy #{document_id}"
    logger.info(
        "[GAP_DETECT] document loaded id=%s title=%r doc_type=%s policy_chars=%d",
        document_id, document_title, doc.get("doc_type"), len(policy_text),
    )
    if len(policy_text) < 50:
        logger.warning(
            "[GAP_DETECT] policy_text is suspiciously short (%d chars). "
            "Reasoning will likely be poor. doc_id=%s", len(policy_text), document_id,
        )

    framework_ids = payload.get("framework_ids") or []
    if not framework_ids:
        all_fws = await get_uploaded_frameworks()
        framework_ids = [fw["id"] for fw in all_fws if fw.get("is_active")]
        logger.info("[GAP_DETECT] no framework_ids in payload — defaulted to %d active frameworks", len(framework_ids))
    if not framework_ids:
        raise ValueError("No active frameworks available for gap analysis")
    logger.info("[GAP_DETECT] framework_ids=%s", framework_ids)

    frameworks_with_controls: List[Dict[str, Any]] = []
    all_fws = await get_uploaded_frameworks()
    for fw_id in framework_ids:
        try:
            controls = await get_framework_controls(int(fw_id))
            fw_info = next((f for f in all_fws if f.get("id") == fw_id), {})
            fw_name = fw_info.get("name", f"Framework {fw_id}")
            logger.info(
                "[GAP_DETECT] framework_id=%s name=%r controls_fetched=%d",
                fw_id, fw_name, len(controls),
            )
            if not controls:
                logger.warning(
                    "[GAP_DETECT] framework_id=%s returned 0 controls — analysis will produce no findings",
                    fw_id,
                )
            frameworks_with_controls.append(
                {
                    "id": fw_id,
                    "name": fw_name,
                    "controls": controls,
                }
            )
        except Exception as exc:
            logger.warning("[GAP_DETECT] could not fetch controls for framework %s: %s", fw_id, exc)

    if not frameworks_with_controls:
        raise ValueError("Could not load any framework controls for gap analysis")

    # run_full_gap_analysis is sync and uses a ThreadPoolExecutor that
    # blocks while waiting for batches. Calling it directly from an async
    # handler would freeze the FastAPI event loop for the duration —
    # /agent-health, /runs polling, everything else served by uvicorn would
    # time out for ~30-60s. asyncio.to_thread runs it on a worker thread so
    # the event loop stays responsive.
    gap_result = await asyncio.to_thread(
        run_full_gap_analysis,
        policy_text=policy_text,
        document_id=document_id,
        document_title=document_title,
        frameworks=frameworks_with_controls,
    )
    plan = build_execution_plan_from_gaps(
        document_id=document_id,
        document_title=document_title,
        gap_result=gap_result,
        framework_ids=[int(x) for x in framework_ids],
    )

    framework_summaries = [
        {
            "framework_id": fr.framework_id,
            "framework_name": fr.framework_name,
            "controls_analyzed": fr.total_clauses,
            "actionable_gaps": fr.partially_compliant + fr.not_addressed,
            "high_or_critical_gaps": sum(
                1 for f in fr.findings
                if f.risk_severity in ("high",) and f.compliance_status in ("partially_compliant", "not_addressed")
            ),
            "compliance_percentage": fr.compliance_percentage,
        }
        for fr in gap_result.framework_results
    ]

    detailed_results = [
        {
            "framework_id": fr.framework_id,
            "framework_name": fr.framework_name,
            "findings": [f.model_dump() for f in fr.findings],
        }
        for fr in gap_result.framework_results
    ]

    # -------- derived metrics for honest reporting --------
    total_clauses = gap_result.total_clauses
    na_total = sum(fr.not_applicable for fr in gap_result.framework_results)
    in_scope_total = max(0, total_clauses - na_total)
    fully_total = sum(fr.fully_compliant for fr in gap_result.framework_results)
    partial_total = sum(fr.partially_compliant for fr in gap_result.framework_results)
    missing_total = sum(fr.not_addressed for fr in gap_result.framework_results)
    actionable_total = partial_total + missing_total
    high_sev = sum(
        1
        for fr in gap_result.framework_results
        for f in fr.findings
        if f.risk_severity == "high"
        and f.compliance_status in ("partially_compliant", "not_addressed")
    )

    # Average model confidence on in-scope findings (0-100). Falls back to 50
    # when there are no in-scope findings (we can't judge).
    confidences = [
        float(f.confidence_score or 0) * 100
        for fr in gap_result.framework_results
        for f in fr.findings
        if f.compliance_status != "not_applicable"
    ]
    avg_confidence = round(sum(confidences) / len(confidences), 1) if confidences else 50.0

    # Scope-health warning when the model marked almost everything NA
    na_ratio = (na_total / total_clauses) if total_clauses > 0 else 0.0
    scope_warning = na_ratio > 0.80 and in_scope_total < 5

    if in_scope_total == 0:
        exec_summary = (
            f"'{document_title}' was compared against {len(frameworks_with_controls)} framework(s) "
            f"({total_clauses} controls). The AI judged every control out-of-scope for this policy's topic "
            f"— pick a framework whose domain overlaps (e.g. governance/SDLC frameworks for a "
            f"requirements policy)."
        )
        priority = "Select a more topically-aligned framework and re-run reasoning."
    elif actionable_total == 0 and fully_total > 0:
        exec_summary = (
            f"'{document_title}' is fully compliant across all {in_scope_total} in-scope control(s) in "
            f"{len(frameworks_with_controls)} framework(s). No remediation needed."
        )
        priority = "Maintain current controls. Re-run after any policy update or framework version change."
    elif actionable_total > 0:
        exec_summary = (
            f"'{document_title}' has {actionable_total} actionable gap(s) across {in_scope_total} in-scope "
            f"control(s) in {len(frameworks_with_controls)} framework(s) "
            f"({fully_total} fully compliant, {partial_total} partial, {missing_total} missing, "
            f"{na_total} out-of-scope). Coverage on in-scope controls: {gap_result.compliance_coverage:.1f}%."
        )
        if high_sev > 0:
            priority = f"Address the {high_sev} high-severity gap(s) first; route high-risk drafts for approval."
        else:
            priority = "Review the actionable gaps below, generate a remediation draft, and route through review."
    else:
        exec_summary = (
            f"No actionable gaps detected for '{document_title}' across "
            f"{len(frameworks_with_controls)} framework(s). {na_total} control(s) out-of-scope, "
            f"{in_scope_total} in-scope."
        )
        priority = "No remediation required at this time."

    if scope_warning:
        exec_summary += (
            " NOTE: over 80% of controls were marked not-applicable — consider re-running with a more "
            "topically-aligned framework for richer findings."
        )

    trace: Dict[str, Any] = {
        "generator": "ai_agent_server.agentic_orchestrator",
        "source": "local_reasoning",
        "document_id": document_id,
        "document_title": document_title,
        "selected_framework_ids": list(framework_ids),
        "framework_count": len(frameworks_with_controls),
        "framework_summaries": framework_summaries,
        "detailed_results": detailed_results,
        "compliance_coverage": gap_result.compliance_coverage,
        "in_scope_controls": in_scope_total,
        "fully_compliant_controls": fully_total,
        "partial_controls": partial_total,
        "missing_controls": missing_total,
        "high_severity_gaps": high_sev,
        "scope_warning": scope_warning,
        "analysis_confidence": avg_confidence,
        "health_status": "ready" if total_clauses > 0 else "not_ready",
        "executive_summary": exec_summary,
        "priority_action": priority,
    }

    risk_level = _risk_from_gaps(gap_result.actionable_gaps)
    plan_dict = plan.model_dump()
    plan_dict["risk_level"] = risk_level
    plan_dict["required_approvals"] = _required_approvals_for_risk(risk_level)
    plan_dict["trace"] = {**plan_dict.get("trace", {}), **trace}

    return {
        "plan": plan_dict,
        "risk_level": risk_level,
        "confidence": trace["analysis_confidence"],
        "trace": trace,
        "metrics": {
            "controls_analyzed": gap_result.total_clauses,
            "actionable_gaps": gap_result.actionable_gaps,
            "not_applicable": sum(fr.not_applicable for fr in gap_result.framework_results),
        },
    }


async def _reason_document_full_analysis(
    payload: Dict[str, Any],
) -> Dict[str, Any]:
    gap_output = await _reason_gap_detect(payload)
    trace = gap_output["trace"]

    wrapped_trace: Dict[str, Any] = {
        "generator": "ai_agent_server.agentic_orchestrator",
        "source": "local_reasoning_full_pipeline",
        "document_id": trace.get("document_id"),
        "document_title": trace.get("document_title"),
        "selected_framework_ids": trace.get("selected_framework_ids", []),
        "component_traces": {
            "gap_detect": trace,
        },
        "analysis_confidence": trace.get("analysis_confidence", 0.0),
        "compliance_coverage": trace.get("compliance_coverage", 0.0),
        "executive_summary": trace.get("executive_summary"),
        "priority_action": trace.get("priority_action"),
        "health_status": trace.get("health_status", "ready"),
    }

    plan = dict(gap_output["plan"])
    plan["intent"] = "policy_document_full_analysis"
    plan["trace"] = {**plan.get("trace", {}), **wrapped_trace}

    return {
        "plan": plan,
        "risk_level": gap_output["risk_level"],
        "confidence": gap_output["confidence"],
        "trace": wrapped_trace,
        "metrics": gap_output["metrics"],
    }


async def _reason_quality_analyze(payload: Dict[str, Any]) -> Dict[str, Any]:
    document_id = int(payload.get("document_id") or 0)
    if document_id <= 0:
        raise ValueError("document_id is required for quality_analyze")

    doc = await get_document(document_id)
    title = doc.get("title") or f"Policy #{document_id}"
    content = doc.get("content") or ""
    length = len(content)
    words = len(content.split())

    rubric = {
        "has_ownership": any(k in content.lower() for k in ("owner", "responsibility", "accountable")),
        "has_scope": "scope" in content.lower(),
        "has_review_cadence": any(k in content.lower() for k in ("annually", "review cycle", "semi-annual")),
        "has_definitions": "definitions" in content.lower(),
        "has_enforcement": any(k in content.lower() for k in ("violation", "enforcement", "disciplinary")),
    }
    passed = sum(1 for v in rubric.values() if v)
    score = round((passed / max(1, len(rubric))) * 100, 1)

    priority_areas: List[Dict[str, str]] = []
    if not rubric["has_ownership"]:
        priority_areas.append({"area": "ownership", "recommendation": "Add explicit owner/accountability."})
    if not rubric["has_scope"]:
        priority_areas.append({"area": "scope", "recommendation": "Add explicit policy scope."})
    if not rubric["has_review_cadence"]:
        priority_areas.append({"area": "review_cadence", "recommendation": "State review frequency."})
    if not rubric["has_definitions"]:
        priority_areas.append({"area": "definitions", "recommendation": "Add a definitions section."})
    if not rubric["has_enforcement"]:
        priority_areas.append({"area": "enforcement", "recommendation": "Clarify enforcement and consequences."})

    risk_level = "low" if score >= 80 else ("medium" if score >= 50 else "high")

    plan = ActionPlan(
        plan_id=f"quality-{document_id}",
        module="policy",
        intent="policy_quality_analyzer",
        risk_level=risk_level,
        confidence=score,
        required_approvals=_required_approvals_for_risk(risk_level),
        actions=[
            ActionStep(
                action_name="policy.execution.review_workflow_initiator",
                parameters={
                    "document_id": document_id,
                    "title": "Address Quality Rubric Gaps",
                    "description": "Route policy through review to resolve rubric gaps.",
                },
                requires_approval=risk_level != "low",
            )
        ],
        fallback=["route_to_manual_review"],
        expected_outputs=["quality_score", "improvement_areas", "review_workflow"],
        trace={
            "quality_score": score,
            "rubric": rubric,
            "priority_improvement_areas": priority_areas,
            "policy_length_chars": length,
            "policy_length_words": words,
        },
    ).model_dump()

    trace = {
        "generator": "ai_agent_server.agentic_orchestrator",
        "source": "local_reasoning_quality",
        "document_id": document_id,
        "document_title": title,
        "quality_score": score,
        "rubric": rubric,
        "priority_improvement_areas": priority_areas,
        "analysis_confidence": score,
        "health_status": "ready" if length > 0 else "not_ready",
        "executive_summary": f"Quality score {score}/100 for '{title}'. {len(priority_areas)} area(s) need improvement.",
        "priority_action": (
            "Address top rubric gaps before next review cycle."
            if priority_areas
            else "Policy meets the baseline quality rubric; maintain current cadence."
        ),
    }

    plan["trace"] = {**plan["trace"], **trace}

    return {
        "plan": plan,
        "risk_level": risk_level,
        "confidence": score,
        "trace": trace,
        "metrics": {
            "quality_score": score,
            "rubric_passed": passed,
            "rubric_total": len(rubric),
        },
    }


async def _reason_review_prioritize(payload: Dict[str, Any]) -> Dict[str, Any]:
    docs = await list_documents(limit=100)
    scored: List[Dict[str, Any]] = []
    for d in docs:
        title = d.get("title") or f"Policy #{d.get('id')}"
        updated = d.get("updated_at") or d.get("created_at") or ""
        status = str(d.get("status", "")).lower()
        stale_bonus = 40 if "draft" in status or "review" in status else 0
        length = len(str(d.get("content") or ""))
        length_score = min(40, length // 200)
        age_score = 20 if not updated else 0
        priority_score = stale_bonus + length_score + age_score
        scored.append(
            {
                "id": d.get("id"),
                "title": title,
                "status": status,
                "priority_score": priority_score,
                "updated_at": updated,
            }
        )
    scored.sort(key=lambda x: x["priority_score"], reverse=True)
    top = scored[:20]
    avg = round(sum(s["priority_score"] for s in top) / max(1, len(top)), 1)
    top_score = top[0]["priority_score"] if top else 0

    risk_level = "medium" if top and top[0]["priority_score"] >= 75 else "low"
    plan = ActionPlan(
        plan_id="prioritize-global",
        module="policy",
        intent="policy_review_prioritizer",
        risk_level=risk_level,
        confidence=70.0,
        required_approvals=0,
        actions=[
            ActionStep(
                action_name="policy.reviews.review_priorities",
                parameters={
                    "priority_document_ids": [s["id"] for s in top[:5]],
                    "title": "Start Highest Priority Reviews",
                    "description": "Open review workflows for the top-priority policies.",
                },
            ),
        ],
        expected_outputs=["prioritized_list"],
        trace={
            "documents_evaluated": len(scored),
            "top_priority_score": top_score,
            "average_priority_score": avg,
            "prioritized_documents": top,
        },
    ).model_dump()

    trace = {
        "generator": "ai_agent_server.agentic_orchestrator",
        "source": "local_reasoning_prioritize",
        "documents_evaluated": len(scored),
        "top_priority_score": top_score,
        "average_priority_score": avg,
        "prioritized_documents": top,
        "analysis_confidence": 70.0,
        "health_status": "ready" if scored else "not_ready",
        "executive_summary": f"Prioritized {len(scored)} policies. Top score {top_score}.",
        "priority_action": "Start reviews on top-priority policies first; schedule the rest in waves.",
    }
    plan["trace"] = {**plan["trace"], **trace}

    return {
        "plan": plan,
        "risk_level": risk_level,
        "confidence": 70.0,
        "trace": trace,
        "metrics": {
            "documents_evaluated": len(scored),
            "top_priority_score": top_score,
        },
    }


async def _reason_conflict_detect(payload: Dict[str, Any]) -> Dict[str, Any]:
    docs = await list_documents(limit=50)
    analyzed = [d for d in docs if (d.get("content") or "").strip()]
    statements_analyzed = 0  # policy statements parsing happens on GRC side
    total_conflicts = 0

    trace = {
        "generator": "ai_agent_server.agentic_orchestrator",
        "source": "local_reasoning_conflict",
        "documents_analyzed": len(analyzed),
        "statements_analyzed": statements_analyzed,
        "conflict_summary": {
            "total_conflicts": total_conflicts,
            "retention_conflicts": 0,
            "classification_conflicts": 0,
            "approval_threshold_conflicts": 0,
        },
        "analysis_confidence": 60.0,
        "health_status": "not_ready" if statements_analyzed == 0 else "ready",
        "guidance": "Parse policy statements on each document, then rerun conflict detection for deeper contradiction analysis.",
        "executive_summary": (
            f"Conflict scan across {len(analyzed)} policies — parse statements first for a deeper scan."
            if statements_analyzed == 0
            else f"{total_conflicts} conflict(s) across {len(analyzed)} policies."
        ),
    }

    risk_level = "medium" if total_conflicts > 0 else "low"
    plan = ActionPlan(
        plan_id="conflict-scan-global",
        module="policy",
        intent="policy_conflict_detector",
        risk_level=risk_level,
        confidence=60.0,
        required_approvals=0,
        actions=[
            ActionStep(
                action_name="policy.conflicts.prepare_scope",
                parameters={
                    "title": "Prepare Conflict Scope",
                    "description": "Select policies and parse statements before rerunning conflict detection.",
                },
            ),
            ActionStep(
                action_name="policy.conflicts.review_results",
                parameters={
                    "title": "Review Conflict Results",
                    "description": "Review contradictions once statements are parsed.",
                },
            ),
        ],
        expected_outputs=["conflict_summary"],
        trace=trace,
    ).model_dump()

    return {
        "plan": plan,
        "risk_level": risk_level,
        "confidence": 60.0,
        "trace": trace,
        "metrics": {"documents_analyzed": len(analyzed)},
    }


async def _reason_regulatory_impact(payload: Dict[str, Any]) -> Dict[str, Any]:
    docs = await list_documents(limit=100)
    impacted_policies_count = sum(1 for d in docs if "regulator" in (d.get("content") or "").lower())
    trace = {
        "generator": "ai_agent_server.agentic_orchestrator",
        "source": "local_reasoning_impact",
        "impact_summary": {
            "impacted_policies_count": impacted_policies_count,
            "impacted_controls_count": 0,
            "implementation_readiness": "partial" if impacted_policies_count > 0 else "not_ready",
        },
        "analysis_confidence": 55.0,
        "executive_summary": f"{impacted_policies_count} policies mention regulatory language.",
        "health_status": "ready" if docs else "not_ready",
        "priority_action": "Assign implementation tasks to affected owners and monitor closure readiness.",
    }

    plan = ActionPlan(
        plan_id="regulatory-impact-global",
        module="policy",
        intent="regulatory_impact_assessor",
        risk_level="medium",
        confidence=55.0,
        required_approvals=0,
        actions=[
            ActionStep(
                action_name="policy.execution.review_workflow_initiator",
                parameters={
                    "title": "Initiate Regulatory Impact Reviews",
                    "description": "Start review workflow for policies impacted by regulatory changes.",
                },
            )
        ],
        expected_outputs=["impact_summary"],
        trace=trace,
    ).model_dump()

    return {
        "plan": plan,
        "risk_level": "medium",
        "confidence": 55.0,
        "trace": trace,
        "metrics": {"impacted_policies_count": impacted_policies_count},
    }


# ---------------------------------------------------------------------------
# ComplyAgent local dispatchers — the deployed Main GRC's
# /agentic-orchestrator routes return 404, so we run these on the agent server
# itself using OpenAI directly. Each ComplyAgent task uses its OWN dedicated
# reasoning function with a task-specific prompt:
#   evidence_link_suggest  -> link_evidence_to_clauses     (evidence -> controls + policies)
#   framework_evidence_gap -> suggest_evidence_for_controls (control -> needed artifact)
# PolicyAgent's gap_detect uses analyze_clauses_against_policy. The three are
# kept separate on purpose — sharing the prompt biases each task's verdicts.
# ---------------------------------------------------------------------------

def _filename_topic_hints(filename: str) -> List[str]:
    """Extract operational-domain hints from a filename so an image with
    no extracted text still has something useful to link off of.
    e.g. '5.5.18.c WAF.JPG'   -> ['WAF (Web Application Firewall)']
         'mfa_screenshot.png' -> ['MFA (multi-factor authentication)']
    Returns a list of human-readable hints for the AI prompt.
    """
    if not filename:
        return []
    base = filename.lower().rsplit(".", 1)[0]
    hints: List[str] = []
    # Acronym dictionary covering the most common control-evidence topics.
    # Hand-curated; covers ~80% of typical evidence filenames in GRC.
    ACRONYMS = {
        "waf":   "WAF (Web Application Firewall)",
        "mfa":   "MFA (multi-factor authentication)",
        "sso":   "SSO (single sign-on)",
        "siem":  "SIEM (security information and event management)",
        "edr":   "EDR (endpoint detection and response)",
        "epp":   "EPP (endpoint protection platform / antivirus)",
        "ids":   "IDS (intrusion detection system)",
        "ips":   "IPS (intrusion prevention system)",
        "dlp":   "DLP (data loss prevention)",
        "vpn":   "VPN (virtual private network)",
        "iam":   "IAM (identity and access management)",
        "rbac":  "RBAC (role-based access control)",
        "abac":  "ABAC (attribute-based access control)",
        "pam":   "PAM (privileged access management)",
        "kms":   "KMS (key management service / encryption keys)",
        "tls":   "TLS (transport encryption)",
        "ssl":   "SSL (transport encryption)",
        "ca":    "CA (certificate authority)",
        "ssh":   "SSH (secure shell access control)",
        "ldap":  "LDAP (directory authentication)",
        "ad":    "AD (Active Directory)",
        "okta":  "Okta (identity provider)",
        "scim":  "SCIM (user provisioning)",
        "soc":   "SOC (security operations center / SOC 2)",
        "iso":   "ISO 27001 / 27002 framework reference",
        "nist":  "NIST framework reference",
        "pci":   "PCI DSS framework reference",
        "hipaa": "HIPAA framework reference",
        "gdpr":  "GDPR framework reference",
        "sox":   "SOX framework reference",
        "rto":   "RTO (recovery time objective / BCP)",
        "rpo":   "RPO (recovery point objective / backup)",
        "bcp":   "BCP (business continuity plan)",
        "dr":    "DR (disaster recovery)",
        "mdm":   "MDM (mobile device management)",
        "fim":   "FIM (file integrity monitoring)",
        "asn":   "ASN.1 / network address",
        "vlan":  "VLAN (network segmentation)",
        "av":    "AV (antivirus)",
        "wsus":  "WSUS (patch management)",
    }
    # Tokenize on non-alphanumeric. Catches "5.5.18.c WAF" -> ["5","5","18","c","waf"].
    import re as _re
    tokens = _re.findall(r"[a-z0-9]+", base)
    for t in tokens:
        if t in ACRONYMS:
            hints.append(ACRONYMS[t])
    # Also catch full-word topics, in case the filename is descriptive.
    WORDS = {
        "patch":      "patch management",
        "patching":   "patch management",
        "backup":     "backup / recovery",
        "firewall":   "firewall configuration",
        "encryption": "data-at-rest or in-transit encryption",
        "training":   "security awareness training",
        "incident":   "incident response",
        "audit":      "audit log / audit trail",
        "logging":    "audit log / monitoring",
        "monitoring": "security monitoring",
        "review":     "periodic access or control review",
        "policy":     "policy document",
        "procedure":  "operational procedure",
        "rule":       "configuration rule",
        "rules":      "configuration ruleset",
        "config":     "system configuration",
    }
    for t in tokens:
        if t in WORDS and WORDS[t] not in hints:
            hints.append(WORDS[t])
    # Look for clause-reference patterns like "5.5.18.c" or "ac-2" — strong
    # signal that the evidence is named after a specific control.
    refs = _re.findall(r"\b[a-z]{0,3}[-.]?\d+(?:[.\-]\d+)+(?:[.\-]?[a-z])?\b", base)
    for r in refs:
        if any(ch.isdigit() for ch in r):
            hints.append(f"Filename names control reference '{r}' — strong signal this evidence is intended to satisfy that specific clause")
            break  # one is enough
    return hints


def _evidence_to_text(ev: Dict[str, Any]) -> str:
    """Build the searchable text representation of an evidence item.
    Combines name, description, and content_summary so OpenAI has enough
    context to judge which framework controls the evidence covers.

    For thin evidence (filename only, no description), enrich with topic
    hints derived from the filename — otherwise the AI gets just bytes
    like 'Name: 5.5.18.c WAF.JPG' and has no operational context to link
    off of, even though the filename is clearly informative.
    """
    parts: List[str] = []
    if ev.get("name"):           parts.append(f"Name: {ev['name']}")
    if ev.get("description"):    parts.append(f"Description: {ev['description']}")
    if ev.get("content_summary"): parts.append(f"Summary: {ev['content_summary']}")
    if ev.get("evidence_type"):  parts.append(f"Type: {ev['evidence_type']}")
    if ev.get("file_name"):      parts.append(f"File: {ev['file_name']}")
    # Pull anything the previous AI assessment already detected so we don't
    # forget signals it found.
    la = ev.get("latest_assessment") or {}
    ga = la.get("gap_analysis") if isinstance(la, dict) else None
    if isinstance(ga, dict):
        if ga.get("detected_controls"): parts.append(f"Previously detected: {', '.join(ga['detected_controls'][:10])}")
        if ga.get("compliance_frameworks"): parts.append(f"Frameworks (prior): {', '.join(ga['compliance_frameworks'][:5])}")

    # Filename-derived hints. Always added when present — they help even when
    # description is rich, and they're crucial when description is missing.
    candidates = []
    if ev.get("name"):       candidates.append(ev["name"])
    if ev.get("file_name"):  candidates.append(ev["file_name"])
    seen_hints: set = set()
    all_hints: List[str] = []
    for fn in candidates:
        for h in _filename_topic_hints(fn):
            if h not in seen_hints:
                seen_hints.add(h)
                all_hints.append(h)
    if all_hints:
        parts.append(
            "Filename topic hints (use these as operational context when "
            "the evidence body is thin):\n  - " + "\n  - ".join(all_hints)
        )
    return "\n".join(parts) or f"Evidence #{ev.get('id')}"


async def _reason_evidence_link_suggest(payload: Dict[str, Any]) -> Dict[str, Any]:
    """Local ComplyAgent Part 1. Given an evidence item and (optionally) a
    framework scope, ask OpenAI which framework controls the evidence covers.

    Returns a trace shaped to feed the ComplyAgent EvidenceRunResultPanel:
        trace.framework_links[]   — controls the evidence appears to address
        trace.policy_links[]       — left empty for now (no policy embedding yet)
        trace.uncovered_controls[] — controls in scope but with low/no match
        trace.executive_summary    — one-liner result
    """
    evidence_id = int(payload.get("evidence_id") or 0)
    if evidence_id <= 0:
        raise ValueError("evidence_id is required for evidence_link_suggest")

    logger.info("[EVIDENCE_LINK] fetching evidence_id=%s", evidence_id)
    evidence = await get_evidence_detail(evidence_id)

    # ---------- OCR ensure step ----------
    # If the evidence has no description/summary AND its OCR hasn't been run
    # (or previously failed), trigger Main GRC's OCR pipeline. The pipeline
    # is synchronous on the Main GRC side: by the time process-ocr returns,
    # extracted_text is in the response body and persisted on the evidence
    # record. We then refetch so _evidence_to_text picks up the new content.
    needs_ocr = (
        not (evidence.get("description") or "").strip()
        and not (evidence.get("content_summary") or "").strip()
        and (evidence.get("file_type") or "").startswith(("image/", "application/pdf"))
        and (evidence.get("ocr_status") or "pending") != "completed"
    )
    ocr_result: Optional[Dict[str, Any]] = None
    if needs_ocr:
        logger.info(
            "[EVIDENCE_LINK] OCR needed for evidence_id=%s (file_type=%s, ocr_status=%s) — triggering Main GRC OCR",
            evidence_id, evidence.get("file_type"), evidence.get("ocr_status"),
        )
        try:
            ocr_result = await trigger_evidence_ocr(evidence_id)
            logger.info(
                "[EVIDENCE_LINK] OCR returned status=%s extracted_text_chars=%d message=%r",
                ocr_result.get("status"),
                len(ocr_result.get("extracted_text") or ""),
                ocr_result.get("message"),
            )
            # Refresh evidence so any persisted OCR content (Main GRC writes
            # it to the evidence record on success) shows up in evidence_text.
            evidence = await get_evidence_detail(evidence_id)
        except Exception as exc:
            logger.warning("[EVIDENCE_LINK] OCR call failed: %s — will proceed with whatever signal remains", exc)
    elif (evidence.get("ocr_status") or "") == "completed":
        # OCR was already done previously — make sure we surface the content.
        # The /items/{id} detail endpoint may not include the full OCR text,
        # so fetch it explicitly and merge it in.
        try:
            existing = await get_evidence_ocr_content(evidence_id)
            if existing.get("ocr_content"):
                evidence["ocr_content"] = existing["ocr_content"]
                logger.info(
                    "[EVIDENCE_LINK] OCR already completed; loaded %d chars of existing OCR content",
                    len(existing["ocr_content"] or ""),
                )
        except Exception as exc:
            logger.warning("[EVIDENCE_LINK] could not fetch existing OCR content: %s", exc)

    # Stitch fresh OCR text into the evidence record so _evidence_to_text
    # treats it like any other content. We use a synthetic 'content_summary'
    # if the GRC field isn't auto-populated.
    if ocr_result and ocr_result.get("extracted_text") and not (evidence.get("content_summary") or "").strip():
        evidence["content_summary"] = ocr_result["extracted_text"]
    if evidence.get("ocr_content") and not (evidence.get("content_summary") or "").strip():
        evidence["content_summary"] = evidence["ocr_content"]

    evidence_text = _evidence_to_text(evidence)
    evidence_title = evidence.get("name") or f"Evidence #{evidence_id}"
    logger.info(
        "[EVIDENCE_LINK] evidence loaded id=%s name=%r type=%s text_chars=%d",
        evidence_id, evidence_title, evidence.get("evidence_type"), len(evidence_text),
    )
    # Print the actual evidence text the AI will see — invaluable for debugging
    # "why are all verdicts not_addressed?". Shows whether enrichment via filename
    # hints is firing, whether description/summary actually have content, etc.
    logger.info(
        "[EVIDENCE_LINK] evidence_text (full %d chars sent to AI):\n----- BEGIN -----\n%s\n----- END -----",
        len(evidence_text), evidence_text,
    )
    has_filename_hints = "Filename topic hints" in evidence_text
    logger.info(
        "[EVIDENCE_LINK] evidence fields present: name=%s description=%s summary=%s file_name=%s filename_hints=%s",
        bool(evidence.get("name")), bool(evidence.get("description")),
        bool(evidence.get("content_summary")), bool(evidence.get("file_name")),
        has_filename_hints,
    )

    # ---------- Soft signal check ----------
    # Don't abort even when evidence is thin. The filename itself often carries
    # signal (e.g. "5.5.18.c WAF.JPG" → control 5.5.18.c about WAFs), and the
    # AI can plausibly link off that. Only bail when literally every textual
    # field is empty — a degenerate case. For everything else, run the linking
    # and let the model decide.
    has_name = bool((evidence.get("name") or "").strip())
    has_description = bool((evidence.get("description") or "").strip())
    has_summary = bool((evidence.get("content_summary") or "").strip())
    if not (has_name or has_description or has_summary):
        logger.warning(
            "[EVIDENCE_LINK] aborting — evidence has no name/description/summary at all"
        )
        trace = {
            "generator": "ai_agent_server.complyagent.evidence_link_suggest",
            "evidence_id": evidence_id,
            "evidence_title": evidence_title,
            "framework_links": [],
            "policy_links": [],
            "uncovered_controls": [],
            "executive_summary": f"'{evidence_title}' has no name, description, or summary — nothing for the AI to evaluate.",
            "no_content_warning": "This evidence has no name, description, or content summary in Main GRC. Add at least one before running evidence linking.",
            "confidence": 0.0,
        }
        return {
            "risk_level": "low",
            "confidence": 0.0,
            "metrics": {
                "controls_analyzed": 0,
                "framework_links": 0,
                "policy_links": 0,
                "uncovered_controls": 0,
            },
            "plan": {
                "module": "evidence",
                "intent": "evidence_link_suggester",
                "risk_level": "low",
                "confidence": 0.0,
                "required_approvals": 0,
                "actions": [],
                "fallback": ["route_to_manual_review"],
                "trace": trace,
            },
            "trace": trace,
        }

    # Track whether evidence is thin so we can surface a helpful hint AFTER the
    # run if the AI didn't manage to find any links — but we still attempt it.
    has_real_body = has_description or has_summary
    if not has_real_body:
        logger.info(
            "[EVIDENCE_LINK] thin evidence — name only (%r), no description or summary. "
            "Linking will proceed but rely on filename signal.",
            evidence.get("name"),
        )

    framework_ids = payload.get("framework_ids") or []
    document_ids = payload.get("document_ids") or []
    # Two pickers, each can be empty. Principle of least surprise: if the user
    # narrowed ONE side and left the other untouched, treat the untouched side
    # as "skip entirely" — not "scan everything". Otherwise picking just two
    # frameworks would still pull every policy document, which surprises users
    # ("I selected 2 frameworks, why are 11 policies linked?").
    user_scoped_frameworks = bool(framework_ids)
    user_scoped_policies = bool(document_ids)
    skip_policies = user_scoped_frameworks and not user_scoped_policies
    skip_frameworks = user_scoped_policies and not user_scoped_frameworks

    all_fws = await get_uploaded_frameworks()
    active_fws = [fw for fw in all_fws if fw.get("is_active") and fw.get("upload_status") in ("parsed", "published")]

    if skip_frameworks:
        framework_ids = []
        logger.info("[EVIDENCE_LINK] policy-only scope (frameworks intentionally skipped)")
    elif not framework_ids:
        # Neither side scoped → analyze ALL active frameworks (and all policies
        # below). Latency is kept tolerable by parallel batches.
        framework_ids = [fw["id"] for fw in active_fws]
        logger.info(
            "[EVIDENCE_LINK] no framework scope — analyzing ALL %d active framework(s) in parallel",
            len(framework_ids),
        )
    else:
        logger.info("[EVIDENCE_LINK] framework scope = %s (user-selected)", framework_ids)

    if skip_policies:
        logger.info("[EVIDENCE_LINK] framework-only scope (policy documents intentionally skipped)")
    elif document_ids:
        logger.info("[EVIDENCE_LINK] policy scope = %s (user-selected)", document_ids)
    else:
        logger.info("[EVIDENCE_LINK] no policy scope — will scan all governance documents")

    # ---------- Cheap keyword pre-filter ----------
    # Skip clauses that share ZERO meaningful words with the evidence text.
    # This is a free token-overlap pre-screen that runs before any OpenAI call.
    # Catches cases like "encrypt cardholder data" framework clauses checked
    # against a "training certificate" evidence — nothing in common, no point
    # asking gpt to verify. Cuts ~30-50% of batches on broad framework runs.
    import re as _re
    _STOPWORDS = {
        "the", "a", "an", "and", "or", "of", "to", "in", "on", "for", "with",
        "is", "are", "be", "as", "by", "at", "from", "this", "that", "these",
        "those", "it", "its", "shall", "should", "must", "may", "can", "all",
        "any", "each", "every", "such", "where", "when", "which", "who",
        "what", "how", "have", "has", "been", "will", "not",
    }

    def _tokens(text: str) -> set:
        return {w for w in _re.findall(r"[a-z0-9]{4,}", (text or "").lower()) if w not in _STOPWORDS}

    evidence_tokens = _tokens(evidence_text)
    logger.info("[EVIDENCE_LINK] evidence keyword tokens: %d (sample: %s)",
                len(evidence_tokens), list(evidence_tokens)[:8])

    # Trust the user's scope. If they explicitly picked frameworks and/or
    # documents, do NOT keyword-pre-filter — they have already narrowed the
    # space, and the pre-filter was meant only to keep "scan everything" runs
    # tractable. Pre-filtering on a precise scope makes us silently drop
    # clauses the user expected analyzed (e.g. picking 1 framework and only
    # getting 1 link back because vocabulary didn't overlap).
    pre_filter_enabled = not (user_scoped_frameworks or user_scoped_policies)
    logger.info("[EVIDENCE_LINK] keyword pre-filter %s",
                "enabled (broad scan)" if pre_filter_enabled else "DISABLED (user-scoped run)")

    def _has_overlap(c_text: str) -> bool:
        if not pre_filter_enabled:
            return True
        if not evidence_tokens:
            return True  # if evidence has no signal, don't pre-filter — let OpenAI try
        return bool(_tokens(c_text) & evidence_tokens)

    # ---------- Build the batch task list ----------
    # batch_size=25 is the sweet spot: more clauses per OpenAI call halves the
    # round-trip count vs batch_size=15, and gpt-4o-mini handles 25 clauses in
    # one prompt without quality drop. Bigger than 25 risks JSON truncation.
    batch_size = 25
    batch_tasks: List[Dict[str, Any]] = []
    fw_meta: Dict[int, Dict[str, Any]] = {}

    def _clause_has_signal(c: Dict[str, Any]) -> bool:
        """Skip trivial entries that would just waste an OpenAI slot:
        a clause with no title AND <40 chars of requirement text gives the
        model nothing useful to judge."""
        title = (c.get("title") or c.get("name") or "").strip()
        req = (c.get("requirement_text") or c.get("description") or "").strip()
        return bool(title) or len(req) >= 40

    skipped_pre_filter = 0
    for fw_id in framework_ids:
        try:
            controls = await get_framework_controls(int(fw_id))
        except Exception as exc:
            logger.warning("[EVIDENCE_LINK] could not fetch controls for fw %s: %s", fw_id, exc)
            continue
        fw_info = next((f for f in all_fws if f.get("id") == fw_id), {})
        fw_name = fw_info.get("name", f"Framework {fw_id}")
        # Drop trivial entries up-front, then drop clauses with zero keyword
        # overlap to skip OpenAI calls that can't possibly find a match.
        before = len(controls)
        controls = [c for c in controls if _clause_has_signal(c)]
        controls = [
            c for c in controls
            if _has_overlap(f"{c.get('title','')} {c.get('name','')} {c.get('requirement_text','')} {c.get('description','')}")
        ]
        skipped_pre_filter += before - len(controls)
        fw_meta[fw_id] = {"name": fw_name, "control_count": len(controls)}
        if not controls:
            continue
        for i in range(0, len(controls), batch_size):
            batch_tasks.append({
                "fw_id": fw_id,
                "fw_name": fw_name,
                "kind": "framework",
                "clauses": [
                    {
                        "reference": c.get("clause_ref") or c.get("control_id") or f"clause_{j}",
                        "title": c.get("title") or c.get("name", ""),
                        "requirement": c.get("requirement_text") or c.get("description", ""),
                        # _db_id carries the framework_control DB primary key
                        # all the way through to the action plan, so the
                        # execute step can POST a real link to GRC instead of
                        # silently failing on an unresolved clause_ref.
                        "_db_id": c.get("id"),
                    }
                    for j, c in enumerate(controls[i : i + batch_size], start=i)
                ],
            })

    # Also scan policy statements (Step 4 of user's vision: link to policies too).
    # Honors the scope decision computed above:
    #   skip_policies   -> user picked frameworks only, do not touch any policy
    #   document_ids    -> user picked specific documents, scope to those
    #   neither         -> scan every governance document
    policy_statement_index: Dict[str, Dict[str, Any]] = {}  # ref -> {document_id, document_title, statement}
    if skip_policies:
        all_docs: List[Dict[str, Any]] = []
    else:
        try:
            all_docs = await list_documents(limit=200)
        except Exception as exc:
            logger.warning("[EVIDENCE_LINK] could not list documents for policy linking: %s", exc)
            all_docs = []
        if document_ids:
            wanted = {int(d) for d in document_ids}
            all_docs = [d for d in all_docs if int(d.get("id") or 0) in wanted]
    for doc in all_docs:
        try:
            statements = await get_document_policy_statements(int(doc.get("id") or 0))
        except Exception:
            statements = []
        if not statements:
            continue
        # Filter trivial statements (no text or <40 char body), then keyword pre-filter.
        statements = [
            s for s in statements
            if (s.get("title") or s.get("heading"))
            or len((s.get("statement_text") or s.get("text") or s.get("content") or "").strip()) >= 40
        ]
        before = len(statements)
        statements = [
            s for s in statements
            if _has_overlap(f"{s.get('title','')} {s.get('heading','')} {s.get('statement_text','')} {s.get('text','')} {s.get('content','')}")
        ]
        skipped_pre_filter += before - len(statements)
        if not statements:
            continue
        # Build clause-shaped batches from policy statements so we can feed both
        # frameworks and policies through link_evidence_to_clauses uniformly.
        # Same batch_size=25 as the framework batches.
        for i in range(0, len(statements), batch_size):
            batch_tasks.append({
                "doc_id": doc.get("id"),
                "doc_title": doc.get("title", f"Document #{doc.get('id')}"),
                "kind": "policy",
                "clauses": [
                    {
                        "reference": s.get("statement_ref") or s.get("statement_number") or s.get("section_ref") or f"stmt_{j}",
                        "title": (s.get("title") or s.get("heading") or "")[:120],
                        "requirement": s.get("statement_text") or s.get("text") or s.get("content") or "",
                        "_db_id": s.get("id"),
                    }
                    for j, s in enumerate(statements[i : i + batch_size], start=i)
                ],
            })
            for s in statements[i : i + batch_size]:
                ref = str(s.get("statement_ref") or s.get("statement_number") or s.get("section_ref") or "")
                if ref:
                    policy_statement_index[f"{doc.get('id')}::{ref}"] = {
                        "document_id": doc.get("id"),
                        "document_title": doc.get("title"),
                        "ref": ref,
                    }

    logger.info(
        "[EVIDENCE_LINK] keyword pre-filter skipped %d clause(s) with zero overlap",
        skipped_pre_filter,
    )
    logger.info(
        "[EVIDENCE_LINK] dispatching %d total batch(es) in parallel "
        "(%d framework batches + %d policy batches)",
        len(batch_tasks),
        sum(1 for t in batch_tasks if t["kind"] == "framework"),
        sum(1 for t in batch_tasks if t["kind"] == "policy"),
    )

    # ---------- Run all batches in parallel ----------
    # Use link_evidence_to_clauses (NOT the gap-analysis function) — its prompt
    # treats the source text as a narrow evidence artifact rather than a broad
    # policy doc, so the AI's prior is "find generous candidate links" instead
    # of "hunt for missing clauses". Same sync client, run via asyncio.to_thread.
    async def _run_batch(task: Dict[str, Any]) -> Dict[str, Any]:
        try:
            results = await asyncio.to_thread(
                link_evidence_to_clauses,
                evidence_text,
                task["clauses"],
                task.get("fw_name") or task.get("doc_title") or "Source",
                evidence_title,
            )
            return {**task, "results": results, "ok": True}
        except Exception as exc:
            logger.warning("[EVIDENCE_LINK] batch failed: %s", exc)
            return {**task, "results": [], "ok": False}

    # Cap concurrency to balance speed vs OpenAI rate limits. 16 is the
    # maximum that comfortably stays under the gpt-4o-mini default RPM/TPM
    # tier — bumping higher risks 429s mid-run, which would force retries
    # and end up slower overall.
    started_at = time.monotonic()
    sem = asyncio.Semaphore(16)
    async def _bounded(task):
        async with sem:
            return await _run_batch(task)
    completed_batches = await asyncio.gather(*(_bounded(t) for t in batch_tasks))
    elapsed = time.monotonic() - started_at
    logger.info(
        "[EVIDENCE_LINK] %d batch(es) finished in %.1fs (avg %.1fs/batch, concurrency=16)",
        len(batch_tasks), elapsed, (elapsed / max(1, len(batch_tasks))),
    )

    # ---------- Roll up results ----------
    framework_links: List[Dict[str, Any]] = []
    policy_links: List[Dict[str, Any]] = []
    uncovered: List[Dict[str, Any]] = []
    total_controls_analyzed = 0
    confidences: List[float] = []

    for batch in completed_batches:
        results = batch.get("results") or []
        # Build a lookup from clause reference back to the original clause dict so
        # we can attach the original requirement text to each result row. The UI
        # uses this to render expandable details with "what the AI matched" rather
        # than just an opaque clause id.
        clause_lookup = {str(c.get("reference")): c for c in batch.get("clauses", [])}
        total_controls_analyzed += len(batch["clauses"])
        for r in results:
            conf = float(r.get("confidence") or 0)
            status = str(r.get("compliance_status", "")).lower()
            ref = r.get("clause_reference")
            title = r.get("clause_title")
            original = clause_lookup.get(str(ref), {})
            original_text = (original.get("requirement") or "")[:400]
            # Compose a reader-friendly "WHY this links" string. Prefer the new
            # match_evidence quote (added by the prompt for compliant cases),
            # fall back to gap_description / recommendation for older runs or
            # when the model omitted the field.
            match_quote = (r.get("match_evidence") or "").strip()
            why = r.get("gap_description") or r.get("recommendation") or ""
            if match_quote and why:
                rationale = f"{why} — Source: “{match_quote}”"
            else:
                rationale = match_quote or why
            if batch["kind"] == "framework":
                if status in ("fully_compliant", "partially_compliant") and conf >= 0.3:
                    framework_links.append({
                        "framework_id": batch["fw_id"],
                        "framework_name": batch["fw_name"],
                        "clause_ref": ref,
                        # framework_control_id is the DB PK GRC needs for the
                        # link write. Without it, execute can't actually POST.
                        "framework_control_id": original.get("_db_id"),
                        "title": title or original.get("title") or "",
                        "confidence": conf,
                        "rationale": rationale,
                        "match_evidence": match_quote,
                        "control_text": original_text,
                        "compliance_status": status,
                    })
                    confidences.append(conf)
                elif status == "not_addressed":
                    uncovered.append({
                        "framework_id": batch["fw_id"],
                        "framework_name": batch["fw_name"],
                        "clause_ref": ref,
                        "title": title or original.get("title") or "",
                        # The AI's actual reasoning for why this evidence
                        # doesn't satisfy this clause — surfaced in the UI
                        # so the user can see WHAT was considered rather
                        # than just a count.
                        "ai_reasoning": r.get("gap_description") or "",
                        "evidence_required": r.get("recommendation") or r.get("gap_description") or "",
                        "control_text": original_text,
                        "confidence": conf,
                    })
            elif batch["kind"] == "policy":
                if status in ("fully_compliant", "partially_compliant") and conf >= 0.3:
                    policy_links.append({
                        "document_id": batch["doc_id"],
                        "document_title": batch["doc_title"],
                        "statement_ref": ref,
                        # policy_statement_id is the DB PK GRC needs for the
                        # cross-link write.
                        "policy_statement_id": original.get("_db_id"),
                        "title": title or original.get("title") or "",
                        "confidence": conf,
                        "rationale": rationale,
                        "match_evidence": match_quote,
                        "matched_text": match_quote[:160] or rationale[:160],
                        "statement_text": original_text,
                        "compliance_status": status,
                    })
                    confidences.append(conf)

    avg_conf = round((sum(confidences) / len(confidences)) * 100, 1) if confidences else 50.0
    risk_level = "high" if len(uncovered) > 20 else "medium" if len(uncovered) > 5 else "low"
    fw_count = len({l['framework_id'] for l in framework_links})
    doc_count = len({l['document_id'] for l in policy_links})
    summary = (
        f"'{evidence_title}' was linked to {len(framework_links)} control(s) "
        f"inside {fw_count} framework{'' if fw_count == 1 else 's'}, plus "
        f"{len(policy_links)} policy statement(s) inside {doc_count} document{'' if doc_count == 1 else 's'}. "
        f"{len(uncovered)} clause(s) in scope were flagged as not addressed by this evidence."
    )

    trace = {
        "generator": "ai_agent_server.complyagent.evidence_link_suggest",
        "evidence_id": evidence_id,
        "evidence_title": evidence_title,
        "framework_links": framework_links,
        "policy_links": policy_links,
        "uncovered_controls": uncovered[:50],
        "executive_summary": summary,
        "confidence": avg_conf,
        # OCR provenance — lets the UI show "OCR ran, extracted X chars"
        # instead of leaving the user wondering whether image text was used.
        "ocr_status": evidence.get("ocr_status"),
        "ocr_triggered_this_run": bool(ocr_result),
        "ocr_extracted_chars": len((evidence.get("content_summary") or "")) if (ocr_result or evidence.get("ocr_content")) else 0,
    }
    if ocr_result and ocr_result.get("status") == "failed":
        trace["ocr_error"] = ocr_result.get("message") or "OCR failed"

    # Post-run hint when the evidence was thin AND nothing linked. The AI did
    # try; we just have nothing useful to show and the user benefits from
    # knowing why ("you uploaded a JPG with no description — add one and
    # re-run").
    if not framework_links and not policy_links and not has_real_body:
        ext = (evidence.get("file_name") or evidence.get("name") or "").lower().rsplit(".", 1)[-1]
        is_image = ext in {"jpg", "jpeg", "png", "gif", "bmp", "tiff", "webp"}
        is_binary = ext in {"pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "zip"}
        if is_image:
            trace["no_content_warning"] = (
                f"AI reviewed {total_controls_analyzed} clause(s) but couldn't link this image "
                f"based on its filename alone. Add a description in Main GRC describing what "
                f"the screenshot shows (e.g. 'WAF rule list with rate limiting enabled') and re-run."
            )
        elif is_binary:
            trace["no_content_warning"] = (
                f"AI reviewed {total_controls_analyzed} clause(s) but produced 0 links. "
                f"Text extraction may have failed for this file — add a content summary "
                f"in Main GRC describing what the document covers and re-run."
            )
        else:
            trace["no_content_warning"] = (
                f"AI reviewed {total_controls_analyzed} clause(s) but produced 0 links. "
                f"Add a description or content summary in Main GRC giving the evidence "
                f"more context and re-run."
            )

    # Build action steps for both framework links AND policy links — execute
    # phase will write both kinds of mappings into Main GRC.
    actions: List[Dict[str, Any]] = []
    for link in framework_links[:25]:
        # The link-from-ai endpoint resolves the control by framework_name +
        # control_ref, so as long as those are present we can issue the write.
        # framework_control_id stays in the params as a hint for future use.
        if not link.get("clause_ref") or not link.get("framework_name"):
            continue
        actions.append({
            "action_name": "evidence.execution.link_control",
            "parameters": {
                "evidence_id": evidence_id,
                "framework_id": link["framework_id"],
                "framework_name": link["framework_name"],
                "framework_control_id": link.get("framework_control_id"),
                "control_ref": link["clause_ref"],
                "confidence": link.get("confidence"),
                "rationale": (link.get("rationale") or "")[:500],
                "title": f"Link evidence to {link['framework_name']} · {link['clause_ref']}",
            },
            "requires_approval": link.get("confidence", 0) < 0.7,
        })
    for plink in policy_links[:25]:
        if not plink.get("policy_statement_id"):
            continue
        actions.append({
            "action_name": "evidence.execution.link_policy_statement",
            "parameters": {
                "evidence_id": evidence_id,
                "document_id": plink["document_id"],
                "policy_statement_id": plink["policy_statement_id"],
                "statement_ref": plink["statement_ref"],
                "title": f"Link evidence to policy {plink['document_title']} · §{plink['statement_ref']}",
            },
            "requires_approval": plink.get("confidence", 0) < 0.7,
        })

    plan = {
        "module": "evidence",
        "intent": "evidence_link_suggester",
        "risk_level": risk_level,
        "confidence": avg_conf,
        "required_approvals": 1 if risk_level == "high" else 0,
        "actions": actions,
        "fallback": ["route_to_manual_review"],
        "expected_outputs": ["evidence_control_links", "evidence_policy_links"],
        "trace": trace,
    }

    return {
        "risk_level": risk_level,
        "confidence": avg_conf,
        "metrics": {
            "controls_analyzed": total_controls_analyzed,
            "framework_links": len(framework_links),
            "policy_links": len(policy_links),
            "uncovered_controls": len(uncovered),
            "frameworks_scanned": len(fw_meta),
            "policies_scanned": len({t["doc_id"] for t in batch_tasks if t["kind"] == "policy"}),
        },
        "trace": trace,
        "plan": plan,
    }


async def _reason_framework_evidence_gap(payload: Dict[str, Any]) -> Dict[str, Any]:
    """Local ComplyAgent Part 2. Given a framework, list every parsed control
    and check which ones already have evidence in the system. For uncovered
    controls, ask OpenAI to suggest the kind of evidence that would close the
    gap. Returns a trace shaped for FrameworkCoverageResultPanel."""
    framework_id = int(payload.get("framework_id") or 0)
    if framework_id <= 0:
        raise ValueError("framework_id is required for framework_evidence_gap")

    logger.info("[FW_GAP] fetching framework_id=%s", framework_id)
    all_fws = await get_uploaded_frameworks()
    fw_info = next((f for f in all_fws if f.get("id") == framework_id), {})
    fw_name = fw_info.get("name", f"Framework {framework_id}")

    controls = await get_framework_controls(framework_id)
    logger.info("[FW_GAP] framework=%r controls=%d", fw_name, len(controls))

    evidences = await list_evidence(page_size=200)
    logger.info("[FW_GAP] %d evidence items in catalog", len(evidences))

    # Build a lookup: control_ref / framework_name -> [evidence_ids that detected it]
    detected_lookup: Dict[str, List[int]] = {}
    for ev in evidences:
        la = ev.get("latest_assessment") or {}
        ga = la.get("gap_analysis") if isinstance(la, dict) else None
        if not isinstance(ga, dict):
            continue
        for entry in (ga.get("detected_controls") or []):
            text = str(entry).strip()
            if fw_name and fw_name.lower() in text.lower():
                # detected_controls look like "ISO/IEC 27001:2022: A.5.24"
                # — extract trailing token after last colon as ref.
                ref = text.split(":")[-1].strip()
                detected_lookup.setdefault(ref, []).append(ev["id"])

    control_status: List[Dict[str, Any]] = []
    uncovered_for_ai: List[Dict[str, Any]] = []
    for c in controls:
        ref = c.get("clause_ref") or c.get("control_id") or ""
        title = c.get("title") or c.get("name") or ""
        evidence_ids = detected_lookup.get(ref, [])
        covered = bool(evidence_ids)
        row = {
            "control_id": c.get("id"),
            "clause_ref": ref,
            "title": title,
            "covered": covered,
            "evidence_ids": evidence_ids,
            "available_in_system": covered,
        }
        if not covered:
            uncovered_for_ai.append({
                "control_id": c.get("id"),
                "clause_ref": ref,
                "title": title,
                "requirement": c.get("requirement_text") or c.get("description", ""),
            })
        control_status.append(row)

    # For uncovered controls, batch-ask OpenAI for ONE concrete artifact per
    # control. Use the dedicated suggest_evidence_for_controls prompt so the
    # model thinks "auditor advice", not "compliance verdict".
    #
    # PARALLELIZED: previously sequential, which made a 100-control framework
    # spend 12 × 15s ≈ 3 minutes on the OpenAI step alone (and one call hit
    # OpenAI rate limits and stretched to 10 minutes). Same asyncio.gather +
    # Semaphore(8) pattern Flow 1 uses for evidence linking. 8 concurrent
    # gpt-4o-mini calls is comfortable under the default RPM tier.
    if uncovered_for_ai:
        logger.info(
            "[FW_GAP] generating evidence suggestions for %d uncovered controls (parallel)",
            len(uncovered_for_ai),
        )
        suggestions: Dict[str, str] = {}
        batch_size = 15
        batches = [
            uncovered_for_ai[i : i + batch_size]
            for i in range(0, len(uncovered_for_ai), batch_size)
        ]

        async def _run_suggest(batch: List[Dict[str, Any]]) -> Dict[str, str]:
            clause_dicts = [
                {"reference": u["clause_ref"], "title": u["title"], "requirement": u["requirement"]}
                for u in batch
            ]
            try:
                # The OpenAI client is sync; run in a thread to keep the event loop free.
                return await asyncio.to_thread(
                    suggest_evidence_for_controls,
                    controls=clause_dicts,
                    framework_name=fw_name,
                )
            except Exception as exc:
                logger.warning("[FW_GAP] suggestion batch failed: %s", exc)
                return {}

        sem = asyncio.Semaphore(8)
        async def _bounded(batch):
            async with sem:
                return await _run_suggest(batch)

        started_at = time.monotonic()
        completed = await asyncio.gather(*(_bounded(b) for b in batches))
        elapsed = time.monotonic() - started_at
        for batch_result in completed:
            suggestions.update(batch_result)
        logger.info(
            "[FW_GAP] %d batch(es) finished in %.1fs (avg %.1fs/batch, concurrency=8) — %d suggestion(s)",
            len(batches), elapsed, (elapsed / max(1, len(batches))), len(suggestions),
        )
        for row in control_status:
            if not row["covered"]:
                row["evidence_required"] = suggestions.get(str(row["clause_ref"]).strip(), "")

    covered_count = sum(1 for r in control_status if r["covered"])
    uncovered_count = len(control_status) - covered_count
    coverage_pct = round((covered_count / len(control_status)) * 100, 1) if control_status else 0.0
    risk_level = "high" if coverage_pct < 30 else "medium" if coverage_pct < 70 else "low"
    summary = (
        f"{fw_name}: {covered_count} of {len(control_status)} control(s) covered "
        f"({coverage_pct}%). {uncovered_count} control(s) need evidence."
    )

    trace = {
        "generator": "ai_agent_server.complyagent.framework_evidence_gap",
        "framework_id": framework_id,
        "framework_name": fw_name,
        "control_status": control_status,
        "executive_summary": summary,
        "coverage_percentage": coverage_pct,
    }

    plan = {
        "module": "framework",
        "intent": "framework_evidence_gap",
        "risk_level": risk_level,
        "confidence": 70.0,
        "required_approvals": 1 if risk_level == "high" else 0,
        "actions": [
            {
                "action_name": "framework.execution.request_evidence",
                "parameters": {
                    "framework_id": framework_id,
                    "framework_name": fw_name,
                    "control_ref": row["clause_ref"],
                    # Pass the control's own title so the placeholder evidence
                    # can carry a meaningful name (e.g. "AI Draft: APD-01 –
                    # Logical Access Policy and Standards"). Falls back to a
                    # generic label when no title was parsed.
                    "control_title": row.get("title") or row.get("clause_title") or "",
                    "title": f"Collect evidence for {fw_name} · {row['clause_ref']}",
                    "evidence_required": row.get("evidence_required", ""),
                },
                "requires_approval": False,
            }
            for row in control_status if not row["covered"]
        ][:30],
        "fallback": ["route_to_manual_review"],
        "expected_outputs": ["evidence_collection_tasks"],
        "trace": trace,
    }

    return {
        "risk_level": risk_level,
        "confidence": 70.0,
        "metrics": {
            "total_controls": len(control_status),
            "covered_controls": covered_count,
            "uncovered_controls": uncovered_count,
            "coverage_percent": coverage_pct,
        },
        "trace": trace,
        "plan": plan,
    }


_REASONING_DISPATCH = {
    "document_full_analysis": _reason_document_full_analysis,
    "gap_detect": _reason_gap_detect,
    "quality_analyze": _reason_quality_analyze,
    "review_prioritize": _reason_review_prioritize,
    "conflict_detect": _reason_conflict_detect,
    "regulatory_impact": _reason_regulatory_impact,
    # ComplyAgent — local dispatchers because the deployed Main GRC's
    # /agentic-orchestrator routes return 404 (running an older build).
    "evidence_link_suggest": _reason_evidence_link_suggest,
    "framework_evidence_gap": _reason_framework_evidence_gap,
}


# ---------------------------------------------------------------------------
# Public entry points
# ---------------------------------------------------------------------------
async def trigger_reasoning(
    module: str,
    task_key: str,
    payload: Optional[Dict[str, Any]] = None,
    requested_by: str = "agent_server",
) -> Dict[str, Any]:
    """Run reasoning locally and store a run + plan. Returns { run_id }."""
    payload = payload or {}
    intent = TASK_KEY_TO_INTENT.get(task_key, f"manual_trigger:{task_key}")
    run_id = _allocate_run_id()
    run = _new_run_record(
        run_id=run_id,
        module=module,
        intent=intent,
        task_key=task_key,
        payload=payload,
        requested_by=requested_by,
    )
    with _store_lock:
        _runs[run_id] = run
        _plans[run_id] = []
        _execution_logs[run_id] = []
        _persist_store_unlocked()

    # ComplyAgent reasoning lives in Main GRC. Forward the trigger and mirror
    # the result into the agent server's local store so the UI can display it
    # alongside policy runs without a second round-trip.
    if task_key in _COMPLY_AGENT_FORWARD_TASKS:
        try:
            logger.info(
                "[REASON] forward run_id=%s module=%s task_key=%s -> Main GRC",
                run_id, module, task_key,
            )
            grc_result = await grc_trigger_reasoning(module=module, task_key=task_key, payload=payload)
            grc_run_id = grc_result.get("run_id") or grc_result.get("id")
            with _store_lock:
                run["status"] = grc_result.get("status") or "completed"
                run["risk_level"] = grc_result.get("risk_level") or "low"
                run["confidence"] = float(grc_result.get("confidence") or 0.0)
                run["metrics"] = grc_result.get("metrics") or {}
                run["trace"] = grc_result.get("trace") or {"forwarded_to": "main_grc", "grc_run_id": grc_run_id}
                run["forwarded_grc_run_id"] = grc_run_id
                run["updated_at"] = datetime.utcnow().isoformat()
                _persist_store_unlocked()
            return {"run_id": run_id, "status": run["status"], "grc_run_id": grc_run_id}
        except Exception as exc:
            logger.exception("[REASON] forward FAILED run_id=%s task_key=%s error=%s", run_id, task_key, exc)
            with _store_lock:
                run["status"] = "failed"
                run["error"] = f"Main GRC forward failed: {exc}"
                run["updated_at"] = datetime.utcnow().isoformat()
                _persist_store_unlocked()
            return {"run_id": run_id, "status": "failed", "error": run["error"]}

    dispatcher = _REASONING_DISPATCH.get(task_key)
    if not dispatcher:
        with _store_lock:
            run["status"] = "failed"
            run["error"] = f"Unknown task_key: {task_key}"
            run["updated_at"] = datetime.utcnow().isoformat()
            _persist_store_unlocked()
        return {"run_id": run_id, "status": "failed", "error": run["error"]}

    try:
        logger.info(
            "[REASON] start run_id=%s module=%s task_key=%s payload=%s",
            run_id, module, task_key, json.dumps(payload, default=str)[:500],
        )
        result = await dispatcher(payload)
        logger.info(
            "[REASON] done run_id=%s task_key=%s risk=%s confidence=%s metrics=%s",
            run_id, task_key, result.get("risk_level"), result.get("confidence"), result.get("metrics"),
        )
    except Exception as exc:
        # Capture both the proximate error and the cause-chain so the UI can
        # show why the run failed without forcing the user into server logs.
        tb_lines = traceback.format_exception(type(exc), exc, exc.__traceback__)
        # Drop the harness frames; keep the last ~6 frames + the message.
        tb_short = "".join(tb_lines[-6:]) if tb_lines else ""
        cause = exc.__cause__ or exc.__context__
        cause_chain = f"caused by [{type(cause).__name__}] {cause}" if cause else ""
        logger.exception(
            "[REASON] FAILED run_id=%s task_key=%s exc_type=%s message=%s",
            run_id, task_key, type(exc).__name__, exc,
        )
        with _store_lock:
            run["status"] = "failed"
            run["error"] = str(exc)
            run["error_type"] = type(exc).__name__
            run["error_chain"] = cause_chain
            run["error_traceback"] = tb_short[-2000:]  # keep payload bounded
            run["updated_at"] = datetime.utcnow().isoformat()
            _persist_store_unlocked()
        return {"run_id": run_id, "status": "failed", "error": str(exc), "error_type": type(exc).__name__}

    plan = result["plan"]
    plan.setdefault("trace", {})
    plan["trace"]["orchestrator_run_id"] = run_id

    with _store_lock:
        run["status"] = "completed"
        run["risk_level"] = result["risk_level"]
        run["confidence"] = result["confidence"]
        run["metrics"] = result.get("metrics", {})
        run["trace"] = result["trace"]
        run["updated_at"] = datetime.utcnow().isoformat()
        required_approvals = int(plan.get("required_approvals") or 0)
        if required_approvals <= 0:
            run["approval_status"] = "auto"
        plan_record = dict(plan)
        plan_record["id"] = run_id
        plan_record["orchestrator_run_id"] = run_id
        _plans[run_id] = [plan_record]
        _persist_store_unlocked()

    return {"run_id": run_id, "status": "completed"}


def set_approval(
    run_id: int,
    approved: bool,
    comments: Optional[str] = None,
) -> Dict[str, Any]:
    with _store_lock:
        run = _runs.get(run_id)
        if not run:
            raise ValueError(f"Run {run_id} not found")
        run["approval_status"] = "approved" if approved else "rejected"
        run["approval_comments"] = comments or ""
        run["updated_at"] = datetime.utcnow().isoformat()
        _persist_store_unlocked()
        return dict(run)


async def trigger_execution(run_id: int, comments: Optional[str] = None) -> Dict[str, Any]:
    """Execute an approved plan by calling Main GRC CRUD endpoints for each action."""
    logger.info("[EXEC] request run_id=%s comments=%s", run_id, comments)
    with _store_lock:
        run = _runs.get(run_id)
        plans = list(_plans.get(run_id, []))
    if not run:
        logger.warning("[EXEC] missing run_id=%s", run_id)
        raise ValueError(f"Run {run_id} not found")
    if not plans:
        logger.warning("[EXEC] run has no plan run_id=%s", run_id)
        raise ValueError(f"Run {run_id} has no plan to execute")

    approval_required = int(plans[0].get("required_approvals") or 0) > 0
    if approval_required and run.get("approval_status") != "approved":
        logger.warning("[EXEC] blocked approval_required run_id=%s approval_status=%s", run_id, run.get("approval_status"))
        raise ValueError("Plan requires approval before execution")

    plan_dict = plans[0]
    raw_actions = list(plan_dict.get("actions", []) or [])

    # Backwards-compat rebuild: older ComplyAgent runs persisted their plan
    # before we started filtering link entries by `framework_control_id` —
    # which means the persisted plan can be empty even though the trace shows
    # dozens of framework_links / policy_links. In that case, regenerate the
    # action steps from the trace right now so the execute actually performs
    # the writes the user expected.
    trace = run.get("trace") or plan_dict.get("trace") or {}
    fw_links = trace.get("framework_links") or []
    p_links = trace.get("policy_links") or []
    is_evidence_run = (
        plan_dict.get("module") == "evidence"
        and plan_dict.get("intent") == "evidence_link_suggester"
    )
    if not raw_actions and is_evidence_run and (fw_links or p_links):
        evidence_id = trace.get("evidence_id") or run.get("payload", {}).get("evidence_id")
        rebuilt: List[Dict[str, Any]] = []
        for link in fw_links[:25]:
            if not link.get("clause_ref") or not link.get("framework_name"):
                continue
            rebuilt.append({
                "action_name": "evidence.execution.link_control",
                "parameters": {
                    "evidence_id": evidence_id,
                    "framework_id": link.get("framework_id"),
                    "framework_name": link.get("framework_name"),
                    "framework_control_id": link.get("framework_control_id"),
                    "control_ref": link.get("clause_ref"),
                    "confidence": link.get("confidence"),
                    "rationale": (link.get("rationale") or "")[:500],
                    "title": f"Link evidence to {link.get('framework_name','')} · {link.get('clause_ref','')}",
                },
                "requires_approval": float(link.get("confidence") or 0) < 0.7,
            })
        for plink in p_links[:25]:
            rebuilt.append({
                "action_name": "evidence.execution.link_policy_statement",
                "parameters": {
                    "evidence_id": evidence_id,
                    "document_id": plink.get("document_id"),
                    "policy_statement_id": plink.get("policy_statement_id"),
                    "statement_ref": plink.get("statement_ref"),
                    "title": f"Link evidence to policy {plink.get('document_title','')} · §{plink.get('statement_ref','')}",
                },
                "requires_approval": float(plink.get("confidence") or 0) < 0.7,
            })
        if rebuilt:
            logger.info(
                "[EXEC] rebuilt %d action(s) from trace for legacy run_id=%s "
                "(persisted plan was empty)", len(rebuilt), run_id,
            )
            raw_actions = rebuilt
            # Persist the rebuilt plan so a re-execute uses the same actions
            # and the activity page surfaces the correct count.
            with _store_lock:
                plan_dict["actions"] = rebuilt
                _persist_store_unlocked()

    actions = [ActionStep.model_validate(a) for a in raw_actions]
    logger.info("[EXEC] start run_id=%s action_count=%s actions=%s", run_id, len(actions), [a.action_name for a in actions])

    with _store_lock:
        run["status"] = "running"
        run["updated_at"] = datetime.utcnow().isoformat()
        _persist_store_unlocked()

    results = await execute_plan_steps(actions)
    for r in results:
        logger.info("[EXEC]   step run_id=%s action=%s status=%s", run_id, r.action_name, r.status)
    result_dicts = [r.model_dump() for r in results]
    all_ok = all(r.status in ("completed", "skipped") for r in results)
    final_status = "completed" if all_ok else "failed"

    with _store_lock:
        run["status"] = final_status
        run["updated_at"] = datetime.utcnow().isoformat()
        _execution_logs[run_id].extend(
            [
                {
                    "action_name": r.action_name,
                    "status": r.status,
                    "message": r.message,
                    "output": r.output,
                    "timestamp": datetime.utcnow().isoformat(),
                }
                for r in results
            ]
        )
        _persist_store_unlocked()

    logger.info("[EXEC] done run_id=%s final_status=%s", run_id, final_status)
    return {
        "run_id": run_id,
        "status": final_status,
        "comments": comments or "",
        "results": result_dicts,
    }
