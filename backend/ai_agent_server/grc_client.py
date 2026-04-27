"""HTTP client for communicating with the main GRC server (port 4000)."""

from __future__ import annotations

import asyncio
import logging
from typing import Any, Dict, List, Optional

import httpx

from .config import (
    GRC_AUTH_COOKIE,
    GRC_AUTH_TOKEN,
    GRC_BASE_URL,
    GRC_SERVICE_PASSWORD,
    GRC_SERVICE_TENANT_SLUG,
    GRC_SERVICE_USERNAME,
    GRC_TENANT_SLUG,
)

logger = logging.getLogger("ai_agent_server")

_TIMEOUT = httpx.Timeout(60.0, connect=10.0)
_AUTH_TIMEOUT = httpx.Timeout(30.0, connect=10.0)
_service_auth_cookie = (GRC_AUTH_COOKIE or "").strip()
_service_auth_lock = asyncio.Lock()


def _headers() -> Dict[str, str]:
    h: Dict[str, str] = {"Content-Type": "application/json"}
    if GRC_AUTH_TOKEN:
        h["Authorization"] = f"Bearer {GRC_AUTH_TOKEN}"
    elif _service_auth_cookie:
        h["Cookie"] = f"grc_auth_token={_service_auth_cookie}"
    tenant_slug = GRC_TENANT_SLUG or GRC_SERVICE_TENANT_SLUG
    if tenant_slug:
        h["X-Tenant-Slug"] = tenant_slug
    return h


def _url(path: str) -> str:
    return f"{GRC_BASE_URL.rstrip('/')}/{path.lstrip('/')}"


async def _login_service_user(force: bool = False) -> bool:
    global _service_auth_cookie
    if GRC_AUTH_TOKEN:
        return True
    if _service_auth_cookie and not force:
        return True
    if not GRC_SERVICE_USERNAME or not GRC_SERVICE_PASSWORD:
        return False

    async with _service_auth_lock:
        if _service_auth_cookie and not force:
            return True

        login_headers = {"Content-Type": "application/json"}
        tenant_slug = GRC_SERVICE_TENANT_SLUG or GRC_TENANT_SLUG
        if tenant_slug:
            login_headers["X-Tenant-Slug"] = tenant_slug

        try:
            async with httpx.AsyncClient(timeout=_AUTH_TIMEOUT) as client:
                resp = await client.post(
                    _url("/auth/login"),
                    json={"username": GRC_SERVICE_USERNAME, "password": GRC_SERVICE_PASSWORD},
                    headers=login_headers,
                )
            if resp.status_code == 200:
                cookie = resp.cookies.get("grc_auth_token")
                if cookie:
                    _service_auth_cookie = cookie
                    logger.info("grc_client service login succeeded")
                    return True
            logger.warning("grc_client service login failed with status=%s", resp.status_code)
            return False
        except Exception as exc:
            logger.warning("grc_client service login failed: %s", exc)
            return False


async def _request(
    method: str,
    path: str,
    *,
    params: Optional[Dict[str, Any]] = None,
    json_body: Optional[Dict[str, Any]] = None,
    timeout: httpx.Timeout = _TIMEOUT,
) -> httpx.Response:
    if not GRC_AUTH_TOKEN and not _service_auth_cookie and GRC_SERVICE_USERNAME and GRC_SERVICE_PASSWORD:
        await _login_service_user()

    headers = _headers()
    async with httpx.AsyncClient(timeout=timeout) as client:
        resp = await client.request(
            method=method,
            url=_url(path),
            params=params,
            json=json_body,
            headers=headers,
        )
        if resp.status_code == 401 and not GRC_AUTH_TOKEN and GRC_SERVICE_USERNAME and GRC_SERVICE_PASSWORD:
            refreshed = await _login_service_user(force=True)
            if refreshed:
                retry_headers = _headers()
                resp = await client.request(
                    method=method,
                    url=_url(path),
                    params=params,
                    json=json_body,
                    headers=retry_headers,
                )
    return resp


# ---------------------------------------------------------------------------
# Health
# ---------------------------------------------------------------------------
async def check_grc_health() -> bool:
    try:
        resp = await _request("GET", "/health")
        return resp.status_code == 200
    except Exception:
        return False


# ---------------------------------------------------------------------------
# Documents
# ---------------------------------------------------------------------------
async def get_document(document_id: int) -> Dict[str, Any]:
    resp = await _request("GET", f"/governance/documents/{document_id}")
    resp.raise_for_status()
    return resp.json()


