"""ComplyVerse AI Agent Server

A standalone proxy + AI server that sits in front of the main GRC server.
It proxies the exact same endpoints the main GRC agentic orchestrator uses,
so the frontend can point here instead of the GRC server directly.

Main GRC server (port 4000) - handles data, auth, CRUD, agentic orchestrator
AI Agent server (port 4100) - proxies GRC endpoints + adds standalone AI reasoning

Start with:
    cd backend
    python -m ai_agent_server.main
"""

import asyncio
import logging
import os
import time
from datetime import datetime
from typing import Any, Optional

import httpx
from dotenv import load_dotenv
from fastapi import FastAPI, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from .config import (
    AGENT_SERVER_HOST,
    AGENT_SERVER_PORT,
    ENABLE_OFFLINE_FALLBACK,
    ENABLE_REQUIRED_ROUTE_GATE,
    GRC_AUTH_COOKIE,
    GRC_AUTH_TOKEN,
    GRC_BASE_URL,
    GRC_SERVICE_PASSWORD,
    GRC_SERVICE_TENANT_SLUG,
    GRC_SERVICE_USERNAME,
    GRC_TENANT_SLUG,
    OPENAI_API_KEY,
    OPENAI_MODEL,
)
from .routers.agent_router import router as agent_router
from .routers.agentic_orchestrator_router import (
    agentic_router as agentic_router,
    orchestrator_router as agentic_orchestrator_router,
)
from .routers.execution_router import router as execution_router
from .routers.gap_analysis_router import router as gap_analysis_router

load_dotenv(os.path.join(os.path.dirname(__file__), ".env"))
load_dotenv(os.path.join(os.path.dirname(__file__), "..", ".env"))

# ---------------------------------------------------------------------------
# High-verbosity persistent logging.
# Writes to stdout AND to backend/ai_agent_server/logs/agent-server.log.
# Every request gets a single line with method, path, status, duration, tenant.
# ---------------------------------------------------------------------------
_LOG_DIR = os.path.join(os.path.dirname(__file__), "logs")
os.makedirs(_LOG_DIR, exist_ok=True)
_LOG_FILE = os.path.join(_LOG_DIR, "agent-server.log")

_log_format = "%(asctime)s | %(name)s | %(levelname)s | %(message)s"
_log_level = os.environ.get("AGENT_LOG_LEVEL", "DEBUG").upper()

_root_logger = logging.getLogger()
_root_logger.handlers.clear()
_stream_handler = logging.StreamHandler()
_stream_handler.setFormatter(logging.Formatter(_log_format))
_file_handler = logging.FileHandler(_LOG_FILE, encoding="utf-8")
_file_handler.setFormatter(logging.Formatter(_log_format))
_root_logger.addHandler(_stream_handler)
_root_logger.addHandler(_file_handler)
_root_logger.setLevel(getattr(logging, _log_level, logging.DEBUG))

# Quiet down noisy third-party modules but keep their WARNING+
for noisy in ("httpx", "httpcore", "uvicorn.access", "openai", "openai._base_client"):
    logging.getLogger(noisy).setLevel(logging.WARNING)

logger = logging.getLogger("ai_agent_server")
logger.setLevel(getattr(logging, _log_level, logging.DEBUG))
logger.info("Agent server logging initialized: level=%s file=%s", _log_level, _LOG_FILE)

app = FastAPI(
    title="ComplyVerse AI Agent Server",
    description="Proxy + AI agent server for the GRC platform agentic orchestrator.",
    version="1.0.0",
    docs_url="/docs",
    redoc_url="/redoc",
)

_cors_origins_env = os.getenv("AGENT_CORS_ORIGINS", "").strip()
_cors_origins = [o.strip() for o in _cors_origins_env.split(",") if o.strip()] or [
    "http://localhost:3100",
    "http://127.0.0.1:3100",
    "http://localhost:3000",
    "http://127.0.0.1:3000",
]

