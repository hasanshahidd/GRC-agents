"""Execution router — direct policy action execution endpoints.

These let you trigger individual policy actions (parse, draft, review, etc.)
without going through the full plan pipeline.
"""

from __future__ import annotations

import logging
from typing import Any, Dict

from fastapi import APIRouter, HTTPException

from ..grc_client import (
    generate_policy_draft,
    parse_policy_statements,
    start_review_workflow,
    trigger_gap_analysis,
)
from ..schemas.models import ExecutePolicyActionRequest, ExecutionStepResult

router = APIRouter(prefix="/execute", tags=["Policy Execution"])
logger = logging.getLogger("ai_agent_server")


@router.post("/action", response_model=ExecutionStepResult)
async def execute_policy_action(payload: ExecutePolicyActionRequest):
    """Execute a single policy action by calling the GRC server.

    Supported actions:
    - policy.execution.parse_and_link_mapper
    - policy.execution.gap_analysis_runner
    - policy.execution.auto_draft_generator
    - policy.execution.review_workflow_initiator
    """
    action = payload.action_name
    params = {**payload.parameters}
    if payload.document_id:
        params["document_id"] = payload.document_id

    try:
        if action == "policy.execution.parse_and_link_mapper":
            doc_id = params.get("document_id")
            if not doc_id:
                raise ValueError("document_id required")
            result = await parse_policy_statements(int(doc_id))

        elif action == "policy.execution.gap_analysis_runner":
            doc_id = params.get("document_id")
            if not doc_id:
                raise ValueError("document_id required")
            result = await trigger_gap_analysis(
                document_id=int(doc_id),
                framework_ids=params.get("framework_ids"),
                run_all=bool(params.get("run_all", False)),
            )

        elif action == "policy.execution.auto_draft_generator":
            result = await generate_policy_draft(
                doc_type=params.get("doc_type", "policy"),
                title=params.get("title", "AI-Generated Draft"),
                framework_ids=params.get("framework_ids"),
                description=params.get("description"),
            )

        elif action == "policy.execution.review_workflow_initiator":
            doc_id = params.get("document_id")
            if not doc_id:
                raise ValueError("document_id required")
            result = await start_review_workflow(
                document_id=int(doc_id),
                review_type=params.get("review_type", "periodic"),
            )

        else:
            raise HTTPException(
                status_code=400,
                detail=f"Unknown action: {action}. Use one of: parse_and_link_mapper, gap_analysis_runner, auto_draft_generator, review_workflow_initiator",
            )

        return ExecutionStepResult(
            action_name=action,
            status="completed",
            message=f"Successfully executed {action}",
            output=result if isinstance(result, dict) else {"result": result},
        )

    except HTTPException:
        raise
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        logger.exception("Action execution failed: %s", exc)
        raise HTTPException(status_code=500, detail=f"Execution failed: {exc}") from exc


@router.post("/parse/{document_id}")
async def parse_document(document_id: int):
    """Shortcut: Parse policy statements for a document."""
    try:
        result = await parse_policy_statements(document_id)
        return {"document_id": document_id, "status": "completed", "result": result}
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@router.post("/draft")
async def generate_draft(
    doc_type: str = "policy",
    title: str = "AI-Generated Policy",
    framework_ids: str = "",
    description: str = "",
):
    """Shortcut: Generate an AI policy draft."""
    fw_ids = [int(x) for x in framework_ids.split(",") if x.strip()] if framework_ids else None
    try:
        result = await generate_policy_draft(
            doc_type=doc_type,
            title=title,
            framework_ids=fw_ids,
            description=description or None,
        )
        return {"status": "completed", "result": result}
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@router.post("/review/{document_id}")
async def start_review(document_id: int, review_type: str = "periodic"):
    """Shortcut: Start a review workflow for a document."""
    try:
        result = await start_review_workflow(document_id, review_type)
        return {"document_id": document_id, "status": "completed", "result": result}
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
