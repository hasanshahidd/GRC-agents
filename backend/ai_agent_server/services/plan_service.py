"""Plan service — the main orchestration brain of the AI agent server.

Flow:
  1. Receive a document + framework selection
  2. Fetch document content & framework controls from GRC
  3. Run AI reasoning (gap analysis) locally
  4. Build an execution plan from the findings
  5. (Optionally) auto-execute the plan by calling GRC APIs
  6. Store run state in memory (or return to caller)
"""

from __future__ import annotations

import logging
from datetime import datetime
from typing import Any, Dict, List, Optional
from uuid import uuid4

from ..grc_client import (
    get_document,
    get_framework_controls,
    get_uploaded_frameworks,
)
from ..schemas.models import (
    ActionPlan,
    ExecutePlanResponse,
    ExecutionStepResult,
    GapAnalysisResult,
    PlanResponse,
)
from .execution_service import execute_plan_steps
from .reasoning_service import (
    build_execution_plan_from_gaps,
    generate_remediation_plan,
    run_full_gap_analysis,
)

logger = logging.getLogger("ai_agent_server")

# In-memory store for runs (in production, use Redis or DB)
_runs: Dict[str, Dict[str, Any]] = {}
_session_counter = 0
_int_id_index: Dict[int, str] = {}


def _allocate_session_id() -> int:
    global _session_counter
    _session_counter += 1
    return _session_counter


def _register_numeric_id(run: Dict[str, Any]) -> None:
    sid = run.get("id")
    if isinstance(sid, int):
        _int_id_index[sid] = run["run_id"]


def _resolve_run_key(identifier: Any) -> Optional[str]:
    """Accept either a UUID string or an integer session id and return the UUID key."""
    if identifier is None:
        return None
    if isinstance(identifier, int):
        return _int_id_index.get(identifier)
    key = str(identifier)
    if key in _runs:
        return key
    try:
        int_val = int(key)
    except (TypeError, ValueError):
        return None
    return _int_id_index.get(int_val)


def get_run(run_id: Any) -> Optional[Dict[str, Any]]:
    key = _resolve_run_key(run_id)
    if not key:
        return None
    return _runs.get(key)


def list_runs(limit: int = 50) -> List[Dict[str, Any]]:
    runs = sorted(_runs.values(), key=lambda r: r.get("created_at", ""), reverse=True)
    return runs[:limit]


def delete_run(run_id: Any) -> bool:
    key = _resolve_run_key(run_id)
    if not key:
        return False
    run = _runs.pop(key, None)
    if run is None:
        return False
    sid = run.get("id")
    if isinstance(sid, int):
        _int_id_index.pop(sid, None)
    return True


def set_run_approval(
    run_id: Any,
    approval_status: str,
    comments: Optional[str] = None,
) -> Optional[Dict[str, Any]]:
    run = get_run(run_id)
    if not run:
        return None

    run["approval_status"] = approval_status
    run["approval_comments"] = comments or ""
    run["approval_updated_at"] = datetime.utcnow().isoformat()
    return run


def append_execution_log(
    run_id: Any,
    message: str,
    level: str = "info",
    data: Optional[Dict[str, Any]] = None,
) -> None:
    run = get_run(run_id)
    if not run:
        return
    logs = run.setdefault("execution_logs", [])
    logs.append({
        "timestamp": datetime.utcnow().isoformat(),
        "level": level,
        "message": message,
        "data": data or {},
    })