app.add_middleware(
    CORSMiddleware,
    allow_origins=_cors_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def request_logging_middleware(request: Request, call_next):
    """One line per request: method, path, status, duration_ms, tenant, client."""
    start = time.time()
    tenant = request.headers.get("x-tenant-slug") or "-"
    client = request.client.host if request.client else "-"
    logger.debug("REQ  -> %s %s tenant=%s client=%s", request.method, request.url.path, tenant, client)
    try:
        response = await call_next(request)
    except Exception as exc:
        duration_ms = int((time.time() - start) * 1000)
        logger.exception(
            "REQ  !! %s %s tenant=%s client=%s duration_ms=%s error=%s",
            request.method, request.url.path, tenant, client, duration_ms, exc,
        )
        raise
    duration_ms = int((time.time() - start) * 1000)
    level_fn = logger.info if response.status_code < 500 else logger.error
    level_fn(
        "REQ  <- %s %s tenant=%s client=%s status=%s duration_ms=%s",
        request.method, request.url.path, tenant, client, response.status_code, duration_ms,
    )
    response.headers["X-Agent-Duration-Ms"] = str(duration_ms)
    return response

PROXY_TIMEOUT = httpx.Timeout(900.0, connect=10.0)
AUTH_TIMEOUT = httpx.Timeout(30.0, connect=10.0)
AGENT_PREFIXES = (
    "/agent-health",
    "/agent-capabilities",
    "/agent-telemetry",
    "/agent-upstream-map",
    "/agent/",
    "/agentic-orchestrator/",
    "/agentic/",
    "/execute/",
    "/gap-analysis/",
    "/docs",
    "/redoc",
    "/openapi.json",
)

_service_auth_cookie = (GRC_AUTH_COOKIE or "").strip()
_service_auth_lock = asyncio.Lock()
_cookie_slug_cache: dict[str, str] = {}

OFFLINE_FALLBACK_GET_RESPONSES: dict[str, Any] = {
    "framework-upload/upload": [],
    "governance/documents": {"items": [], "total": 0},
}

REQUIRED_UPSTREAM_PATHS: dict[str, list[str]] = {
    "/governance/documents": ["get"],
    "/framework-upload/upload": ["get"],
    "/governance/gap-analysis/run": ["post"],
    "/governance/documents/ai-draft": ["post"],
}

UPSTREAM_OPENAPI_CACHE_TTL_SECONDS = 60
_upstream_openapi_cache: dict[str, Any] = {
    "fetched_at": 0.0,
    "paths": {},
    "error": "",
}
_upstream_openapi_lock = asyncio.Lock()

_proxy_telemetry: dict[str, Any] = {
    "started_at": datetime.utcnow().isoformat(),
    "totals": {
        "requests": 0,
        "upstream_success": 0,
        "upstream_401": 0,
        "upstream_404": 0,
        "upstream_non_2xx": 0,
        "upstream_5xx": 0,
        "fallback_served": 0,
        "fallback_on_upstream_404": 0,
        "upstream_connect_error": 0,
        "upstream_timeout": 0,
        "blocked_missing_route": 0,
    },
    "status_codes": {},
    "paths": {},
}

def _record_proxy_telemetry(path: str, method: str, outcome: str, status_code: Optional[int] = None) -> None:
    normalized = f"/{_normalized_path(path)}"
    totals = _proxy_telemetry["totals"]
    totals["requests"] = int(totals.get("requests", 0)) + 1
    if outcome in totals:
        totals[outcome] = int(totals.get(outcome, 0)) + 1

    if status_code is not None:
        code_key = str(status_code)
        status_codes = _proxy_telemetry["status_codes"]
        status_codes[code_key] = int(status_codes.get(code_key, 0)) + 1

    path_bucket = _proxy_telemetry["paths"].setdefault(
        normalized,
        {
            "count": 0,
            "last_method": "",
            "last_outcome": "",
            "last_status_code": None,
            "last_seen": "",
        },
    )
    path_bucket["count"] = int(path_bucket.get("count", 0)) + 1
    path_bucket["last_method"] = method.upper()
    path_bucket["last_outcome"] = outcome
    path_bucket["last_status_code"] = status_code
    path_bucket["last_seen"] = datetime.utcnow().isoformat()


def _method_available_for_path(path_item: Any, method: str) -> bool:
    if not isinstance(path_item, dict):
        return False
    method_l = method.lower()
    return any(k.lower() == method_l for k in path_item.keys())


def _path_matches_template(candidate: str, actual: str) -> bool:
    candidate_segments = [s for s in candidate.strip("/").split("/") if s]
    actual_segments = [s for s in actual.strip("/").split("/") if s]
    if len(candidate_segments) != len(actual_segments):
        return False
    for cand_seg, actual_seg in zip(candidate_segments, actual_segments):
        if cand_seg.startswith("{") and cand_seg.endswith("}"):
            continue
        if cand_seg != actual_seg:
            return False
    return True


def _is_route_available_in_openapi(upstream_paths: dict[str, Any], path: str, method: str) -> bool:
    direct = upstream_paths.get(path)
    if _method_available_for_path(direct, method):
        return True

    for candidate_path, path_item in upstream_paths.items():
        if not _method_available_for_path(path_item, method):
            continue
        if _path_matches_template(candidate_path, path):
            return True
    return False


async def _fetch_upstream_openapi_paths(force_refresh: bool = False) -> tuple[dict[str, Any], str]:
    now = time.time()
    cached_paths = _upstream_openapi_cache.get("paths", {})
    cached_at = float(_upstream_openapi_cache.get("fetched_at", 0.0) or 0.0)
    if not force_refresh and cached_paths and (now - cached_at) < UPSTREAM_OPENAPI_CACHE_TTL_SECONDS:
        return cached_paths, str(_upstream_openapi_cache.get("error", ""))

    async with _upstream_openapi_lock:
        now = time.time()
        cached_paths = _upstream_openapi_cache.get("paths", {})
        cached_at = float(_upstream_openapi_cache.get("fetched_at", 0.0) or 0.0)
        if not force_refresh and cached_paths and (now - cached_at) < UPSTREAM_OPENAPI_CACHE_TTL_SECONDS:
            return cached_paths, str(_upstream_openapi_cache.get("error", ""))

        upstream_openapi_url = f"{GRC_BASE_URL.rstrip('/')}/openapi.json"
        paths: dict[str, Any] = {}
        error = ""
        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(10.0, connect=5.0)) as client:
                resp = await client.get(upstream_openapi_url)
            if resp.status_code == 200 and resp.content:
                payload = resp.json()
                if isinstance(payload, dict):
                    maybe_paths = payload.get("paths", {})
                    paths = maybe_paths if isinstance(maybe_paths, dict) else {}
            else:
                error = f"openapi_fetch_failed_status_{resp.status_code}"
        except Exception as exc:
            error = f"openapi_fetch_error: {exc}"

        _upstream_openapi_cache["fetched_at"] = now
        _upstream_openapi_cache["paths"] = paths
        _upstream_openapi_cache["error"] = error
        return paths, error


