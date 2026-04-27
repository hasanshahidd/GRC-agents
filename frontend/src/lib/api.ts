import axios from "axios";

// All requests go to agent server (port 4100) which proxies to GRC (port 4000)
const API_BASE_URL = process.env.NEXT_PUBLIC_API_BASE_URL || "http://localhost:4100";
const LOGIN_URL = process.env.NEXT_PUBLIC_LOGIN_URL || "http://localhost:3000/login";
const DEFAULT_TENANT_SLUG = process.env.NEXT_PUBLIC_TENANT_SLUG || "";
const NO_LOGIN_MODE = (process.env.NEXT_PUBLIC_NO_LOGIN_MODE || "true").toLowerCase() === "true";

// Main GRC frontend base URL — used for "Open in Main GRC" deep-link buttons
// (PolicyAgent execution → /governance/documents/[id]?tab=gap-analysis;
//  ComplyChat execution → /complychat).
// Default points to the deployed demo to match the backend proxy target
// (agent server proxies API calls to https://demo.compliverse.ai/api).
// Override with NEXT_PUBLIC_GRC_FRONTEND_URL=http://localhost:3000 for local dev.
export const GRC_FRONTEND_URL = process.env.NEXT_PUBLIC_GRC_FRONTEND_URL || "https://demo.compliverse.ai";

function isUpstreamUnavailableError(error: any): boolean {
  const status = Number(error?.response?.status || 0);
  const code = String(error?.response?.data?.error_code || "");
  const detail = String(error?.response?.data?.detail || error?.message || "").toLowerCase();
  return (
    status === 502 ||
    status === 504 ||
    code === "UPSTREAM_UNREACHABLE" ||
    detail.includes("not reachable") ||
    detail.includes("timed out") ||
    detail.includes("unable to connect")
  );
}

function getStoredToken(): string | null {
  if (typeof window === "undefined") return null;
  return (
    localStorage.getItem("token") ||
    localStorage.getItem("access_token") ||
    localStorage.getItem("auth_token")
  );
}

const apiClient = axios.create({
  baseURL: API_BASE_URL,
  withCredentials: true,
  timeout: 900000, // 15 min for long reasoning
  headers: { "Content-Type": "application/json" },
});

// Auth interceptor -- same as main GRC
apiClient.interceptors.request.use((config) => {
  if (typeof window !== "undefined") {
    const token = getStoredToken();
    if (token) config.headers.Authorization = `Bearer ${token}`;
    const slug = localStorage.getItem("tenant_slug") || DEFAULT_TENANT_SLUG;
    if (slug) config.headers["X-Tenant-Slug"] = slug;
  }
  // Verbose request logging (can be silenced by setting window.__AGENT_LOG__ = false)
  const verbose = typeof window === "undefined" || (window as any).__AGENT_LOG__ !== false;
  if (verbose) {
    const fullUrl = `${config.baseURL || ""}${config.url || ""}`;
    // eslint-disable-next-line no-console
    console.log(`%c[agent-api] -> ${String(config.method || "GET").toUpperCase()} ${fullUrl}`, "color:#4f46e5", {
      params: config.params,
      data: config.data,
    });
    (config as any).__startedAt = Date.now();
  }
  return config;
});

apiClient.interceptors.response.use(
  (response) => {
    const verbose = typeof window === "undefined" || (window as any).__AGENT_LOG__ !== false;
    if (verbose) {
      const startedAt = (response.config as any).__startedAt;
      const durationMs = startedAt ? Date.now() - startedAt : null;
      // eslint-disable-next-line no-console
      console.log(
        `%c[agent-api] <- ${String(response.config.method || "GET").toUpperCase()} ${response.config.url} status=${response.status}${
          durationMs != null ? ` duration=${durationMs}ms` : ""
        }`,
        "color:#059669",
        response.data,
      );
    }
    return response;
  },
  (error) => {
    const verbose = typeof window === "undefined" || (window as any).__AGENT_LOG__ !== false;
    if (verbose) {
      const startedAt = (error.config as any)?.__startedAt;
      const durationMs = startedAt ? Date.now() - startedAt : null;
      // eslint-disable-next-line no-console
      console.log(
        `%c[agent-api] !! ${String(error.config?.method || "GET").toUpperCase()} ${error.config?.url} status=${
          error.response?.status || "network"
        }${durationMs != null ? ` duration=${durationMs}ms` : ""}`,
        "color:#dc2626",
        error.response?.data || error.message,
      );
    }
    if (error.response?.status === 401 && typeof window !== "undefined") {
      if (!NO_LOGIN_MODE) {
        localStorage.removeItem("token");
        const redirect = encodeURIComponent(window.location.href);
        window.location.href = `${LOGIN_URL}?redirect=${redirect}`;
      }
    }
    return Promise.reject(error);
  }
);

