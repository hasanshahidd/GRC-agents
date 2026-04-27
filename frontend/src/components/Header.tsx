"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { agentExtraApi } from "@/lib/api";

export default function Header() {
  const queryClient = useQueryClient();
  const healthQuery = useQuery({
    queryKey: ["agent-health"],
    queryFn: () => agentExtraApi.health().then((r) => r.data),
    refetchInterval: 15000,
  });

  const health = healthQuery.data;
  // True while we're waiting for the very first agent-health response. Once
  // we have data the pills render real state — they don't flicker back to
  // "checking" on subsequent background refetches.
  const checking = !health && (healthQuery.isLoading || healthQuery.isFetching);

  return (
    <header className="top-nav flex h-14 items-center justify-between px-6">
      <div className="text-sm font-medium text-white/90">
        AI Agent Server
      </div>
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={async () => {
            await healthQuery.refetch();
            await queryClient.invalidateQueries({ queryKey: ["agentic-workspace-runs"] });
            await queryClient.invalidateQueries({ queryKey: ["agentic-workspace-policies"] });
            await queryClient.invalidateQueries({ queryKey: ["agentic-workspace-frameworks"] });
            await queryClient.invalidateQueries({ queryKey: ["agentic-pending-runs"] });
          }}
          className="inline-flex items-center gap-1.5 rounded-full bg-white/10 px-2.5 py-1 text-xs font-medium text-white/90 hover:bg-white/20"
          title="Recheck agent and upstream connectivity"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${healthQuery.isFetching ? "animate-spin" : ""}`} />
          Recheck
        </button>
        <span
          className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium ${
            checking
              ? "bg-slate-500/20 text-slate-200"
              : health?.grc_connection === "connected"
                ? "bg-emerald-500/20 text-emerald-200"
                : "bg-red-500/20 text-red-200"
          }`}
          title={health?.grc_url ? `Upstream: ${health.grc_url}` : undefined}
        >
          <span
            className={`h-1.5 w-1.5 rounded-full ${
              checking
                ? "bg-slate-400 animate-pulse"
                : health?.grc_connection === "connected"
                  ? "bg-emerald-400"
                  : "bg-red-400"
            }`}
          />
          GRC {checking ? "Checking…" : health?.grc_connection === "connected" ? "Connected" : "Disconnected"}
        </span>
        {(() => {
          // Three-state OpenAI pill: Ready (auth + quota), Quota / Auth Failed,
          // or Not Set. Tooltip surfaces the exact OpenAI error code & message.
          const configured = !!health?.openai_configured;
          const authOk = !!health?.openai_authenticated;
          const quotaOk = !!health?.openai_quota_ok;
          const errCode = String(health?.openai_error_code || "");
          const errMsg = String(health?.openai_error_message || "");

          let label = checking ? "Checking…" : "Not Set";
          let toneClass = checking ? "bg-slate-500/20 text-slate-200" : "bg-amber-500/20 text-amber-200";
          let dotClass = checking ? "bg-slate-400 animate-pulse" : "bg-amber-400";
          let title = checking ? "Checking OpenAI status…" : "OPENAI_API_KEY is not configured.";

          if (!checking && configured) {
            if (authOk && quotaOk) {
              label = "Ready";
              toneClass = "bg-emerald-500/20 text-emerald-200";
              dotClass = "bg-emerald-400";
              title = "OpenAI authenticated and quota verified (1-token ping).";
            } else if (!authOk) {
              label = "Auth Failed";
              toneClass = "bg-red-500/20 text-red-200";
              dotClass = "bg-red-400";
              title = `OpenAI auth failed${errCode ? ` (${errCode})` : ""}${errMsg ? `: ${errMsg}` : ""}`;
            } else if (/quota|insufficient|429|billing/i.test(errCode + " " + errMsg)) {
              label = "Quota Exhausted";
              toneClass = "bg-red-500/20 text-red-200";
              dotClass = "bg-red-400";
              title = `OpenAI billing/quota issue${errCode ? ` (${errCode})` : ""}${errMsg ? `: ${errMsg}` : ""}`;
            } else {
              label = "Probe Failed";
              toneClass = "bg-amber-500/20 text-amber-200";
              dotClass = "bg-amber-400";
              title = `OpenAI probe failed${errCode ? ` (${errCode})` : ""}${errMsg ? `: ${errMsg}` : ""}`;
            }
          }

          return (
            <span
              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium ${toneClass}`}
              title={title}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${dotClass}`} />
              OpenAI {label}
            </span>
          );
        })()}
        <span
          className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium ${
            checking
              ? "bg-slate-500/20 text-slate-200"
              : health?.offline_fallback_enabled
                ? "bg-cyan-500/20 text-cyan-200"
                : "bg-slate-500/20 text-slate-200"
          }`}
        >
          Fallback {checking ? "…" : health?.offline_fallback_enabled ? "On" : "Off"}
        </span>
      </div>
    </header>
  );
}
