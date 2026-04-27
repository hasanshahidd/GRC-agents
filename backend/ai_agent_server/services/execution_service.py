"""Execution service — executes policy actions by calling back to the GRC server.

Each action in a plan is dispatched to the corresponding GRC API endpoint.
The agent server acts as an orchestrator: it decides WHAT to do (reasoning)
and then tells the GRC server to DO it (execution via API calls).
"""

from __future__ import annotations

import logging
from typing import Any, Dict, List

from ..grc_client import (
    _request as grc_raw_request,
    generate_policy_draft,
    get_document_policy_statements,
    get_framework_controls,
    get_uploaded_frameworks,
    list_documents,
    parse_policy_statements,
    start_review_workflow,
    trigger_execution,
    trigger_gap_analysis,
    update_gap_finding,
)
from ..schemas.models import ActionStep, ExecutionStepResult

logger = logging.getLogger("ai_agent_server")


async def execute_action_step(step: ActionStep) -> ExecutionStepResult:
    """Execute a single action step by dispatching to the appropriate GRC endpoint."""
    action = step.action_name
    params = step.parameters

    try:
        if action == "policy.execution.parse_and_link_mapper":
            result = await _exec_parse_and_link(params)
        elif action == "policy.execution.gap_analysis_runner":
            result = await _exec_gap_analysis(params)
        elif action == "policy.execution.auto_draft_generator":
            result = await _exec_auto_draft(params)
        elif action == "policy.execution.review_workflow_initiator":
            result = await _exec_review_workflow(params)
        elif action == "policy.execution.version_diff_generator":
            result = await _exec_version_diff(params)
        elif action == "policy.execution.attestation_campaign_launcher":
            result = await _exec_attestation(params)
        elif action == "evidence.execution.link_control":
            result = await _exec_link_control(params)
        elif action == "evidence.execution.link_policy_statement":
            result = await _exec_link_policy_statement(params)
        elif action == "framework.execution.request_evidence":
            result = await _exec_request_evidence(params)
        else:
            return ExecutionStepResult(
                action_name=action,
                status="skipped",
                message=f"Unknown action: {action}",
                output={},
            )

        return ExecutionStepResult(
            action_name=action,
            status="completed",
            message=f"Successfully executed {action}",
            output=result,
        )
    except Exception as exc:
        logger.exception("Action %s failed: %s", action, exc)
        return ExecutionStepResult(
            action_name=action,
            status="failed",
            message=str(exc),
            output={},
        )


async def execute_plan_steps(steps: List[ActionStep]) -> List[ExecutionStepResult]:
    """Execute a sequence of action steps in order, with a small inter-step
    delay so we don't overwhelm Main GRC's evidence-create + OCR pipeline
    when a framework-coverage plan dispatches 30 writes back-to-back.
    """
    import asyncio as _asyncio
    results: List[ExecutionStepResult] = []
    write_heavy = {
        "evidence.execution.link_control",
        "evidence.execution.link_policy_statement",
        "framework.execution.request_evidence",
    }
    for idx, step in enumerate(steps):
        if idx > 0 and step.action_name in write_heavy:
            # ~250ms breather between consecutive writes. Empirically, sustained
            # 30+ creates with no gap will trigger Main GRC 500s even with
            # otherwise-valid bodies. The retry-with-backoff inside each
            # executor catches stragglers; this keeps us from needing it as
            # often.
            await _asyncio.sleep(0.25)
        logger.info("Executing step: %s", step.action_name)
        result = await execute_action_step(step)
        results.append(result)

        # Stop on failure unless it's a non-critical step
        if result.status == "failed" and step.requires_approval:
            logger.warning("Critical step failed, halting execution: %s", step.action_name)
            break

    return results


# ---------------------------------------------------------------------------
# Individual action executors (call GRC API)
# ---------------------------------------------------------------------------
async def _exec_parse_and_link(params: Dict[str, Any]) -> Dict[str, Any]:
    document_id = params.get("document_id")
    if not document_id:
        raise ValueError("document_id is required for parse_and_link")
    return await parse_policy_statements(int(document_id))


async def _exec_gap_analysis(params: Dict[str, Any]) -> Dict[str, Any]:
    document_id = params.get("document_id")
    if not document_id:
        raise ValueError("document_id is required for gap_analysis")
    framework_ids = params.get("framework_ids")
    return await trigger_gap_analysis(
        document_id=int(document_id),
        framework_ids=framework_ids,
        run_all=bool(params.get("run_all", False)),
    )