def create_placeholder_run(
    document_id: Optional[int],
    intent: str,
    module: str = "policy",
    framework_ids: Optional[List[int]] = None,
    trigger_type: str = "manual",
    trigger_source: Optional[str] = None,
    context: Optional[Dict[str, Any]] = None,
    risk_level: str = "medium",
) -> Dict[str, Any]:
    run_id = str(uuid4())
    session_id = _allocate_session_id()
    plan = {
        "plan_id": f"plan-{run_id[:8]}",
        "module": module,
        "intent": intent,
        "risk_level": risk_level,
        "confidence": 0.0,
        "required_approvals": 1 if risk_level != "low" else 0,
        "actions": [],
        "fallback": ["Awaiting full analysis execution"],
        "expected_outputs": ["Run registered in reasoning mode"],
        "trace": {
            "mode": "reasoning_placeholder",
            "document_id": document_id,
            "selected_framework_ids": framework_ids or [],
            "trigger_type": trigger_type,
            "trigger_source": trigger_source,
            "context": context or {},
            "why_this_matters": "Placeholder run — full reasoning pipeline can run on demand via triggers/manual/reasoning.",
        },
    }
    run = {
        "id": session_id,
        "session_number": session_id,
        "run_id": run_id,
        "module": module,
        "document_id": document_id,
        "document_title": f"Document #{document_id}" if document_id else None,
        "intent": intent,
        "risk_level": risk_level,
        "confidence": 0.0,
        "status": "pending",
        "approval_status": "pending" if plan["required_approvals"] > 0 else "not_required",
        "trigger_type": trigger_type,
        "trigger_source": trigger_source,
        "plan": plan,
        "gap_analysis": {
            "document_id": document_id,
            "document_title": f"Document #{document_id}" if document_id else None,
            "frameworks_analyzed": len(framework_ids or []),
            "total_clauses": 0,
            "actionable_gaps": 0,
            "compliance_coverage": 0.0,
            "framework_results": [],
        },
        "execution_results": [],
        "execution_logs": [],
        "created_at": datetime.utcnow().isoformat(),
    }
    _runs[run_id] = run
    _register_numeric_id(run)
    return run


async def generate_plan(
    document_id: int,
    framework_ids: Optional[List[int]] = None,
    intent: str = "document_full_analysis",
    auto_execute: bool = False,
) -> PlanResponse:
    """Full pipeline: fetch data -> reason -> build plan -> optionally execute."""
    run_id = str(uuid4())

    # 1. Fetch document from GRC
    logger.info("Fetching document %s from GRC...", document_id)
    doc_data = await get_document(document_id)
    document_title = doc_data.get("title", "Untitled Policy")
    policy_text = doc_data.get("content", "")

    if not policy_text:
        raise ValueError(f"Document {document_id} has no content to analyze")

    # 2. Resolve frameworks
    if not framework_ids:
        all_frameworks = await get_uploaded_frameworks()
        framework_ids = [fw["id"] for fw in all_frameworks if fw.get("is_active")]
        if not framework_ids:
            raise ValueError("No active frameworks found. Upload a framework first.")

    # 3. Fetch controls for each framework
    frameworks_with_controls: List[Dict[str, Any]] = []
    for fw_id in framework_ids:
        try:
            controls = await get_framework_controls(fw_id)
            all_fws = await get_uploaded_frameworks()
            fw_info = next((f for f in all_fws if f["id"] == fw_id), {})
            frameworks_with_controls.append({
                "id": fw_id,
                "name": fw_info.get("name", f"Framework {fw_id}"),
                "controls": controls,
            })
        except Exception as exc:
            logger.warning("Could not fetch controls for framework %s: %s", fw_id, exc)

    if not frameworks_with_controls:
        raise ValueError("Could not load controls for any of the selected frameworks")

    # 4. Run AI gap analysis locally
    logger.info("Running AI gap analysis for document %s against %d frameworks...", document_id, len(frameworks_with_controls))
    gap_result = run_full_gap_analysis(
        policy_text=policy_text,
        document_id=document_id,
        document_title=document_title,
        frameworks=frameworks_with_controls,
    )

    # 5. Build execution plan
    plan = build_execution_plan_from_gaps(
        document_id=document_id,
        document_title=document_title,
        gap_result=gap_result,
        framework_ids=framework_ids,
    )

    # Store run
    session_id = _allocate_session_id()
    plan_dump = plan.model_dump()
    _runs[run_id] = {
        "id": session_id,
        "session_number": session_id,
        "run_id": run_id,
        "module": plan_dump.get("module", "policy"),
        "document_id": document_id,
        "document_title": document_title,
        "intent": intent,
        "risk_level": plan_dump.get("risk_level", "low"),
        "confidence": float(plan_dump.get("confidence", 0.0)),
        "status": "completed" if not auto_execute else "running",
        "approval_status": "pending" if plan_dump.get("required_approvals", 0) > 0 else "not_required",
        "plan": plan_dump,
        "gap_analysis": gap_result.model_dump(),
        "execution_results": [],
        "execution_logs": [],
        "created_at": datetime.utcnow().isoformat(),
    }
    _register_numeric_id(_runs[run_id])

    # 6. Auto-execute if requested
    if auto_execute:
        logger.info("Auto-executing plan %s...", run_id)
        exec_results = await execute_plan_steps(plan.actions)
        _runs[run_id]["execution_results"] = [r.model_dump() for r in exec_results]
        all_ok = all(r.status in ("completed", "skipped") for r in exec_results)
        _runs[run_id]["status"] = "completed" if all_ok else "failed"

    return PlanResponse(
        run_id=run_id,
        status=_runs[run_id]["status"],
        plan=plan,
        gap_analysis=gap_result,
    )


