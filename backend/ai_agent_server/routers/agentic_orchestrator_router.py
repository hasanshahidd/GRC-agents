"""Agentic orchestrator router — exposes the endpoints the frontend calls.

All state is local to the agent server. The frontend sees these as the
"agentic orchestrator" surface. Execution step calls Main GRC for
concrete CRUD operations; everything else stays on the agent server.
"""

from __future__ import annotations

import logging
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Body, HTTPException, Query
from pydantic import BaseModel, Field

from ..services.agentic_orchestrator_service import (
    approval_chains_snapshot,
    count_pending_approvals,
    delete_run,
    get_run_detail,
    handoff_bundle,
    latest_run_for_document,
    list_runs,
    runs_by_document,
    set_approval,
    trigger_execution,
    trigger_reasoning,
)

logger = logging.getLogger("ai_agent_server")


# ---------------------------------------------------------------------------
# Request models
# ---------------------------------------------------------------------------
class ManualReasoningRequest(BaseModel):
    module: str = Field(default="policy")
    task_key: str
    payload: Dict[str, Any] = Field(default_factory=dict)


class ManualExecutionRequest(BaseModel):
    run_id: int


class ApproveRequest(BaseModel):
    approved: bool
    comments: Optional[str] = None


class ExecuteRequest(BaseModel):
    comments: Optional[str] = None


class GeneratePlanRequest(BaseModel):
    module: str = Field(default="policy")
    intent: str = "document_full_analysis"
    trigger_type: Optional[str] = "manual"
    trigger_source: Optional[str] = "agent_server"
    context: Dict[str, Any] = Field(default_factory=dict)


# ---------------------------------------------------------------------------
# /agentic-orchestrator/* routes
# ---------------------------------------------------------------------------
orchestrator_router = APIRouter(prefix="/agentic-orchestrator", tags=["Agentic Orchestrator"])


@orchestrator_router.get("/runs")
async def get_runs(limit: int = Query(50, ge=1, le=200)) -> List[Dict[str, Any]]:
    return list_runs(limit=limit)


@orchestrator_router.get("/runs/{run_id}")
async def get_run(run_id: int) -> Dict[str, Any]:
    detail = get_run_detail(run_id)
    if not detail:
        raise HTTPException(status_code=404, detail=f"Run {run_id} not found")
    return detail


@orchestrator_router.delete("/runs/{run_id}")
async def remove_run(run_id: int) -> Dict[str, Any]:
    if not delete_run(run_id):
        raise HTTPException(status_code=404, detail=f"Run {run_id} not found")
    return {"status": "deleted", "run_id": run_id}


@orchestrator_router.post("/triggers/manual/reasoning")
async def manual_reasoning(payload: ManualReasoningRequest) -> Dict[str, Any]:
    try:
        result = await trigger_reasoning(
            module=payload.module,
            task_key=payload.task_key,
            payload=payload.payload,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        logger.exception("Manual reasoning trigger failed: %s", exc)
        raise HTTPException(status_code=500, detail=f"Reasoning failed: {exc}") from exc
    return result


@orchestrator_router.post("/triggers/manual/execution")
async def manual_execution(payload: ManualExecutionRequest) -> Dict[str, Any]:
    try:
        return await trigger_execution(payload.run_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        logger.exception("Manual execution trigger failed: %s", exc)
        raise HTTPException(status_code=500, detail=f"Execution failed: {exc}") from exc


@orchestrator_router.post("/plans/generate")
async def generate_plan(payload: GeneratePlanRequest) -> Dict[str, Any]:
    task_key = payload.intent or "document_full_analysis"
    try:
        result = await trigger_reasoning(
            module=payload.module,
            task_key=task_key,
            payload=payload.context,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        logger.exception("Plan generation failed: %s", exc)
        raise HTTPException(status_code=500, detail=f"Plan generation failed: {exc}") from exc

    run_id = result.get("run_id")
    detail = get_run_detail(run_id) if run_id else None
    if not detail:
        return result
    return {
        "run_id": run_id,
        "status": result.get("status"),
        "run": detail["run"],
        "plans": detail["plans"],
    }


@orchestrator_router.post("/plans/{run_id}/approve")
async def approve_plan(run_id: int, payload: ApproveRequest = Body(...)) -> Dict[str, Any]:
    try:
        run = set_approval(run_id, approved=payload.approved, comments=payload.comments)
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return {"run_id": run_id, "approval_status": run["approval_status"]}


@orchestrator_router.post("/plans/{run_id}/execute")
async def execute_plan(run_id: int, payload: ExecuteRequest = Body(default=None)) -> Dict[str, Any]:
    try:
        return await trigger_execution(run_id, comments=(payload.comments if payload else None))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        logger.exception("Plan execution failed: %s", exc)
        raise HTTPException(status_code=500, detail=f"Execution failed: {exc}") from exc


# ---------------------------------------------------------------------------
# /agentic-orchestrator/handoff — Main GRC consumes reasoning results here
# when a user upgrades from the free website agents to the paid execution
# surface. This is a read-only contract; no state is mutated.
# ---------------------------------------------------------------------------
@orchestrator_router.get("/runs/{run_id}/handoff")
async def run_handoff(run_id: int) -> Dict[str, Any]:
    bundle = handoff_bundle(run_id)
    if not bundle:
        raise HTTPException(status_code=404, detail=f"Run {run_id} not found")
    return bundle


@orchestrator_router.get("/handoff/document/{document_id}")
async def document_handoff_index(
    document_id: int,
    task_key: Optional[str] = Query(default=None),
) -> Dict[str, Any]:
    """All reasoning runs for a Main GRC document, plus a `latest` pointer.

    Main GRC execution pages call this with the document id the user is on,
    pick the run they want, then fetch the full bundle from `/runs/{id}/handoff`.
    """
    all_runs = runs_by_document(document_id)
    latest = latest_run_for_document(document_id, task_key=task_key)
    return {
        "document_id": document_id,
        "task_key_filter": task_key,
        "total": len(all_runs),
        "latest_run_id": latest.get("id") if latest else None,
        "runs": [
            {
                "id": r.get("id"),
                "task_key": r.get("task_key"),
                "intent": r.get("intent"),
                "status": r.get("status"),
                "risk_level": r.get("risk_level"),
                "approval_status": r.get("approval_status"),
                "confidence": r.get("confidence"),
                "created_at": r.get("created_at"),
            }
            for r in all_runs
        ],
    }


# ---------------------------------------------------------------------------
# /agentic/* routes (approvals visibility)
# ---------------------------------------------------------------------------
agentic_router = APIRouter(prefix="/agentic", tags=["Agentic Orchestrator"])


@agentic_router.get("/pending-approvals/count")
async def pending_approvals_count() -> Dict[str, int]:
    return {"count": count_pending_approvals()}


@agentic_router.get("/approval-chains")
async def approval_chains() -> Dict[str, Any]:
    return {"chains": approval_chains_snapshot()}
