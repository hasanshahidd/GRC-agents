"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import {
  Activity,
  Brain,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Cpu,
  ExternalLink,
  LayoutDashboard,
  ShieldCheck,
  Sparkles,
  Workflow,
} from "lucide-react";
import { GRC_FRONTEND_URL } from "@/lib/api";

type IconType = React.ComponentType<{ className?: string }>;

type InternalItem = {
  href: string;
  label: string;
  icon: IconType;
  match?: (pathname: string) => boolean;
};

type ExternalItem = {
  href: string;
  label: string;
  icon: IconType;
  external: true;
};

type AgentItem = InternalItem | ExternalItem;

type AgentGroup = {
  key: string;
  name: string;
  tagline: string;
  accent: "indigo" | "emerald";
  icon: IconType;
  rootHref: string;
  items: AgentItem[];
};

const topLevel: InternalItem[] = [
  { href: "/", label: "Workspace", icon: LayoutDashboard },
];

const agents: AgentGroup[] = [
  {
    key: "policy-agent",
    name: "PolicyAgent",
    tagline: "Reasoning",
    accent: "indigo",
    icon: Brain,
    rootHref: "/policy-agent",
    items: [
      { href: "/policy-agent", label: "Reasoning", icon: Workflow },
      { href: "/policy-agent/activity", label: "Activity", icon: Activity },
      { href: "/policy-agent/approvals", label: "Approvals", icon: CheckSquare },
    ],
  },
  {
    key: "comply-agent",
    name: "ComplyAgent",
    tagline: "Evidence + Framework",
    accent: "emerald",
    icon: ShieldCheck,
    rootHref: "/comply-agent",
    items: [
      { href: "/comply-agent", label: "Reasoning", icon: Workflow },
      { href: "/comply-agent/activity", label: "Activity", icon: Activity },
      { href: "/comply-agent/approvals", label: "Approvals", icon: CheckSquare },
    ],
  },
];

const footerNav: InternalItem[] = [
  { href: "/pricing", label: "Pricing", icon: Sparkles },
];

const accentClasses = {
  indigo: {
    iconWrap: "bg-indigo-100 text-indigo-700",
    activeItem: "bg-indigo-50 text-indigo-700 border-indigo-600",
    rail: "border-indigo-200",
  },
  emerald: {
    iconWrap: "bg-emerald-100 text-emerald-700",
    activeItem: "bg-emerald-50 text-emerald-700 border-emerald-600",
    rail: "border-emerald-200",
  },
} as const;

function isInternalActive(pathname: string, item: InternalItem): boolean {
  if (item.match) return item.match(pathname);
  if (item.href === "/") return pathname === "/";
  return pathname === item.href || pathname.startsWith(`${item.href}/`);
}

function InternalNavLink({
  item,
  active,
  activeClass,
}: {
  item: InternalItem;
  active: boolean;
  activeClass: string;
}) {
  return (
    <Link
      href={item.href}
      className={`flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-all duration-150 ${
        active
          ? `${activeClass} border-l-2 -ml-0.5 pl-[calc(0.75rem+2px)]`
          : "text-slate-600 hover:bg-slate-50 hover:text-slate-900"
      }`}
    >
      <item.icon className="h-4 w-4" />
      {item.label}
    </Link>
  );
}

function ExternalNavLink({ item }: { item: ExternalItem }) {
  return (
    <a
      href={item.href}
      target="_blank"
      rel="noopener noreferrer"
      className="flex items-center justify-between gap-3 rounded-lg px-3 py-2 text-sm font-medium text-slate-600 transition-all duration-150 hover:bg-slate-50 hover:text-slate-900"
    >
      <span className="flex items-center gap-3">
        <item.icon className="h-4 w-4" />
        {item.label}
      </span>
      <ExternalLink className="h-3 w-3 text-slate-400" />
    </a>
  );
}

const STORAGE_KEY = "agent_sidebar_expanded";

function loadExpanded(initial: Record<string, boolean>): Record<string, boolean> {
  if (typeof window === "undefined") return initial;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return initial;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? { ...initial, ...parsed } : initial;
  } catch {
    return initial;
  }
}