async def execute_existing_plan(
    run_id: Any,
    step_names: Optional[List[str]] = None,
) -> ExecutePlanResponse:
    """Execute a previously generated plan (or specific steps)."""
    run = get_run(run_id)
    if not run:
        raise ValueError(f"Run {run_id} not found")

    if run.get("approval_status") == "rejected":
        raise ValueError("Cannot execute a rejected run")

    if run.get("approval_status") == "pending" and run.get("plan", {}).get("required_approvals", 0) > 0:
        raise ValueError("Run is awaiting approval and cannot be executed yet")

    plan = ActionPlan.model_validate(run["plan"])
    steps = plan.actions

    if step_names:
        steps = [s for s in steps if s.action_name in step_names]

    run["status"] = "running"
    append_execution_log(run["run_id"], f"Execution started ({len(steps)} steps)")

    results = await execute_plan_steps(steps)
    run["execution_results"] = [r.model_dump() for r in results]

    for r in results:
        append_execution_log(
            run["run_id"],
            f"Step '{r.action_name}' => {r.status}",
            level="info" if r.status != "failed" else "error",
            data={"message": r.message, "output_keys": list((r.output or {}).keys())},
        )

    all_ok = all(r.status in ("completed", "skipped") for r in results)
    run["status"] = "completed" if all_ok else "failed"
    append_execution_log(run["run_id"], f"Execution finished with status={run['status']}")

    return ExecutePlanResponse(
        run_id=run["run_id"],
        status=run["status"],
        results=results,
    )


async def get_remediation_suggestions(
    document_id: int,
    run_id: Optional[str] = None,
) -> List[Dict[str, Any]]:
    """Get AI-generated remediation suggestions from gap findings."""
    run = None
    if run_id:
        run = _runs.get(run_id)

    if not run:
        # Find latest run for this document
        for r in sorted(_runs.values(), key=lambda x: x.get("created_at", ""), reverse=True):
            if r.get("document_id") == document_id:
                run = r
                break

    if not run or not run.get("gap_analysis"):
        raise ValueError("No gap analysis results found. Run gap analysis first.")

    gap_data = run["gap_analysis"]
    all_findings: List[Dict[str, Any]] = []
    for fw_result in gap_data.get("framework_results", []):
        for finding in fw_result.get("findings", []):
            finding["framework_name"] = fw_result.get("framework_name", "")
            all_findings.append(finding)

    return generate_remediation_plan(
        document_title=run.get("document_title", ""),
        gap_findings=all_findings,
    )
