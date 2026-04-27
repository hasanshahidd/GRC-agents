"""Main agent router — plan generation, execution, and run management."""

from __future__ import annotations

import logging
from typing import List, Optional

from fastapi import APIRouter, HTTPException, Query

from ..schemas.models import (
    AgentRunSummary,
    ExecutePlanRequest,
    ExecutePlanResponse,
    GeneratePlanRequest,
    PlanResponse,
)
from ..services.plan_service import (
    execute_existing_plan,
    generate_plan,
    get_remediation_suggestions,
    get_run,
    list_runs,
)

router = APIRouter(prefix="/agent", tags=["AI Agent"])
logger = logging.getLogger("ai_agent_server")


@router.post("/plans/generate", response_model=PlanResponse)
async def generate_action_plan(payload: GeneratePlanRequest):
    """Generate an AI-driven action plan from gap analysis.

    1. Fetches document + frameworks from the GRC server
    2. Runs AI reasoning (gap analysis) locally
    3. Builds an execution plan with remediation steps
    4. Optionally auto-executes the plan
    """
    try:
        result = await generate_plan(
            document_id=payload.document_id,
            framework_ids=payload.framework_ids,
            intent=payload.intent,
            auto_execute=payload.auto_execute,
        )
        return result
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        logger.exception("Plan generation failed: %s", exc)
        raise HTTPException(status_code=500, detail=f"Plan generation failed: {exc}") from exc


@router.post("/plans/{run_id}/execute", response_model=ExecutePlanResponse)
async def execute_plan(run_id: str, payload: ExecutePlanRequest):
    """Execute a previously generated plan (or specific steps)."""
    try:
        result = await execute_existing_plan(
            run_id=run_id,
            step_names=payload.steps,
        )
        return result
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except Exception as exc:
        logger.exception("Plan execution failed: %s", exc)
        raise HTTPException(status_code=500, detail=f"Execution failed: {exc}") from exc


@router.get("/runs")
async def get_agent_runs(limit: int = Query(50, ge=1, le=200)):
    """List all agent runs."""
    runs = list_runs(limit=limit)
    return [
        AgentRunSummary(
            run_id=r["run_id"],
            document_id=r.get("document_id"),
            intent=r.get("intent", ""),
            status=r.get("status", "pending"),
            risk_level=r.get("plan", {}).get("risk_level", "low"),
            confidence=r.get("plan", {}).get("confidence", 0.0),
            created_at=r.get("created_at", ""),
            gap_summary={
                "frameworks_analyzed": r.get("gap_analysis", {}).get("frameworks_analyzed", 0),
                "total_clauses": r.get("gap_analysis", {}).get("total_clauses", 0),
                "actionable_gaps": r.get("gap_analysis", {}).get("actionable_gaps", 0),
                "compliance_coverage": r.get("gap_analysis", {}).get("compliance_coverage", 0.0),
            }
            if r.get("gap_analysis")
            else None,
        )
        for r in runs
    ]


@router.get("/runs/{run_id}")
async def get_agent_run_detail(run_id: str):
    """Get full detail of an agent run including plan, gap analysis, and execution results."""
    run = get_run(run_id)
    if not run:
        raise HTTPException(status_code=404, detail=f"Run {run_id} not found")
    return run


@router.get("/runs/{run_id}/remediation")
async def get_run_remediation(run_id: str):
    """Get AI-generated remediation suggestions for a run's gap findings."""
    run = get_run(run_id)
    if not run:
        raise HTTPException(status_code=404, detail=f"Run {run_id} not found")
    try:
        suggestions = await get_remediation_suggestions(
            document_id=run.get("document_id", 0),
            run_id=run_id,
        )
        return {"run_id": run_id, "remediation_plan": suggestions}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