export default apiClient;

// ---------------------------------------------------------------------------
// Agentic Orchestrator API -- exact same endpoints as main GRC
// ---------------------------------------------------------------------------
export const agenticApi = {
  generatePlan: (data: {
    module: "policy" | "evidence" | "framework";
    intent: string;
    trigger_type?: "manual" | "event" | "scheduled";
    trigger_source?: string;
    context?: Record<string, unknown>;
  }) => apiClient.post("/agentic-orchestrator/plans/generate", data),

  approvePlan: (runId: number, data: { approved: boolean; comments?: string }) =>
    apiClient.post(`/agentic-orchestrator/plans/${runId}/approve`, data),

  executePlan: (runId: number, data?: { comments?: string }) =>
    apiClient.post(`/agentic-orchestrator/plans/${runId}/execute`, data ?? {}),

  triggerReasoning: (data: {
    module: "policy" | "evidence";
    task_key: string;
    payload?: Record<string, unknown>;
  }) =>
    apiClient.post("/agentic-orchestrator/triggers/manual/reasoning", data, {
      timeout: 900000,
    }),

  triggerExecution: (data: { run_id: number }) =>
    apiClient.post("/agentic-orchestrator/triggers/manual/execution", data),

  listRuns: async (params?: { limit?: number }) => {
    try {
      return await apiClient.get("/agentic-orchestrator/runs", { params });
    } catch (error) {
      if (isUpstreamUnavailableError(error)) {
        return { data: [] } as any;
      }
      throw error;
    }
  },

  getRun: (runId: number) =>
    apiClient.get(`/agentic-orchestrator/runs/${runId}`),

  deleteRun: (runId: number) =>
    apiClient.delete(`/agentic-orchestrator/runs/${runId}`),

  getApprovalChains: async () => {
    try {
      return await apiClient.get("/agentic/approval-chains");
    } catch (error) {
      if (isUpstreamUnavailableError(error)) {
        return { data: { chains: [] } } as any;
      }
      throw error;
    }
  },

  getPendingApprovalsCount: async () => {
    try {
      return await apiClient.get("/agentic/pending-approvals/count");
    } catch (error) {
      if (isUpstreamUnavailableError(error)) {
        return { data: { count: 0 } } as any;
      }
      throw error;
    }
  },
};

// ---------------------------------------------------------------------------
// Governance API -- documents, policy parsing, gap analysis
// ---------------------------------------------------------------------------
export const governanceApi = {
  getDocuments: async (params?: Record<string, unknown>) => {
    try {
      return await apiClient.get("/governance/documents", { params });
    } catch (error) {
      if (isUpstreamUnavailableError(error)) {
        return { data: { items: [], total: 0 } } as any;
      }
      throw error;
    }
  },

  getDocument: (id: number) => apiClient.get(`/governance/documents/${id}`),

  // Verified path on live Main GRC: /governance/documents/upload-with-file
  // (POST /governance/documents/upload does not exist; returned 405.)
  uploadDocumentWithFile: (formData: FormData) =>
    apiClient.post("/governance/documents/upload-with-file", formData, {
      headers: { "Content-Type": "multipart/form-data" },
      timeout: 120000,
    }),

  // Verified live Main GRC routes under /governance/documents/{id}/...:
  //   POST /parse-policy       -> trigger parse
  //   GET  /parse-status       -> parse status
  //   GET  /policy-statements  -> fetch parsed statements
  parsePolicy: (documentId: number) =>
    apiClient.post(`/governance/documents/${documentId}/parse-policy`, {}, { timeout: 900000 }),

  getParseStatus: (documentId: number) =>
    apiClient.get(`/governance/documents/${documentId}/parse-status`),

  getDocumentPolicyStatements: (documentId: number) =>
    apiClient.get(`/governance/documents/${documentId}/policy-statements`),

  // Gap analysis
  runGapAnalysis: (data: { document_id: number; framework_ids?: number[]; run_all?: boolean }) =>
    apiClient.post("/governance/gap-analysis/run", data, { timeout: 300000 }),

  getGapRuns: (documentId: number) =>
    apiClient.get(`/governance/gap-analysis/runs/${documentId}`),

  getGapFindings: (documentId: number, params?: Record<string, unknown>) =>
    apiClient.get(`/governance/gap-analysis/findings/document/${documentId}`, { params }),

  updateGapFinding: (findingId: number, data: Record<string, unknown>) =>
    apiClient.put(`/governance/gap-analysis/findings/${findingId}`, data),
};