async def list_documents(doc_type: Optional[str] = None, limit: int = 50) -> List[Dict[str, Any]]:
    """List governance documents. Pass doc_type=None (default) to get all types
    (policies, procedures, standards, guidelines, etc.)."""
    params: Dict[str, Any] = {"limit": limit}
    if doc_type:
        params["doc_type"] = doc_type
    resp = await _request("GET", "/governance/documents", params=params)
    resp.raise_for_status()
    data = resp.json()
    return data if isinstance(data, list) else data.get("items", [])


# ---------------------------------------------------------------------------
# Frameworks
# ---------------------------------------------------------------------------
async def get_uploaded_frameworks() -> List[Dict[str, Any]]:
    resp = await _request("GET", "/framework-upload/upload")
    resp.raise_for_status()
    data = resp.json()
    return data if isinstance(data, list) else data.get("items", [])


async def get_framework_controls(framework_id: int) -> List[Dict[str, Any]]:
    """Fetch ALL parsed controls for a framework, paging through if Main GRC
    returns a paginated envelope. Older builds default to page_size=100 even
    when the framework has more controls (e.g. NIST SP 800-53 has 148), and
    silently truncating produces wrong gap analysis numbers."""
    collected: List[Dict[str, Any]] = []
    page = 1
    page_size = 200
    seen_ids: set = set()
    safety_max_pages = 50  # 200 * 50 = 10k controls; way beyond any real framework
    while page <= safety_max_pages:
        resp = await _request(
            "GET",
            f"/framework-upload/parser/{framework_id}/controls",
            params={"page": page, "page_size": page_size, "limit": page_size},
        )
        resp.raise_for_status()
        data = resp.json()
        items = data if isinstance(data, list) else data.get("items", [])
        if not items:
            break
        # Dedupe just in case (defensive — backend pagination quirks).
        new_items = [i for i in items if id(i) not in seen_ids and i.get("id") not in {x.get("id") for x in collected}]
        if not new_items:
            break
        collected.extend(new_items)
        # Honor the "total" field if present — stop once we've collected them all.
        total = data.get("total") if isinstance(data, dict) else None
        if isinstance(total, int) and len(collected) >= total:
            break
        if len(items) < page_size:
            break  # last page
        page += 1
    logger.info(
        "[GRC] fetched %d controls for framework_id=%s in %d page(s)",
        len(collected), framework_id, page,
    )
    return collected


# ---------------------------------------------------------------------------
# Evidence (used by ComplyAgent local dispatchers)
# ---------------------------------------------------------------------------
async def get_evidence_detail(evidence_id: int) -> Dict[str, Any]:
    """Fetch a single evidence item with its latest_assessment + mappings."""
    resp = await _request("GET", f"/evidence-mgmt/items/{evidence_id}")
    resp.raise_for_status()
    return resp.json()


async def list_evidence(page_size: int = 100) -> List[Dict[str, Any]]:
    """List uploaded evidence (paginated)."""
    resp = await _request("GET", "/evidence-mgmt/items", params={"page": 1, "page_size": page_size})
    resp.raise_for_status()
    data = resp.json()
    return data if isinstance(data, list) else data.get("items", [])


async def trigger_evidence_ocr(evidence_id: int) -> Dict[str, Any]:
    """Trigger Main GRC's OCR pipeline for an evidence item. Synchronous on
    Main GRC's side — the response already contains the extracted text (or
    failure reason) by the time it returns. Status will be one of:
    'completed', 'failed'. The result is also persisted on the evidence
    record itself so subsequent calls to get_evidence_detail() pick it up."""
    resp = await _request("POST", f"/evidence-mgmt/ocr/{evidence_id}/process-ocr")
    resp.raise_for_status()
    return resp.json()


async def get_evidence_ocr_content(evidence_id: int) -> Dict[str, Any]:
    """Fetch any previously-extracted OCR content for an evidence item.
    Returns {ocr_content, ocr_status, ocr_processed_at}. ocr_content is None
    if OCR was never run, is still pending, or failed."""
    resp = await _request("GET", f"/evidence-mgmt/ocr/{evidence_id}/ocr-content")
    resp.raise_for_status()
    return resp.json()


async def get_document_policy_statements(document_id: int) -> List[Dict[str, Any]]:
    """Fetch parsed policy statements for a governance document. Used by
    ComplyAgent's evidence-link reasoning to map evidence to specific
    statements within a policy (in addition to framework controls)."""
    try:
        resp = await _request("GET", f"/governance/documents/{document_id}/policy-statements")
        resp.raise_for_status()
        data = resp.json()
        return data if isinstance(data, list) else data.get("items", []) or data.get("statements", [])
    except Exception as exc:
        logger.warning("[GRC] policy statements fetch failed for doc %s: %s", document_id, exc)
        return []