def _build_missing_route_error(path: str, method: str) -> JSONResponse:
    normalized = f"/{_normalized_path(path)}"
    return JSONResponse(
        status_code=424,
        content={
            "detail": f"Required upstream route is not deployed: {method.upper()} {normalized}",
            "error_code": "UPSTREAM_ROUTE_NOT_DEPLOYED",
            "upstream": GRC_BASE_URL,
            "path": normalized,
            "method": method.upper(),
            "required_upstream_paths": REQUIRED_UPSTREAM_PATHS,
        },
        headers={"X-Agent-Upstream-Route-Missing": "true"},
    )


async def _check_required_route_gate(path: str, method: str) -> Optional[JSONResponse]:
    normalized = f"/{_normalized_path(path)}"
    required_methods = REQUIRED_UPSTREAM_PATHS.get(normalized)
    if not required_methods:
        return None
    if method.lower() not in {m.lower() for m in required_methods}:
        return None

    upstream_paths, _ = await _fetch_upstream_openapi_paths()
    if not upstream_paths:
        # Do not hard-block when upstream openapi cannot be read.
        return None

    if _is_route_available_in_openapi(upstream_paths, normalized, method):
        return None
    return _build_missing_route_error(path, method)


_openai_probe_cache: dict[str, Any] = {
    "checked_at": 0.0,
    "auth_ok": None,
    "quota_ok": None,
    "error_code": "",
    "error_message": "",
}


