# ComplyVerse AI Agent System

Self-contained agent server + UI. Talks to deployed Main GRC at
`https://demo.compliverse.ai/api` over HTTP — no Main GRC source needed
to run this.

## Layout

```
ai-agent-system/
├── backend/                      Python FastAPI agent server (port 4100)
│   ├── ai_agent_server/          the package — main.py, services/, routers/, ...
│   │   ├── main.py               app entry, CORS, health probes
│   │   ├── grc_client.py         httpx wrapper for Main GRC API calls
│   │   ├── routers/              FastAPI routes (orchestrator, execution, gap, ...)
│   │   ├── services/
│   │   │   ├── agentic_orchestrator_service.py    Flow 1 + Flow 2 dispatchers
│   │   │   ├── reasoning_service.py               OpenAI prompts (3 separate)
│   │   │   ├── execution_service.py               action executors → Main GRC
│   │   │   └── plan_service.py
│   │   ├── schemas/models.py     Pydantic shapes
│   │   └── logs/                 agent-server.log + persisted run state
│   └── requirements.txt          Python deps
└── frontend/                     Next.js 14 UI (port 3100)
    ├── src/app/
    │   ├── policy-agent/         PolicyAgent: reasoning / activity / approvals
    │   ├── comply-agent/         ComplyAgent: reasoning / activity / approvals
    │   ├── pricing/              entitlement activation (system + GRC tiers)
    │   ├── gap-analysis/         post-execute gap findings
    │   └── ...
    ├── src/components/
    │   ├── Sidebar.tsx           agent-grouped nav
    │   ├── EntitlementGate.tsx   page-level paywall wrapper
    │   ├── AgentActivity.tsx     shared activity list (PolicyAgent)
    │   └── ProcessingOverlay.tsx animated step modal
    ├── src/hooks/                useRunOrchestrator, useComplyReasonOrchestrator,
    │                              useExecuteOrchestrator
    ├── src/lib/api.ts            axios + agenticApi/complyAgentApi/entitlementApi
    └── .env.local                NEXT_PUBLIC_API_BASE_URL=http://localhost:4100
                                  NEXT_PUBLIC_GRC_FRONTEND_URL=https://demo.compliverse.ai
```

## Run

```bash
# backend (port 4100)
cd ai-agent-system/backend
python -m uvicorn ai_agent_server.main:app --host 0.0.0.0 --port 4100

# frontend (port 3100)
cd ai-agent-system/frontend
npm run dev
```

Open http://localhost:3100.

## Required env

**Backend** — set in environment or a `.env` file in `backend/`:
- `OPENAI_API_KEY` — required for any AI reasoning
- `GRC_BASE_URL` — defaults to `https://demo.compliverse.ai/api`
- `GRC_SERVICE_USERNAME` / `GRC_SERVICE_PASSWORD` — service account for
  authenticated calls to Main GRC (if auth needed)
- `AGENT_CORS_ORIGINS` — comma-separated, defaults to localhost:3100/3000

**Frontend** — `frontend/.env.local`:
- `NEXT_PUBLIC_API_BASE_URL=http://localhost:4100`
- `NEXT_PUBLIC_GRC_FRONTEND_URL=https://demo.compliverse.ai`
- `NEXT_PUBLIC_TENANT_SLUG=hassancompany`

## Two agents

**PolicyAgent** (`/policy-agent`) — reasons over a policy doc against framework
controls, emits gap findings, executes them as updates inside Main GRC's
gap-analysis table.

**ComplyAgent** (`/comply-agent`) — two flows:
- **Flow 1: evidence linking** — given an evidence item, find which framework
  controls + policy statements it covers, write the links into Main GRC.
- **Flow 2: framework coverage** — given a framework, mark each control
  covered/uncovered, AI-suggest concrete artifacts for uncovered ones,
  optionally execute to create placeholder evidence records linked to each
  control.

Each agent has its own dedicated **Activity** and **Approvals** pages — runs
from one agent never appear on the other.
