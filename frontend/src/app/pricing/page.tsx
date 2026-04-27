'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Check, Sparkles, Bot, ShieldCheck, Rocket } from 'lucide-react';
import { entitlementApi } from '@/lib/api';

interface Plan {
  key: string;
  name: string;
  price: string;
  cadence: string;
  tagline: string;
  features: string[];
  highlight?: boolean;
}

const PLANS: Plan[] = [
  {
    key: 'starter',
    name: 'Starter',
    price: 'Free',
    cadence: 'Reasoning only',
    tagline: 'Run AI gap analysis, policy quality checks, and remediation ideas on your website visits.',
    features: [
      'Unlimited AI reasoning runs',
      'Policy Agent + ComplyAgent (read-only)',
      'Downloadable reasoning bundles',
      'No execution on Main GRC',
    ],
  },
  {
    key: 'pro',
    name: 'Pro',
    price: '$499',
    cadence: '/ month',
    tagline: 'Unlock Main GRC execution so the agent can act on its reasoning.',
    highlight: true,
    features: [
      'Everything in Starter',
      'Execute gap analysis in Main GRC',
      'Auto-draft policy updates',
      'Initiate review workflows',
      'Push findings into risk register',
      'Evidence mapping execution',
    ],
  },
  {
    key: 'enterprise',
    name: 'Enterprise',
    price: 'Contact us',
    cadence: 'custom',
    tagline: 'Dedicated tenant, SSO, custom approval chains, SOC 2 evidence support.',
    features: [
      'Everything in Pro',
      'Dedicated Main GRC tenant',
      'SSO + SCIM',
      'Custom approval workflows',
      'Priority AI model routing',
      'Dedicated success engineer',
    ],
  },
];

export default function PricingPage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const redirect = searchParams.get('redirect') || '/';
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const handleBuy = (plan: Plan) => {
    if (plan.key === 'enterprise') {
      window.alert('Thanks for your interest — a sales engineer will follow up.');
      return;
    }
    setBusyKey(plan.key);
    // UI-only paywall: no real payment. Just flip the entitlement flag.
    // Starter activates the SYSTEM tier only (read-only access). Pro/Enterprise
    // also activate the GRC tier required for approve/execute actions.
    setTimeout(() => {
      entitlementApi.activate(plan.key);
      setBusyKey(null);
      router.push(redirect);
    }, 600);
  };

  return (
    <div className="mx-auto max-w-6xl px-6 py-10">
      <div className="mb-10 text-center">
        <div className="mb-3 inline-flex items-center gap-2 rounded-full bg-indigo-50 px-3 py-1 text-xs font-semibold text-indigo-700">
          <Sparkles className="h-3.5 w-3.5" />
          Execution requires an active plan
        </div>
        <h1 className="text-3xl font-bold tracking-tight text-slate-900">Pick a plan to unlock execution</h1>
        <p className="mt-2 text-slate-600">
          Reasoning is free. When you are ready to act on findings in Main GRC, activate a plan.
        </p>
      </div>

      <div className="grid gap-6 md:grid-cols-3">
        {PLANS.map((plan) => (
          <div
            key={plan.key}
            className={`relative flex flex-col rounded-2xl border bg-white p-6 shadow-sm transition-all ${
              plan.highlight ? 'border-indigo-500 ring-2 ring-indigo-200' : 'border-slate-200'
            }`}
          >
            {plan.highlight && (
              <span className="absolute -top-3 left-6 inline-flex items-center gap-1 rounded-full bg-indigo-600 px-3 py-1 text-xs font-semibold text-white shadow">
                <Rocket className="h-3.5 w-3.5" /> Recommended
              </span>
            )}
            <div className="mb-3 flex items-center gap-2">
              {plan.key === 'starter' && <Bot className="h-5 w-5 text-slate-500" />}
              {plan.key === 'pro' && <Sparkles className="h-5 w-5 text-indigo-600" />}
              {plan.key === 'enterprise' && <ShieldCheck className="h-5 w-5 text-emerald-600" />}
              <h2 className="text-lg font-semibold text-slate-900">{plan.name}</h2>
            </div>
            <div className="mb-1 flex items-baseline gap-1">
              <span className="text-3xl font-bold text-slate-900">{plan.price}</span>
              <span className="text-sm text-slate-500">{plan.cadence}</span>
            </div>
            <p className="mb-5 text-sm text-slate-600">{plan.tagline}</p>
            <ul className="mb-6 space-y-2">
              {plan.features.map((f) => (
                <li key={f} className="flex items-start gap-2 text-sm text-slate-700">
                  <Check className="mt-0.5 h-4 w-4 flex-shrink-0 text-emerald-500" />
                  <span>{f}</span>
                </li>
              ))}
            </ul>
            <button
              onClick={() => handleBuy(plan)}
              disabled={busyKey === plan.key}
              className={`mt-auto w-full rounded-lg px-4 py-2.5 text-sm font-semibold transition-all ${
                plan.highlight
                  ? 'bg-indigo-600 text-white hover:bg-indigo-700 disabled:bg-indigo-400'
                  : 'border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 disabled:bg-slate-100'
              }`}
            >
              {busyKey === plan.key
                ? 'Activating...'
                : plan.key === 'enterprise'
                ? 'Talk to sales'
                : plan.key === 'starter'
                ? 'Included by default'
                : 'Buy plan'}
            </button>
          </div>
        ))}
      </div>

      <div className="mt-8 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
        <p className="font-semibold">Demo note</p>
        <p>
          This pricing page is UI-only — no payment backend is wired up yet. Clicking <em>Buy plan</em> simply enables
          the execution entitlement in your browser so you can try the execution flow end-to-end.
        </p>
      </div>

      <div className="mt-6 flex items-center justify-center gap-3 text-sm">
        <Link href={redirect} className="text-slate-600 hover:text-slate-900">
          ← Back to the workspace
        </Link>
        <span className="text-slate-300">·</span>
        <button
          onClick={() => {
            entitlementApi.clear();
            window.alert('Entitlements cleared. Both paywalls (system access + GRC plan) will fire on the next page load.');
            // Hard reload so the landing page paywall fires fresh.
            window.location.href = '/';
          }}
          className="text-amber-700 hover:text-amber-900"
          title="Clear all paywall flags from localStorage and reload — useful for testing the gate flow"
        >
          Reset entitlement (test only)
        </button>
      </div>
    </div>
  );
}