export default function Sidebar() {
  const pathname = usePathname();

  // Auto-expand the group containing the current page; persist user toggles.
  const [expanded, setExpanded] = useState<Record<string, boolean>>(() => {
    const initial: Record<string, boolean> = {};
    for (const a of agents) initial[a.key] = pathname.startsWith(a.rootHref);
    return initial;
  });

  useEffect(() => {
    setExpanded((prev) => {
      const stored = loadExpanded(prev);
      const next = { ...stored };
      for (const a of agents) {
        if (pathname.startsWith(a.rootHref)) next[a.key] = true;
      }
      return next;
    });
  }, [pathname]);

  const toggleAgent = (key: string) => {
    setExpanded((prev) => {
      const next = { ...prev, [key]: !prev[key] };
      if (typeof window !== "undefined") {
        try {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
        } catch {
          // ignore quota / private-mode errors
        }
      }
      return next;
    });
  };

  return (
    <aside className="flex h-screen w-64 flex-col border-r border-slate-200 bg-white shadow-sidebar">
      {/* Logo */}
      <div className="flex h-14 items-center gap-3 border-b border-slate-200 px-4">
        <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--color-base)]">
          <Cpu className="h-4 w-4 text-white" />
        </div>
        <div>
          <p className="text-sm font-semibold text-slate-900">AI Agent</p>
          <p className="text-[10px] text-slate-500">ComplyVerse</p>
        </div>
      </div>

      {/* Nav */}
      <nav className="flex-1 space-y-5 overflow-y-auto px-3 py-4">
        {/* Top-level */}
        <div className="space-y-1">
          {topLevel.map((item) => (
            <InternalNavLink
              key={item.href}
              item={item}
              active={isInternalActive(pathname, item)}
              activeClass="bg-primary-50 text-primary-700 border-primary-600"
            />
          ))}
        </div>

        {/* Agent groups */}
        {agents.map((agent) => {
          const accent = accentClasses[agent.accent];
          const groupActive = pathname.startsWith(agent.rootHref);
          const isOpen = !!expanded[agent.key];
          return (
            <section key={agent.key} className="space-y-1">
              <button
                type="button"
                onClick={() => toggleAgent(agent.key)}
                aria-expanded={isOpen}
                aria-controls={`${agent.key}-items`}
                className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-slate-50 ${groupActive ? "bg-slate-50" : ""}`}
              >
                <div className={`flex h-6 w-6 items-center justify-center rounded-md ${accent.iconWrap}`}>
                  <agent.icon className="h-3.5 w-3.5" />
                </div>
                <div className="flex-1">
                  <p className={`text-[11px] font-bold uppercase tracking-wider ${groupActive ? "text-slate-900" : "text-slate-700"}`}>
                    {agent.name}
                  </p>
                  <p className="text-[10px] text-slate-500">{agent.tagline}</p>
                </div>
                {isOpen ? (
                  <ChevronDown className="h-3.5 w-3.5 text-slate-500" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 text-slate-500" />
                )}
              </button>
              {isOpen && (
                <div id={`${agent.key}-items`} className={`ml-3 space-y-1 border-l ${accent.rail} pl-2`}>
                  {agent.items.map((item) =>
                    "external" in item ? (
                      <ExternalNavLink key={item.href} item={item} />
                    ) : (
                      <InternalNavLink
                        key={item.href}
                        item={item}
                        active={isInternalActive(pathname, item)}
                        activeClass={accent.activeItem}
                      />
                    ),
                  )}
                </div>
              )}
            </section>
          );
        })}

        {/* Footer nav */}
        <div className="space-y-1 border-t border-slate-200 pt-3">
          {footerNav.map((item) => (
            <InternalNavLink
              key={item.href}
              item={item}
              active={isInternalActive(pathname, item)}
              activeClass="bg-primary-50 text-primary-700 border-primary-600"
            />
          ))}
        </div>
      </nav>

      {/* Footer */}
      <div className="border-t border-slate-200 px-4 py-3">
        <div className="flex items-center gap-2 text-xs text-slate-500">
          <div className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
          Agent Server :4100
        </div>
      </div>
    </aside>
  );
}