async def _probe_openai_key(force: bool = False) -> dict[str, Any]:
    """Real probe against OpenAI. Distinguishes:
      - auth_ok : key is valid and authenticates (GET /v1/models passes)
      - quota_ok: a 1-token chat completion actually succeeds
                  (catches 429 insufficient_quota that GET /v1/models misses).
    Cached for 5 minutes so we don't burn tokens on every UI poll.
    """
    if not OPENAI_API_KEY:
        return {"auth_ok": False, "quota_ok": False, "error_code": "not_configured", "error_message": ""}

    now = time.time()
    if not force and _openai_probe_cache.get("auth_ok") is not None and (now - float(_openai_probe_cache["checked_at"])) < 300:
        return {
            "auth_ok": _openai_probe_cache["auth_ok"],
            "quota_ok": _openai_probe_cache["quota_ok"],
            "error_code": _openai_probe_cache["error_code"],
            "error_message": _openai_probe_cache["error_message"],
        }

    auth_ok = False
    quota_ok = False
    error_code = ""
    error_message = ""
    headers = {"Authorization": f"Bearer {OPENAI_API_KEY}", "Content-Type": "application/json"}

    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(8.0)) as client:
            # 1) Cheap auth check — does the key validate?
            models_resp = await client.get("https://api.openai.com/v1/models", headers=headers)
            auth_ok = 200 <= models_resp.status_code < 300

            if not auth_ok:
                error_code = f"auth_status_{models_resp.status_code}"
                try:
                    error_message = (models_resp.json().get("error", {}) or {}).get("message", "")[:200]
                except Exception:
                    error_message = (models_resp.text or "")[:200]
            else:
                # 2) Real call — does the project have quota? Costs 1-2 tokens.
                ping_body = {
                    "model": OPENAI_MODEL,
                    "messages": [{"role": "user", "content": "ping"}],
                    "max_tokens": 1,
                    "temperature": 0,
                }
                ping_resp = await client.post(
                    "https://api.openai.com/v1/chat/completions",
                    headers=headers,
                    json=ping_body,
                )
                if 200 <= ping_resp.status_code < 300:
                    quota_ok = True
                else:
                    quota_ok = False
                    try:
                        err = (ping_resp.json().get("error", {}) or {})
                        error_code = str(err.get("code") or err.get("type") or f"status_{ping_resp.status_code}")
                        error_message = (err.get("message") or "")[:240]
                    except Exception:
                        error_code = f"status_{ping_resp.status_code}"
                        error_message = (ping_resp.text or "")[:240]
    except Exception as exc:
        error_code = "probe_exception"
        error_message = str(exc)[:240]

    _openai_probe_cache["checked_at"] = now
    _openai_probe_cache["auth_ok"] = auth_ok
    _openai_probe_cache["quota_ok"] = quota_ok
    _openai_probe_cache["error_code"] = error_code
    _openai_probe_cache["error_message"] = error_message
    return {
        "auth_ok": auth_ok,
        "quota_ok": quota_ok,
        "error_code": error_code,
        "error_message": error_message,
    }


_grc_health_cache: dict[str, Any] = {"checked_at": 0.0, "ok": False}


async def _probe_grc(force: bool = False) -> bool:
    """Cache the GRC /health round-trip for 60s so the dashboard polling
    doesn't burn 1-4 seconds per call hitting the deployed demo."""
    now = time.time()
    if not force and (now - float(_grc_health_cache["checked_at"])) < 60:
        return bool(_grc_health_cache["ok"])
    ok = False
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(5.0)) as client:
            resp = await client.get(f"{GRC_BASE_URL.rstrip('/')}/health")
            ok = resp.status_code == 200
    except Exception:
        ok = False
    _grc_health_cache["checked_at"] = now
    _grc_health_cache["ok"] = ok
    return ok


@app.get("/agent-health")
async def agent_health() -> dict[str, Any]:
    """Health check for the agent server itself."""
    grc_ok = await _probe_grc()
    probe = await _probe_openai_key()

    return {
        "status": "healthy",
        "grc_connection": "connected" if grc_ok else "disconnected",
        "grc_url": GRC_BASE_URL,
        "openai_configured": bool(OPENAI_API_KEY),
        "openai_authenticated": bool(probe["auth_ok"]),
        "openai_quota_ok": bool(probe["quota_ok"]),
        "openai_error_code": probe["error_code"] or None,
        "openai_error_message": probe["error_message"] or None,
        # Back-compat for older clients reading `openai_error`.
        "openai_error": probe["error_code"] or None,
        "offline_fallback_enabled": ENABLE_OFFLINE_FALLBACK,
        "required_route_gate_enabled": ENABLE_REQUIRED_ROUTE_GATE,
        "version": "1.0.0",
    }