async def _exec_auto_draft(params: Dict[str, Any]) -> Dict[str, Any]:
    doc_type = params.get("doc_type", "policy")
    title = params.get("title", "AI-Generated Policy Draft")
    framework_ids = params.get("framework_ids")
    description = params.get("description")
    return await generate_policy_draft(
        doc_type=doc_type,
        title=title,
        framework_ids=framework_ids,
        description=description,
    )


async def _exec_review_workflow(params: Dict[str, Any]) -> Dict[str, Any]:
    document_id = params.get("document_id")
    if not document_id:
        raise ValueError("document_id is required for review_workflow")
    review_type = params.get("review_type", "periodic")
    return await start_review_workflow(int(document_id), review_type)


async def _exec_version_diff(params: Dict[str, Any]) -> Dict[str, Any]:
    # Version diff is handled within GRC; we proxy via the orchestrator
    return {"status": "delegated", "message": "Version diff delegated to GRC orchestrator"}


async def _exec_attestation(params: Dict[str, Any]) -> Dict[str, Any]:
    # Attestation campaigns are handled within GRC; we proxy via the orchestrator
    return {"status": "delegated", "message": "Attestation campaign delegated to GRC orchestrator"}


# ---------------------------------------------------------------------------
# ComplyAgent action executors — write the AI-suggested links into Main GRC.
# Without these, "Execute Run" was silently a no-op for ComplyAgent runs and
# the user saw empty fields in /gap-analysis after execute.
# ---------------------------------------------------------------------------
async def _exec_link_control(params: Dict[str, Any]) -> Dict[str, Any]:
    """Write a single AI-suggested evidence-to-framework-control link into Main GRC.

    Uses the dedicated /links/{evidence_id}/link-from-ai endpoint which is
    designed for confirming AI suggestions: it accepts framework_name +
    control_id (clause ref like "5.5.18.c") and resolves the underlying
    parsed_control_id internally. The plain /links/{id}/controls endpoint
    needs the FrameworkControl table primary key, which we don't have —
    /framework-upload/parser returns ParsedFrameworkControl rows whose
    ids are not the same.
    """
    evidence_id = params.get("evidence_id")
    framework_name = params.get("framework_name")
    framework_id = params.get("framework_id")
    control_ref = params.get("control_ref") or params.get("clause_ref") or params.get("control_id")
    # Backwards compat: legacy action plans only carried framework_id, not the
    # name. Resolve the name from id at execute time so old runs still work.
    if not framework_name and framework_id:
        try:
            all_fws = await get_uploaded_frameworks()
            fw = next((f for f in all_fws if int(f.get("id") or 0) == int(framework_id)), None)
            if fw:
                framework_name = fw.get("name")
                logger.info(
                    "[EXEC] resolved framework_name=%r from framework_id=%s (legacy plan)",
                    framework_name, framework_id,
                )
        except Exception as exc:
            logger.warning("[EXEC] could not resolve framework_name from id=%s: %s", framework_id, exc)
    if not evidence_id or not framework_name or not control_ref:
        raise ValueError(
            "evidence.execution.link_control requires evidence_id, framework_name (or framework_id), and control_ref"
        )
    body = {
        "framework_name": str(framework_name),
        "control_id": str(control_ref),
        "clause_reference": str(control_ref),
        "confidence": float(params.get("confidence") or 0) or None,
        "matching_rationale": (params.get("rationale") or params.get("matching_rationale") or "")[:500] or None,
    }
    # Strip None values so the upstream Pydantic model doesn't choke.
    body = {k: v for k, v in body.items() if v is not None}
    resp = await grc_raw_request(
        "POST", f"/evidence-mgmt/links/{int(evidence_id)}/link-from-ai", json_body=body
    )
    resp.raise_for_status()
    data = resp.json()
    logger.info(
        "[EXEC] linked evidence %s to %s · %s -> %s",
        evidence_id, framework_name, control_ref,
        data.get("status") or data.get("message") or "ok",
    )
    return data