// ---------------------------------------------------------------------------
// Framework API
// ---------------------------------------------------------------------------
export const frameworkApi = {
  getFrameworks: async () => {
    try {
      return await apiClient.get("/framework-upload/upload");
    } catch (error) {
      if (isUpstreamUnavailableError(error)) {
        return { data: [] } as any;
      }
      throw error;
    }
  },
  getFrameworkControls: (id: number) => apiClient.get(`/framework-upload/frameworks/${id}/controls`),
};

// ---------------------------------------------------------------------------
// Agent-specific API (extra endpoints on agent server only)
// ---------------------------------------------------------------------------
export const agentExtraApi = {
  health: () => apiClient.get("/agent-health"),

  // Standalone AI gap analysis (runs on agent server)
  runLocalGapAnalysis: (data: {
    document_id: number;
    framework_ids?: number[];
    run_all?: boolean;
  }) => apiClient.post("/agent/gap-analysis/run", data, { timeout: 300000 }),

  listAgentRuns: (limit?: number) =>
    apiClient.get("/agent/runs", { params: { limit } }),

  getAgentRun: (runId: string) => apiClient.get(`/agent/runs/${runId}`),
};

// ---------------------------------------------------------------------------
// ComplyAgent API -- proxied to main GRC.
// ComplyAgent has TWO reasoning parts:
//   1. Evidence Linking — pick an uploaded evidence; AI suggests which framework
//      controls + policy statements it links to (task_key=evidence_link_suggest).
//   2. Framework Coverage Gap — pick a framework; AI shows which controls lack
//      evidence and what evidence is needed (task_key=framework_evidence_gap).
// Both run through the agentic orchestrator's manual reasoning trigger.
// ---------------------------------------------------------------------------
export const complyAgentApi = {
  // Lists uploaded evidence files from main GRC, including OCR status,
  // quality score, and control_mappings_count (== "Connections" column).
  // Mirrors the /evidence-mgmt/items endpoint that the main GRC evidence
  // page itself uses.
  listEvidence: async (params?: Record<string, unknown>) => {
    try {
      return await apiClient.get("/evidence-mgmt/items", { params });
    } catch (error) {
      if (isUpstreamUnavailableError(error)) {
        return { data: { items: [], total: 0 } } as any;
      }
      throw error;
    }
  },

  // Upload a NEW evidence file directly from inside the agent UI. Multipart
  // form-data hits Main GRC's POST /evidence-mgmt/upload, which writes the
  // file to disk, creates the Evidence row, and queues OCR. Returns the
  // freshly-created evidence record (with .id) so the caller can auto-select
  // it in the picker.
  uploadEvidence: (formData: FormData) =>
    apiClient.post("/evidence-mgmt/upload", formData, {
      headers: { "Content-Type": "multipart/form-data" },
      // OCR + virus scan can stretch this on bigger files
      timeout: 120000,
    }),

  // Fetches a single framework's parsed controls so the framework-coverage
  // panel can render per-control rows.
  getFrameworkControls: async (frameworkId: number) => {
    try {
      return await apiClient.get(`/framework-upload/frameworks/${frameworkId}/controls`);
    } catch (error) {
      if (isUpstreamUnavailableError(error)) {
        return { data: [] } as any;
      }
      throw error;
    }
  },

  // Triggers Part 1: evidence -> control/policy link suggestions.
  // Empty framework_ids/document_ids = scan everything (all active frameworks
  // + all governance documents). Selected lists = scope down. The backend
  // also pre-filters clauses by keyword overlap to cut wasted OpenAI calls.
  triggerEvidenceLink: (data: { evidence_id: number; framework_ids?: number[]; document_ids?: number[] }) =>
    apiClient.post(
      "/agentic-orchestrator/triggers/manual/reasoning",
      {
        module: "evidence",
        task_key: "evidence_link_suggest",
        payload: data,
      },
      { timeout: 900000 },
    ),

  // Triggers Part 2: framework -> evidence-coverage gap.
  triggerFrameworkGap: (data: { framework_id: number }) =>
    apiClient.post(
      "/agentic-orchestrator/triggers/manual/reasoning",
      {
        module: "framework",
        task_key: "framework_evidence_gap",
        payload: data,
      },
      { timeout: 900000 },
    ),
};