@app.get("/agent-capabilities")
async def agent_capabilities() -> dict[str, Any]:
    """Report local + upstream API capabilities for readiness checks.

    This is read-only and uses upstream OpenAPI to avoid side effects.
    """
    upstream_openapi_url = f"{GRC_BASE_URL.rstrip('/')}/openapi.json"
    upstream_paths, upstream_error = await _fetch_upstream_openapi_paths()

    required_results: list[dict[str, Any]] = []
    for path, methods in REQUIRED_UPSTREAM_PATHS.items():
        available_methods = sorted([
            m.upper() for m in methods if _is_route_available_in_openapi(upstream_paths, path, m)
        ])
        missing_methods = [m.upper() for m in methods if m.lower() not in {x.lower() for x in available_methods}]
        required_results.append({
            "path": path,
            "required_methods": [m.upper() for m in methods],
            "available_methods": available_methods,
            "available": len(missing_methods) == 0,
            "missing_methods": missing_methods,
        })

    return {
        "status": "ok",
        "upstream": {
            "base_url": GRC_BASE_URL,
            "openapi_url": upstream_openapi_url,
            "openapi_reachable": bool(upstream_paths),
            "openapi_error": upstream_error or None,
        },
        "agent_server": {
            "offline_fallback_enabled": ENABLE_OFFLINE_FALLBACK,
            "required_route_gate_enabled": ENABLE_REQUIRED_ROUTE_GATE,
            "openapi_cache_ttl_seconds": UPSTREAM_OPENAPI_CACHE_TTL_SECONDS,
            "local_routes": [
                "/agent-health",
                "/agent-capabilities",
                "/agent-telemetry",
                "/agent-upstream-map",
                "/agent/*",
                "/execute/*",
                "/gap-analysis/*",
                "/{path:path} (proxy)",
            ],
        },
        "required_upstream_paths": required_results,
        "missing_required_paths": [r["path"] for r in required_results if not r["available"]],
    }


@app.get("/agent-telemetry")
async def agent_telemetry() -> dict[str, Any]:
    """Expose lightweight proxy telemetry for maturity monitoring."""
    paths = _proxy_telemetry.get("paths", {})
    sorted_paths = sorted(
        [{"path": p, **stats} for p, stats in paths.items()],
        key=lambda item: int(item.get("count", 0)),
        reverse=True,
    )
    return {
        "status": "ok",
        "started_at": _proxy_telemetry.get("started_at"),
        "totals": _proxy_telemetry.get("totals", {}),
        "status_codes": _proxy_telemetry.get("status_codes", {}),
        "top_paths": sorted_paths[:25],
    }


@app.get("/agent-upstream-map")
async def agent_upstream_map() -> dict[str, Any]:
    """Summarize upstream API availability and what this proxy is currently calling."""
    upstream_openapi_url = f"{GRC_BASE_URL.rstrip('/')}/openapi.json"
    upstream_paths, upstream_error = await _fetch_upstream_openapi_paths()

    required_results: list[dict[str, Any]] = []
    for path, methods in REQUIRED_UPSTREAM_PATHS.items():
        available_methods = sorted([
            m.upper() for m in methods if _is_route_available_in_openapi(upstream_paths, path, m)
        ])
        missing_methods = [m.upper() for m in methods if m.lower() not in {x.lower() for x in available_methods}]
        required_results.append({
            "path": path,
            "required_methods": [m.upper() for m in methods],
            "available_methods": available_methods,
            "missing_methods": missing_methods,
            "available": len(missing_methods) == 0,
            "write_operation": any(m.upper() != "GET" for m in methods),
        })

    called = _proxy_telemetry.get("paths", {})
    called_endpoints = sorted(
        [
            {
                "path": path,
                "count": int(stats.get("count", 0)),
                "last_method": stats.get("last_method"),
                "last_status_code": stats.get("last_status_code"),
                "last_outcome": stats.get("last_outcome"),
                "last_seen": stats.get("last_seen"),
                "write_operation": str(stats.get("last_method", "")).upper() not in ("", "GET"),
            }
            for path, stats in called.items()
        ],
        key=lambda item: int(item.get("count", 0)),
        reverse=True,
    )

    return {
        "status": "ok",
        "upstream": {
            "base_url": GRC_BASE_URL,
            "openapi_url": upstream_openapi_url,
            "openapi_reachable": bool(upstream_paths),
            "openapi_error": upstream_error or None,
        },
        "mode": {
            "offline_fallback_enabled": ENABLE_OFFLINE_FALLBACK,
            "required_route_gate_enabled": ENABLE_REQUIRED_ROUTE_GATE,
        },
        "required_endpoints": required_results,
        "missing_required_paths": [r["path"] for r in required_results if not r["available"]],
        "called_endpoints": called_endpoints,
        "called_write_endpoints": [c for c in called_endpoints if c.get("write_operation")],
    }