async def _exec_link_policy_statement(params: Dict[str, Any]) -> Dict[str, Any]:
    evidence_id = params.get("evidence_id")
    policy_statement_id = params.get("policy_statement_id")
    # Backwards compatibility: older runs only persisted document_id +
    # statement_ref. Resolve the policy_statement_id at execute time.
    if not policy_statement_id:
        document_id = params.get("document_id")
        statement_ref = params.get("statement_ref")
        if document_id and statement_ref:
            try:
                statements = await get_document_policy_statements(int(document_id))
                ref = str(statement_ref).strip()
                match = next(
                    (
                        s for s in statements
                        if str(s.get("statement_ref") or "").strip() == ref
                        or str(s.get("statement_number") or "").strip() == ref
                        or str(s.get("section_ref") or "").strip() == ref
                    ),
                    None,
                )
                if match and match.get("id"):
                    policy_statement_id = match["id"]
                    logger.info(
                        "[EXEC] resolved policy_statement_id=%s from document_id=%s statement_ref=%s",
                        policy_statement_id, document_id, statement_ref,
                    )
            except Exception as exc:
                logger.warning(
                    "[EXEC] could not resolve policy_statement_id for doc=%s ref=%s: %s",
                    document_id, statement_ref, exc,
                )
    if not evidence_id or not policy_statement_id:
        raise ValueError(
            "evidence.execution.link_policy_statement requires evidence_id and policy_statement_id "
            "(or document_id + statement_ref so we can look it up)."
        )
    body = {
        "statement_ids": [int(policy_statement_id)],
        "link_type": "supports",
    }
    resp = await grc_raw_request(
        "POST",
        f"/evidence-mgmt/cross-links/{int(evidence_id)}/policy-statements",
        json_body=body,
    )
    resp.raise_for_status()
    data = resp.json()
    logger.info(
        "[EXEC] linked evidence %s to policy_statement %s -> created=%s skipped=%s",
        evidence_id, policy_statement_id,
        data.get("created_count"), data.get("skipped_count"),
    )
    return data