// ---------------------------------------------------------------------------
// Handoff API -- Main GRC execution pages (or the agent UI itself) pull
// reasoning bundles from the agent server using these endpoints.
// ---------------------------------------------------------------------------
export const handoffApi = {
  getRunBundle: (runId: number) =>
    apiClient.get(`/agentic-orchestrator/runs/${runId}/handoff`),

  getDocumentIndex: (documentId: number, taskKey?: string) =>
    apiClient.get(`/agentic-orchestrator/handoff/document/${documentId}`, {
      params: taskKey ? { task_key: taskKey } : undefined,
    }),
};

// ---------------------------------------------------------------------------
// Two-tier entitlement gate (UI-only, no payment backend yet):
//
//   1. "system"  — paywall at app entry. User must buy a plan to see anything
//                  beyond the pricing page.
//   2. "grc"     — paywall before approving/executing a reasoning run. User
//                  must hold a Main GRC tier plan to dispatch execution.
//
// Both flags persist in localStorage. Buying any plan from /pricing activates
// the relevant tier(s). For now "Pro" or higher activates BOTH; the cheapest
// tier activates only "system" so the second paywall fires on Approve.
// ---------------------------------------------------------------------------
const ENTITLEMENT_KEY = "complyverse_execution_entitlement";
const SYSTEM_KEY = "complyverse_system_entitlement";
const GRC_KEY = "complyverse_grc_entitlement";

function readFlag(key: string): boolean {
  if (typeof window === "undefined") return false;
  return localStorage.getItem(key) === "active";
}

function writeFlag(key: string, plan: string) {
  if (typeof window === "undefined") return;
  localStorage.setItem(key, "active");
  localStorage.setItem(`${key}_plan`, plan);
  localStorage.setItem(`${key}_at`, new Date().toISOString());
}

function clearFlag(key: string) {
  if (typeof window === "undefined") return;
  localStorage.removeItem(key);
  localStorage.removeItem(`${key}_plan`);
  localStorage.removeItem(`${key}_at`);
}

export const entitlementApi = {
  // Legacy single-flag API. Stays as an alias for SYSTEM tier so older callers
  // (e.g. /execute/comply) keep working.
  has: (): boolean => readFlag(ENTITLEMENT_KEY) || readFlag(SYSTEM_KEY),
  activate: (plan: string = "pro") => {
    writeFlag(ENTITLEMENT_KEY, plan);
    // "pro" and "enterprise" unlock the GRC tier too. "starter" only unlocks
    // system access — the GRC paywall will still fire on Approve.
    writeFlag(SYSTEM_KEY, plan);
    if (plan === "pro" || plan === "enterprise" || plan === "team") {
      writeFlag(GRC_KEY, plan);
    }
  },
  clear: () => {
    clearFlag(ENTITLEMENT_KEY);
    clearFlag(SYSTEM_KEY);
    clearFlag(GRC_KEY);
  },
  plan: (): string | null => {
    if (typeof window === "undefined") return null;
    return localStorage.getItem(`${ENTITLEMENT_KEY}_plan`)
        || localStorage.getItem(`${SYSTEM_KEY}_plan`);
  },

  // New tier-aware checks.
  hasSystemAccess: (): boolean => readFlag(SYSTEM_KEY) || readFlag(ENTITLEMENT_KEY),
  hasGrcPlan: (): boolean => readFlag(GRC_KEY) || readFlag(ENTITLEMENT_KEY),
  activateGrc: (plan: string = "pro") => writeFlag(GRC_KEY, plan),
};
