# Data model

## TL;DR — there is no SQL

The agent server is **stateless except for one JSON file**. It does NOT host
its own database. All authoritative data lives in the deployed Main GRC at
`https://demo.compliverse.ai/api` (Postgres). The agent reads from / writes
to Main GRC over HTTPS via [`grc_client.py`](backend/ai_agent_server/grc_client.py).

So there is nothing to seed, no migrations to run, no schema to load.

## What the agent persists

One file: `backend/ai_agent_server/logs/agentic_runs.json`.

Shape (regenerated on first run, gitignored):

```jsonc
[
  {
    "id": 42,
    "module": "evidence",                  // 'policy' | 'evidence' | 'framework'
    "task_key": "evidence_link_suggest",
    "status": "completed",                 // queued | running | completed | failed
    "approval_status": "pending",          // pending | approved | auto | rejected
    "risk_level": "high",                  // low | medium | high
    "confidence": 72.4,                    // 0-100
    "payload": { /* original trigger payload */ },
    "trace": { /* full reasoning output: links, summaries, etc. */ },
    "metrics": { "framework_links": 8, "policy_links": 2, "uncovered": 12 },
    "created_at": "2026-04-27T13:41:55Z",
    "updated_at": "2026-04-27T13:42:30Z"
  }
]
```

Used by the activity / approvals pages so runs survive server restarts.

## Where real data lives (Main GRC)

| Concept | Main GRC table | Read endpoint | Write endpoint |
|---|---|---|---|
| Frameworks | `grc_uploaded_frameworks` | `GET /framework-upload/upload` | n/a here |
| Parsed controls | `grc_parsed_framework_controls` | `GET /framework-upload/parser/{id}/controls` | n/a here |
| Framework controls (linkable) | `grc_framework_controls` | (resolved via `link-from-ai`) | `POST /evidence-mgmt/links/{evidence_id}/link-from-ai` |
| Evidence | `grc_evidence` | `GET /evidence-mgmt/items` | `POST /evidence-mgmt/items` and `POST /evidence-mgmt/upload` |
| OCR content | `grc_evidence.ocr_content` | `GET /evidence-mgmt/ocr/{id}/ocr-content` | `POST /evidence-mgmt/ocr/{id}/process-ocr` |
| Governance docs | `grc_documents` | `GET /governance/documents` | n/a here |
| Policy statements | `grc_policy_statements` | `GET /governance/documents/{id}/policy-statements` | n/a here |
| Evidence ↔ control mappings | `grc_evidence_control_mappings` | included in `/evidence-mgmt/items/{id}` | written by `link-from-ai` |

The agent only ever calls the endpoints on the right column. It does not
talk to the database directly.

## To run against your own Main GRC

Set `GRC_BASE_URL` in `backend/.env` to point at your Main GRC API root,
plus a service-account username/password if your GRC needs auth. The agent
will call your GRC the same way it calls the demo.