app.include_router(agent_router)
app.include_router(gap_analysis_router)
app.include_router(execution_router)
app.include_router(agentic_orchestrator_router)
app.include_router(agentic_router)


def _request_has_auth(headers: dict[str, str]) -> bool:
    auth = headers.get("Authorization") or headers.get("authorization")
    if auth:
        return True
    cookie = headers.get("Cookie") or headers.get("cookie") or ""
    return "grc_auth_token=" in cookie


def _apply_service_auth_headers(headers: dict[str, str]) -> None:
    if "authorization" not in {k.lower() for k in headers} and GRC_AUTH_TOKEN:
        headers["Authorization"] = f"Bearer {GRC_AUTH_TOKEN}"

    global _service_auth_cookie
    if _service_auth_cookie and "cookie" not in {k.lower() for k in headers}:
        headers["Cookie"] = f"grc_auth_token={_service_auth_cookie}"

    tenant_slug = GRC_TENANT_SLUG or GRC_SERVICE_TENANT_SLUG
    if "x-tenant-slug" not in {k.lower() for k in headers} and tenant_slug:
        headers["X-Tenant-Slug"] = tenant_slug


async def _login_service_user(force: bool = False) -> bool:
    global _service_auth_cookie
    if _service_auth_cookie and not force:
        return True
    if not GRC_SERVICE_USERNAME or not GRC_SERVICE_PASSWORD:
        return False

    async with _service_auth_lock:
        if _service_auth_cookie and not force:
            return True

        login_url = f"{GRC_BASE_URL.rstrip('/')}/auth/login"
        login_headers = {"Content-Type": "application/json"}
        tenant_slug = GRC_SERVICE_TENANT_SLUG or GRC_TENANT_SLUG
        if tenant_slug:
            login_headers["X-Tenant-Slug"] = tenant_slug

        try:
            async with httpx.AsyncClient(timeout=AUTH_TIMEOUT) as client:
                resp = await client.post(
                    login_url,
                    json={"username": GRC_SERVICE_USERNAME, "password": GRC_SERVICE_PASSWORD},
                    headers=login_headers,
                )
            if resp.status_code == 200:
                cookie = resp.cookies.get("grc_auth_token")
                if cookie:
                    _service_auth_cookie = cookie
                    logger.info("Service login to GRC succeeded (cookie acquired)")
                    return True
                logger.warning("Service login succeeded but grc_auth_token cookie was not returned")
                return False
            logger.warning("Service login failed: status=%s", resp.status_code)
            return False
        except Exception as exc:
            logger.warning("Service login failed with error: %s", exc)
            return False


def _extract_grc_auth_cookie(cookie_header: str) -> str:
    if not cookie_header:
        return ""
    for part in cookie_header.split(";"):
        token = part.strip()
        if token.startswith("grc_auth_token="):
            return token.split("=", 1)[1]
    return ""


async def _resolve_tenant_slug(headers: dict[str, str]) -> str:
    configured = GRC_TENANT_SLUG or GRC_SERVICE_TENANT_SLUG
    if configured:
        return configured

    cookie_header = headers.get("Cookie") or headers.get("cookie") or ""
    cookie_token = _extract_grc_auth_cookie(cookie_header)
    if not cookie_token:
        return ""

    cached = _cookie_slug_cache.get(cookie_token)
    if cached:
        return cached

    try:
        async with httpx.AsyncClient(timeout=AUTH_TIMEOUT) as client:
            resp = await client.get(
                f"{GRC_BASE_URL.rstrip('/')}/auth/me",
                headers={"Cookie": f"grc_auth_token={cookie_token}"},
            )
        if resp.status_code != 200:
            return ""
        payload = resp.json() if resp.content else {}
        tenant = payload.get("tenant") if isinstance(payload, dict) else {}
        slug = ""
        if isinstance(tenant, dict):
            slug = str(tenant.get("subdomain") or tenant.get("slug") or "").strip()
        if slug:
            _cookie_slug_cache[cookie_token] = slug
        return slug
    except Exception:
        return ""


