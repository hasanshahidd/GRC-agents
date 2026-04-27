import os
from dotenv import load_dotenv

load_dotenv(os.path.join(os.path.dirname(__file__), ".env"))

# Main GRC server that this agent communicates with
GRC_BASE_URL = os.environ.get("GRC_BASE_URL", "http://localhost:4000/grc")

# OpenAI
OPENAI_API_KEY = os.environ.get("OPENAI_API_KEY", "")
OPENAI_BASE_URL = os.environ.get("OPENAI_BASE_URL", "https://api.openai.com/v1")
OPENAI_MODEL = os.environ.get("OPENAI_MODEL", "gpt-4o-mini")

# This server
AGENT_SERVER_PORT = int(os.environ.get("AGENT_SERVER_PORT", "4100"))
AGENT_SERVER_HOST = os.environ.get("AGENT_SERVER_HOST", "0.0.0.0")

# Keep agent UI usable when upstream GRC is temporarily unavailable.
ENABLE_OFFLINE_FALLBACK = os.environ.get("ENABLE_OFFLINE_FALLBACK", "true").lower() == "true"

# When true, block known critical routes if upstream OpenAPI says they are not deployed.
# Keep false during compatibility-first phase.
ENABLE_REQUIRED_ROUTE_GATE = os.environ.get("ENABLE_REQUIRED_ROUTE_GATE", "false").lower() == "true"

# Auth — token used to authenticate with the GRC server on behalf of the agent
GRC_AUTH_TOKEN = os.environ.get("GRC_AUTH_TOKEN", "")

# Optional cookie token for GRC auth (grc_auth_token cookie value)
GRC_AUTH_COOKIE = os.environ.get("GRC_AUTH_COOKIE", "")

# Optional tenant slug forwarded when requests don't include tenant context
GRC_TENANT_SLUG = os.environ.get("GRC_TENANT_SLUG", "")

# Optional service credentials for automatic login to GRC when no token/cookie is provided
GRC_SERVICE_USERNAME = os.environ.get("GRC_SERVICE_USERNAME", "")
GRC_SERVICE_PASSWORD = os.environ.get("GRC_SERVICE_PASSWORD", "")
GRC_SERVICE_TENANT_SLUG = os.environ.get("GRC_SERVICE_TENANT_SLUG", "")