# ---------------------------------------------------------------------------
# Gap Analysis (read existing results from GRC)
# ---------------------------------------------------------------------------
async def get_gap_analysis_runs(document_id: int) -> List[Dict[str, Any]]:
    resp = await _request("GET", f"/governance/gap-analysis/runs/{document_id}")
    resp.raise_for_status()
    data = resp.json()
    return data if isinstance(data, list) else [data] if data else []


async def get_gap_findings(document_id: int, run_id: Optional[int] = None) -> List[Dict[str, Any]]:
    params: Dict[str, Any] = {}
    if run_id:
        params["run_id"] = run_id
    resp = await _request("GET", f"/governance/gap-analysis/findings/document/{document_id}", params=params)
    resp.raise_for_status()
    data = resp.json()
    return data if isinstance(data, list) else data.get("items", [])


# ---------------------------------------------------------------------------
# Trigger gap analysis on GRC server
# ---------------------------------------------------------------------------
async def trigger_gap_analysis(
    document_id: int,
    framework_ids: Optional[List[int]] = None,
    run_all: bool = False,
) -> Dict[str, Any]:
    body: Dict[str, Any] = {"document_id": document_id, "run_all": run_all}
    if framework_ids:
        body["framework_ids"] = framework_ids
    resp = await _request(
        "POST",
        "/governance/gap-analysis/run",
        json_body=body,
        timeout=httpx.Timeout(120.0, connect=10.0),
    )
    resp.raise_for_status()
    return resp.json()


# ---------------------------------------------------------------------------
# Update gap finding (remediation status, owner, etc.)
# ---------------------------------------------------------------------------
async def update_gap_finding(finding_id: int, updates: Dict[str, Any]) -> Dict[str, Any]:
    resp = await _request("PUT", f"/governance/gap-analysis/findings/{finding_id}", json_body=updates)
    resp.raise_for_status()
    return resp.json()


# ---------------------------------------------------------------------------
# Agentic Orchestrator pass-through
# ---------------------------------------------------------------------------
async def trigger_reasoning(
    module: str,
    task_key: str,
    payload: Dict[str, Any],
) -> Dict[str, Any]:
    resp = await _request(
        "POST",
        "/agentic-orchestrator/triggers/manual/reasoning",
        json_body={"module": module, "task_key": task_key, "payload": payload},
        timeout=httpx.Timeout(180.0, connect=10.0),
    )
    resp.raise_for_status()
    return resp.json()


async def trigger_execution(run_id: int) -> Dict[str, Any]:
    resp = await _request(
        "POST",
        "/agentic-orchestrator/triggers/manual/execution",
        json_body={"run_id": run_id},
        timeout=httpx.Timeout(180.0, connect=10.0),
    )
    resp.raise_for_status()
    return resp.json()


async def get_agent_runs(limit: int = 50) -> List[Dict[str, Any]]:
    resp = await _request("GET", "/agentic-orchestrator/runs", params={"limit": limit})
    resp.raise_for_status()
    data = resp.json()
    return data if isinstance(data, list) else []


async def get_agent_run(run_id: int) -> Dict[str, Any]:
    resp = await _request("GET", f"/agentic-orchestrator/runs/{run_id}")
    resp.raise_for_status()
    return resp.json()


# ---------------------------------------------------------------------------
# Policy actions
# ---------------------------------------------------------------------------
async def generate_policy_draft(
    doc_type: str,
    title: str,
    framework_ids: Optional[List[int]] = None,
    description: Optional[str] = None,
) -> Dict[str, Any]:
    body: Dict[str, Any] = {"doc_type": doc_type, "title": title}
    if framework_ids:
        body["framework_ids"] = framework_ids
    if description:
        body["description"] = description
    resp = await _request(
        "POST",
        "/governance/documents/ai-draft",
        json_body=body,
        timeout=httpx.Timeout(120.0, connect=10.0),
    )
    resp.raise_for_status()
    return resp.json()


async def parse_policy_statements(document_id: int) -> Dict[str, Any]:
    # Verified by Main GRC owner: parser is mounted under /governance/documents/.
    # The older /governance/policy-parser/{id}/parse path does not exist.
    resp = await _request(
        "POST",
        f"/governance/documents/{document_id}/parse-policy",
        timeout=httpx.Timeout(120.0, connect=10.0),
    )
    resp.raise_for_status()
    return resp.json()


async def start_review_workflow(document_id: int, review_type: str = "periodic") -> Dict[str, Any]:
    resp = await _request(
        "POST",
        f"/governance/documents/{document_id}/start-review",
        json_body={"review_type": review_type},
    )
    resp.raise_for_status()
    return resp.json()