def _normalized_path(path: str) -> str:
    return path.strip().strip("/")


def _build_offline_fallback(path: str, method: str) -> Optional[JSONResponse]:
    if not ENABLE_OFFLINE_FALLBACK or method.upper() != "GET":
        return None

    normalized = _normalized_path(path)
    payload = OFFLINE_FALLBACK_GET_RESPONSES.get(normalized)
    if payload is None:
        return None

    return JSONResponse(
        status_code=200,
        content=payload,
        headers={
            "X-Agent-Offline-Fallback": "true",
            "X-Agent-Upstream": "disconnected",
        },
    )


def _build_missing_route_fallback(path: str, method: str) -> Optional[JSONResponse]:
    if method.upper() != "GET":
        return None
    normalized = _normalized_path(path)
    payload = OFFLINE_FALLBACK_GET_RESPONSES.get(normalized)
    if payload is None:
        return None
    return JSONResponse(
        status_code=200,
        content=payload,
        headers={
            "X-Agent-Offline-Fallback": "true",
            "X-Agent-Upstream": "missing-route",
        },
    )


def _build_upstream_error(message: str, status_code: int) -> JSONResponse:
    return JSONResponse(
        status_code=status_code,
        content={
            "detail": message,
            "error_code": "UPSTREAM_UNREACHABLE",
            "upstream": GRC_BASE_URL,
            "offline_fallback_enabled": ENABLE_OFFLINE_FALLBACK,
        },
        headers={"X-Agent-Upstream": "disconnected"},
    )


