#!/usr/bin/env bash
# Replit (and any single-process host) entry point. Boots the FastAPI
# backend on :4100 and the Next.js frontend on :3100, forwards both
# stdouts/stderrs together. SIGTERM kills both children.

set -e
ROOT="$(cd "$(dirname "$0")" && pwd)"

# ---------- one-time install on first boot ----------
if [ ! -d "$ROOT/backend/.venv" ]; then
  echo "[start] creating Python venv..."
  python3 -m venv "$ROOT/backend/.venv"
fi
source "$ROOT/backend/.venv/bin/activate"
echo "[start] installing Python deps..."
pip install --quiet --upgrade pip
pip install --quiet -r "$ROOT/backend/ai_agent_server/requirements.txt"

if [ ! -d "$ROOT/frontend/node_modules" ]; then
  echo "[start] installing Node deps (npm ci)..."
  (cd "$ROOT/frontend" && npm ci --no-audit --no-fund)
fi

# ---------- env ----------
# Replit's Secrets are exposed as env vars automatically. If a local .env
# exists (dev mode) we source it too.
if [ -f "$ROOT/backend/ai_agent_server/.env" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$ROOT/backend/ai_agent_server/.env"
  set +a
fi

# ---------- run both services ----------
echo "[start] booting backend on :4100 and frontend on :3100..."

(
  cd "$ROOT/backend" && \
  exec python -m uvicorn ai_agent_server.main:app \
       --host 0.0.0.0 --port "${AGENT_SERVER_PORT:-4100}" \
       --log-level info
) &
BACKEND_PID=$!

(
  cd "$ROOT/frontend" && \
  exec npm run dev -- --port 3100 --hostname 0.0.0.0
) &
FRONTEND_PID=$!

trap 'echo "[start] shutting down..."; kill $BACKEND_PID $FRONTEND_PID 2>/dev/null; wait' INT TERM

wait