# ---------------------------------------------------------------------------
# ComplyAgent Flow 2 — framework coverage gap. For each uncovered control,
# create a PLACEHOLDER evidence entry in Main GRC carrying the AI's
# suggested-artifact text, then link that placeholder to the control. This
# turns the AI's worklist into actual records inside Main GRC: ops can later
# replace the placeholder file with the real artifact while keeping the link.
#
# Two writes per call:
#   1. POST /evidence-mgmt/items   -> creates a draft Evidence row.
#   2. POST /evidence-mgmt/links/{id}/link-from-ai  -> attaches it to the
#      framework control by (framework_name, control_id).
# ---------------------------------------------------------------------------
async def _exec_request_evidence(params: Dict[str, Any]) -> Dict[str, Any]:
    framework_name = params.get("framework_name")
    framework_id = params.get("framework_id")
    control_ref = params.get("control_ref") or params.get("clause_ref") or params.get("control_id")
    control_title = (params.get("title") or params.get("control_title") or "").strip()
    evidence_required = (params.get("evidence_required") or "").strip()

    # Resolve framework_name from id if the action plan didn't carry it.
    if not framework_name and framework_id:
        try:
            all_fws = await get_uploaded_frameworks()
            fw = next((f for f in all_fws if int(f.get("id") or 0) == int(framework_id)), None)
            if fw:
                framework_name = fw.get("name")
        except Exception as exc:
            logger.warning("[EXEC] could not resolve framework_name from id=%s: %s", framework_id, exc)

    if not framework_name or not control_ref:
        raise ValueError(
            "framework.execution.request_evidence requires framework_name (or framework_id) "
            "+ control_ref. Got framework_name=%r control_ref=%r" % (framework_name, control_ref)
        )

    # ---------- 1. Create the placeholder evidence in Main GRC ----------
    # Main GRC's body parser rejects non-ASCII (en-dash, warning glyph, etc.)
    # with HTTP 400 "There was an error parsing the body". Sanitize to ASCII
    # before sending. Replaces common typographic chars with their ASCII
    # equivalents, drops the rest. Keeps newlines (those are fine).
    def _ascii_safe(s: str) -> str:
        return (
            (s or "")
            .replace("–", "-")  # en-dash
            .replace("—", "-")  # em-dash
            .replace("‘", "'").replace("’", "'")  # smart quotes
            .replace("“", '"').replace("”", '"')
            .replace("⚠", "!")  # warning sign
            .encode("ascii", errors="ignore").decode("ascii")
        )

    placeholder_name = f"AI Draft: {control_ref}"
    if control_title:
        placeholder_name = f"{placeholder_name} - {control_title[:80]}"
    description_lines = [
        f"[Placeholder evidence] Created by ComplyAgent for control {control_ref}.",
        "",
        "This is NOT real evidence. It exists so the link from this control to a real",
        "evidence record can be tracked while the actual artifact is being collected.",
    ]
    if evidence_required:
        description_lines.extend([
            "",
            "AI-suggested artifact to upload as a replacement:",
            f"  {evidence_required}",
        ])
    create_body = {
        "name": _ascii_safe(placeholder_name)[:200],
        "description": _ascii_safe("\n".join(description_lines))[:4000],
        "evidence_type": "ai_generated_placeholder",
        "source_system": "ComplyAgent",
    }
    # Retry transient 5xx (incl. nginx 502/504) and 429s with exponential
    # backoff. Main GRC sits behind nginx; under sustained dispatch the
    # upstream Python app can briefly drop and we get a 502 from nginx.
    # Six attempts with growing waits ride through almost any transient blip.
    import asyncio as _asyncio
    import re as _re
    create_resp = None
    last_body = ""
    backoffs = [0.6, 1.5, 3.5, 6.0, 10.0]  # 6 attempts total: immediate + 5 backoffs (~21s budget)
    for attempt in range(len(backoffs) + 1):
        create_resp = await grc_raw_request("POST", "/evidence-mgmt/items", json_body=create_body)
        if create_resp.status_code < 400:
            break
        # 4xx/5xx — collect body and decide whether to retry.
        last_body = (create_resp.text or "")[:600]
        is_transient = create_resp.status_code >= 500 or create_resp.status_code == 429
        if is_transient and attempt < len(backoffs):
            sleep_for = backoffs[attempt]
            logger.warning(
                "[EXEC] create-evidence transient %s on attempt %s — retrying in %.1fs (body=%s)",
                create_resp.status_code, attempt + 1, sleep_for, last_body[:120],
            )
            await _asyncio.sleep(sleep_for)
            continue
        # Permanent failure (4xx other than 429) — give up immediately.
        break

    if create_resp.status_code >= 400:
        # Strip HTML tags + collapse whitespace so the user-facing error
        # doesn't dump nginx's 502 page raw into the toast/banner.
        cleaned = _re.sub(r"<[^>]+>", " ", last_body or "")
        cleaned = _re.sub(r"\s+", " ", cleaned).strip()
        if not cleaned:
            cleaned = f"Main GRC upstream returned status {create_resp.status_code}"
        logger.error(
            "[EXEC] create-evidence FAILED status=%s body=%s sent_body=%s",
            create_resp.status_code, last_body, create_body,
        )
        raise RuntimeError(
            f"Main GRC could not create placeholder (HTTP {create_resp.status_code}): {cleaned[:200]}"
        )
    created = create_resp.json()
    new_evidence_id = int(created.get("id") or 0)
    if not new_evidence_id:
        raise RuntimeError(f"Main GRC create-evidence returned no id: {created}")

    logger.info(
        "[EXEC] created placeholder evidence #%s for %s · %s",
        new_evidence_id, framework_name, control_ref,
    )

    # ---------- 2. Link the new placeholder to the framework control ----------
    # Sanitize ASCII here too so any unicode in the AI-suggested artifact text
    # doesn't trip Main GRC's body parser on the link write.
    link_body = {
        "framework_name": _ascii_safe(str(framework_name)),
        "control_id": _ascii_safe(str(control_ref)),
    }
    if evidence_required:
        link_body["matching_rationale"] = _ascii_safe(
            f"Placeholder created by ComplyAgent. Replace with: {evidence_required}"
        )[:500]
    link_resp = await grc_raw_request(
        "POST",
        f"/evidence-mgmt/links/{new_evidence_id}/link-from-ai",
        json_body=link_body,
    )
    link_resp.raise_for_status()
    link_data = link_resp.json()
    logger.info(
        "[EXEC] linked placeholder evidence #%s to %s · %s -> %s",
        new_evidence_id, framework_name, control_ref,
        link_data.get("status") or link_data.get("message") or "ok",
    )

    return {
        "framework_name": framework_name,
        "control_ref": control_ref,
        "placeholder_evidence_id": new_evidence_id,
        "placeholder_name": placeholder_name,
        "link_result": link_data,
        "ai_suggested_artifact": evidence_required,
    }