@app.api_route("/{path:path}", methods=["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"])
async def proxy_to_grc(path: str, request: Request):
    """Proxy any unmatched request to the main GRC server."""
    full_path = f"/{path}"
    for prefix in AGENT_PREFIXES:
        if full_path.startswith(prefix):
            return Response(
                content=b'{"detail": "Not Found"}',
                status_code=404,
                media_type="application/json",
            )

    if ENABLE_REQUIRED_ROUTE_GATE:
        gate_result = await _check_required_route_gate(path, request.method)
        if gate_result is not None:
            _record_proxy_telemetry(path, request.method, "blocked_missing_route", status_code=424)
            return gate_result

    target_url = f"{GRC_BASE_URL.rstrip('/')}/{path}"
    if request.url.query:
        target_url += f"?{request.url.query}"

    headers = dict(request.headers)
    for skip in ("host", "content-length", "transfer-encoding"):
        headers.pop(skip, None)

    has_incoming_auth = _request_has_auth(headers)
    if not has_incoming_auth:
        if not GRC_AUTH_TOKEN and not _service_auth_cookie and GRC_SERVICE_USERNAME and GRC_SERVICE_PASSWORD:
            await _login_service_user()
        _apply_service_auth_headers(headers)

    if "x-tenant-slug" not in {k.lower() for k in headers}:
        resolved_slug = await _resolve_tenant_slug(headers)
        if resolved_slug:
            headers["X-Tenant-Slug"] = resolved_slug

    body = await request.body()

    try:
        async with httpx.AsyncClient(timeout=PROXY_TIMEOUT) as client:
            resp = await client.request(
                method=request.method,
                url=target_url,
                headers=headers,
                content=body,
            )

            if (
                resp.status_code == 401
                and GRC_SERVICE_USERNAME
                and GRC_SERVICE_PASSWORD
            ):
                # Caller's Authorization/cookie was missing or stale — strip it
                # and retry with the service account. In the hosted company-site
                # flow, visitors have no real Main GRC account, so the proxy
                # must always be able to self-auth.
                logger.warning(
                    "Upstream 401 on %s %s — retrying with service auth (had_incoming_auth=%s)",
                    request.method, target_url, has_incoming_auth,
                )
                relogged = await _login_service_user(force=True)
                if relogged:
                    retry_headers = {
                        k: v for k, v in headers.items()
                        if k.lower() not in ("authorization", "cookie")
                    }
                    _apply_service_auth_headers(retry_headers)
                    resp = await client.request(
                        method=request.method,
                        url=target_url,
                        headers=retry_headers,
                        content=body,
                    )
                    logger.info(
                        "Retry with service auth result: %s %s status=%s",
                        request.method, target_url, resp.status_code,
                    )

        if resp.status_code == 404:
            missing_route_fallback = _build_missing_route_fallback(path, request.method)
            if missing_route_fallback is not None:
                _record_proxy_telemetry(path, request.method, "fallback_on_upstream_404", status_code=200)
                return missing_route_fallback

        # Main GRC sometimes returns 5xx (nginx 502 when FastAPI backend is
        # restarting, 504 on timeout, etc.). For known safe GETs, serve the
        # offline fallback instead of leaking raw nginx HTML to the browser.
        if resp.status_code >= 500 and request.method.upper() == "GET":
            fallback = _build_offline_fallback(path, request.method)
            if fallback is not None:
                logger.warning(
                    "Upstream %s on %s %s — serving offline fallback",
                    resp.status_code, request.method, target_url,
                )
                _record_proxy_telemetry(path, request.method, "fallback_on_upstream_5xx", status_code=200)
                return fallback

        excluded_headers = {"content-encoding", "content-length", "transfer-encoding"}
        response_headers = {k: v for k, v in resp.headers.items() if k.lower() not in excluded_headers}
        outcome = "upstream_non_2xx"
        if 200 <= resp.status_code < 300:
            outcome = "upstream_success"
        elif resp.status_code == 401:
            outcome = "upstream_401"
        elif resp.status_code == 404:
            outcome = "upstream_404"
        elif resp.status_code >= 500:
            outcome = "upstream_5xx"
        _record_proxy_telemetry(path, request.method, outcome, status_code=resp.status_code)
        return Response(
            content=resp.content,
            status_code=resp.status_code,
            headers=response_headers,
            media_type=resp.headers.get("content-type"),
        )
    except httpx.ConnectError:
        fallback = _build_offline_fallback(path, request.method)
        if fallback is not None:
            _record_proxy_telemetry(path, request.method, "fallback_served", status_code=200)
            return fallback
        _record_proxy_telemetry(path, request.method, "upstream_connect_error", status_code=502)
        return _build_upstream_error(
            f"GRC server is not reachable. Make sure it is running on {GRC_BASE_URL}",
            status_code=502,
        )
    except httpx.ReadTimeout:
        fallback = _build_offline_fallback(path, request.method)
        if fallback is not None:
            _record_proxy_telemetry(path, request.method, "fallback_served", status_code=200)
            return fallback
        _record_proxy_telemetry(path, request.method, "upstream_timeout", status_code=504)
        return _build_upstream_error(
            "GRC server request timed out",
            status_code=504,
        )


@app.on_event("startup")
async def on_startup():
    logger.info("=" * 60)
    logger.info("ComplyVerse AI Agent Server starting on port %s", AGENT_SERVER_PORT)
    logger.info("Proxying all requests to GRC: %s", GRC_BASE_URL)
    logger.info("OpenAI configured: %s", bool(OPENAI_API_KEY))
    logger.info("Offline fallback mode: %s", "enabled" if ENABLE_OFFLINE_FALLBACK else "disabled")
    logger.info("Required route gate: %s", "enabled" if ENABLE_REQUIRED_ROUTE_GATE else "disabled")
    if GRC_AUTH_TOKEN:
        logger.info("GRC service auth: bearer token configured")
    elif GRC_AUTH_COOKIE:
        logger.info("GRC service auth: cookie configured")
    elif GRC_SERVICE_USERNAME and GRC_SERVICE_PASSWORD:
        ok = await _login_service_user()
        logger.info("GRC service auth: auto-login %s", "succeeded" if ok else "failed")
    else:
        logger.warning("GRC service auth is not configured; protected endpoints may return 401")
    logger.info("Docs: http://localhost:%s/docs", AGENT_SERVER_PORT)
    logger.info("=" * 60)


if __name__ == "__main__":
    import uvicorn

    # Reload is OFF by default so the server is stable when editors/linters
    # touch files. Set AGENT_RELOAD=1 to re-enable dev auto-reload.
    reload_enabled = os.environ.get("AGENT_RELOAD", "0") == "1"

    uvicorn.run(
        "ai_agent_server.main:app",
        host=AGENT_SERVER_HOST,
        port=AGENT_SERVER_PORT,
        reload=reload_enabled,
    )
