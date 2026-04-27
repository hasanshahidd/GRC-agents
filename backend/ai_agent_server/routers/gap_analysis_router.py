"""Gap analysis router — standalone gap analysis endpoints.

These endpoints let you run gap analysis directly without going through
the full plan generation pipeline. Useful for quick analysis or
re-analyzing specific frameworks.
"""

from __future__ import annotations

import logging
from typing import List, Optional

from fastapi import APIRouter, HTTPException, Query

from ..grc_client import (
    get_document,
    get_framework_controls,
    get_gap_analysis_runs,
    get_gap_findings,
    get_uploaded_frameworks,
    trigger_gap_analysis,
)
from ..schemas.models import GapAnalysisResult, RunGapAnalysisRequest
from ..services.reasoning_service import run_full_gap_analysis

router = APIRouter(prefix="/gap-analysis", tags=["Gap Analysis"])
logger = logging.getLogger("ai_agent_server")


@router.post("/run", response_model=GapAnalysisResult)
async def run_gap_analysis_locally(payload: RunGapAnalysisRequest):
    """Run AI gap analysis locally on this agent server.

    Fetches the document and framework controls from GRC, then performs
    the analysis using the agent's own OpenAI connection.
    """
    try:
        # Fetch document
        doc_data = await get_document(payload.document_id)
        policy_text = doc_data.get("content", "")
        document_title = doc_data.get("title", "Untitled")

        if not policy_text:
            raise HTTPException(status_code=400, detail="Document has no content to analyze")

        # Resolve frameworks
        framework_ids = payload.framework_ids
        if not framework_ids:
            if payload.run_all:
                all_fws = await get_uploaded_frameworks()
                framework_ids = [fw["id"] for fw in all_fws if fw.get("is_active")]
            else:
                # Use document's mapped frameworks
                mapped = doc_data.get("framework_ids", [])
                framework_ids = mapped if mapped else []

        if not framework_ids:
            raise HTTPException(
                status_code=400,
                detail="No frameworks specified and document has no mapped frameworks. Pass framework_ids or set run_all=true.",
            )

        # Fetch controls
        frameworks_with_controls = []
        all_fws = await get_uploaded_frameworks()
        for fw_id in framework_ids:
            controls = await get_framework_controls(fw_id)
            fw_info = next((f for f in all_fws if f["id"] == fw_id), {})
            frameworks_with_controls.append({
                "id": fw_id,
                "name": fw_info.get("name", f"Framework {fw_id}"),
                "controls": controls,
            })

        # Run analysis
        result = run_full_gap_analysis(
            policy_text=policy_text,
            document_id=payload.document_id,
            document_title=document_title,
            frameworks=frameworks_with_controls,
        )

        return result
    except HTTPException:
        raise
    except Exception as exc:
        logger.exception("Gap analysis failed: %s", exc)
        raise HTTPException(status_code=500, detail=f"Gap analysis failed: {exc}") from exc


@router.post("/run-on-grc")
async def run_gap_analysis_on_grc(payload: RunGapAnalysisRequest):
    """Trigger gap analysis on the main GRC server (proxy).

    Use this when you want findings persisted in the GRC database.
    """
    try:
        result = await trigger_gap_analysis(
            document_id=payload.document_id,
            framework_ids=payload.framework_ids,
            run_all=payload.run_all,
        )
        return result
    except Exception as exc:
        logger.exception("GRC gap analysis trigger failed: %s", exc)
        raise HTTPException(status_code=500, detail=f"Failed to trigger GRC gap analysis: {exc}") from exc


@router.get("/history/{document_id}")
async def get_gap_analysis_history(document_id: int):
    """Get gap analysis run history for a document from GRC."""
    try:
        runs = await get_gap_analysis_runs(document_id)
        return {"document_id": document_id, "runs": runs}
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Failed to fetch history: {exc}") from exc


@router.get("/findings/{document_id}")
async def get_document_findings(
    document_id: int,
    run_id: Optional[int] = Query(None),
):
    """Get gap findings for a document from GRC."""
    try:
        findings = await get_gap_findings(document_id, run_id)
        return {"document_id": document_id, "findings": findings}
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Failed to fetch findings: {exc}") from exc


@router.get("/frameworks")
async def list_available_frameworks():
    """List all available frameworks from GRC."""
    try:
        frameworks = await get_uploaded_frameworks()
        return {
            "frameworks": [
                {
                    "id": fw.get("id"),
                    "name": fw.get("name"),
                    "source_organization": fw.get("source_organization"),
                    "is_active": fw.get("is_active"),
                    "upload_status": fw.get("upload_status"),
                    "control_count": fw.get("parsed_controls_count", 0),
                }
                for fw in frameworks
            ]
        }
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Failed to fetch frameworks: {exc}") from exc
