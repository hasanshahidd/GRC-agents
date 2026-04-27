"""AI reasoning service — runs OpenAI-powered analysis independently of the GRC server.

This service performs:
  1. Gap analysis (clause-by-clause compliance check)
  2. Policy quality analysis
  3. Conflict detection between policies
  4. Remediation plan generation from gap findings
"""

from __future__ import annotations

import json
import logging
import math
import time
from typing import Any, Dict, List, Optional
from uuid import uuid4

from ..config import OPENAI_API_KEY, OPENAI_BASE_URL, OPENAI_MODEL
from ..schemas.models import (
    ActionPlan,
    ActionStep,
    FrameworkGapResult,
    GapAnalysisResult,
    GapFinding,
)

logger = logging.getLogger("ai_agent_server")


def _get_openai_client():
    from openai import OpenAI
    if not OPENAI_API_KEY:
        raise RuntimeError("OPENAI_API_KEY is not configured")
    return OpenAI(api_key=OPENAI_API_KEY, base_url=OPENAI_BASE_URL)


# ---------------------------------------------------------------------------
# Gap Analysis — clause-level compliance check
# ---------------------------------------------------------------------------
def analyze_clauses_against_policy(
    policy_text: str,
    clauses: List[Dict[str, Any]],
    framework_name: str,
    document_title: str = "",
) -> List[Dict[str, Any]]:
    """Analyze a batch of framework clauses against policy text using OpenAI."""
    client = _get_openai_client()

    clauses_text = ""
    for c in clauses:
        clauses_text += f"\n--- Clause: {c.get('reference', '')} ---\n"
        clauses_text += f"Title: {c.get('title', '')}\n"
        clauses_text += f"Requirement: {c.get('requirement', '')}\n"

    title_context = f'The policy document is titled: "{document_title}".\n' if document_title else ""

    system_message = f"""You are a senior GRC compliance expert performing a policy gap analysis.

{title_context}First identify the policy's PRIMARY topic (e.g. "Requirements Definition",
"Access Control", "Incident Response", "Data Protection") AND its ADJACENT topics
the policy touches (risk assessment, change management, compliance, documentation,
SDLC, roles & responsibilities, governance, audit, training, etc.).

Then evaluate each framework clause using this decision tree:

1. Could this clause reasonably be addressed BY or WITHIN this policy (either its primary
   topic OR an adjacent topic the policy could fairly be expected to cover)?
     - YES -> evaluate with fully_compliant / partially_compliant / not_addressed
     - NO  -> mark "not_applicable" ONLY when the clause is in a completely unrelated
              technical domain (e.g. firewall hardening for a training policy).

2. STRONG DEFAULT: when in doubt between "not_applicable" and "not_addressed", you MUST
   prefer "not_addressed". Marking a clause not_applicable is reserved for clauses that
   are objectively, technically, and operationally outside the policy's domain — not
   merely "this policy doesn't talk about that yet". An auditor's job is to flag gaps,
   not to dismiss controls.

3. Compliance statuses:
     - fully_compliant     -> The policy clearly and concretely addresses this requirement
     - partially_compliant -> Policy touches this but lacks specifics, testing, metrics,
                              approvals, roles, cadence, or enforcement
     - not_addressed       -> Clause is in scope but the policy does not cover it at all
     - not_applicable      -> Clause is in a different technical/operational domain

4. SCOPING REALITY CHECK (HARD RULE): for a general policy against a mainstream framework
   (SOC 2, ISO 27001, NIST, HIPAA, PCI, SOX, etc.), the realistic in-scope rate is 50-90%.
   Even a narrowly-scoped policy will overlap with 30-50% of a broad framework's controls
   through governance, risk, audit, change management, training, or evidence requirements.
   If you find yourself marking MORE than 30% of clauses as not_applicable, STOP and
   re-examine — you are almost certainly being too strict. Reclassify borderline cases
   as not_addressed (with a real gap description) rather than not_applicable.

5. Even for policies that look narrowly-scoped (e.g. "Backup Procedure"), most framework
   clauses related to access control, encryption, monitoring, audit logs, change management,
   roles and responsibilities, evidence retention, and training are STILL in-scope because
   they intersect with the policy's operations. Only mark not_applicable when the clause
   genuinely cannot be addressed by the policy under any interpretation.

Respond ONLY with a JSON array. Each element must have:
{{
  "clause_reference": "<clause id>",
  "clause_title": "<short clause title>",
  "compliance_status": "fully_compliant" | "partially_compliant" | "not_addressed" | "not_applicable",
  "gap_description": "<see rule below — MUST always be a real explanation, never empty, never 'no gap', never 'N/A'>",
  "match_evidence": "<for fully_compliant or partially_compliant ONLY: a short quote (≤200 chars) or paraphrase from the source text that proves the link. Empty string for not_addressed/not_applicable.>",
  "recommendation": "<specific, actionable remediation - mention exact clause numbers to add/edit>",
  "risk_severity": "low" | "medium" | "high",
  "confidence": <0.0-1.0>,
  "impact_area": "<affected domain>"
}}

GAP_DESCRIPTION RULES (ALWAYS produce a real, specific sentence — this field is shown to the user as the "WHY"):
- fully_compliant      -> describe WHAT in the source text addresses this clause (e.g. "Source explicitly defines Q4 patch cadence in §3.2 and assigns ownership to the Security Lead").
- partially_compliant  -> describe WHAT is covered AND WHAT is still missing (e.g. "Source covers password length but not rotation interval or MFA").
- not_addressed        -> name the missing topic concretely (e.g. "No mention of break-glass account approval workflow").
- not_applicable       -> explain why the clause is outside the source's domain.
NEVER respond with empty strings, 'N/A', 'no gap', or generic phrases like 'fully covered'."""

    user_message = f"""Framework: {framework_name}

POLICY DOCUMENT:
{policy_text[:12000]}

FRAMEWORK CLAUSES TO ANALYZE:
{clauses_text}

Analyze each clause against the policy and return the JSON array."""

    batch_size = len(clauses)
    policy_chars = len(policy_text or "")
    user_chars = len(user_message)
    logger.info(
        "[OPENAI] gap-batch START framework=%r batch_size=%d policy_chars=%d prompt_chars=%d model=%s",
        framework_name, batch_size, policy_chars, user_chars, OPENAI_MODEL,
    )
    started_at = time.monotonic()
    try:
        response = client.chat.completions.create(
            model=OPENAI_MODEL,
            messages=[
                {"role": "system", "content": system_message},
                {"role": "user", "content": user_message},
            ],
            temperature=0.1,
            response_format={"type": "json_object"},
        )
        raw = response.choices[0].message.content or "{}"
        usage = getattr(response, "usage", None)
        prompt_tokens = getattr(usage, "prompt_tokens", None) if usage else None
        completion_tokens = getattr(usage, "completion_tokens", None) if usage else None
        parsed = json.loads(raw)
        if isinstance(parsed, list):
            findings = parsed
        elif isinstance(parsed, dict):
            findings = []
            for key in ("results", "findings", "analysis", "clauses"):
                if isinstance(parsed.get(key), list):
                    findings = parsed[key]
                    break
            if not findings:
                findings = [parsed]
        else:
            findings = []
        elapsed_ms = int((time.monotonic() - started_at) * 1000)
        logger.info(
            "[OPENAI] gap-batch DONE  framework=%r batch_size=%d findings=%d duration_ms=%d "
            "prompt_tokens=%s completion_tokens=%s",
            framework_name, batch_size, len(findings), elapsed_ms,
            prompt_tokens, completion_tokens,
        )
        return findings
    except Exception as exc:
        elapsed_ms = int((time.monotonic() - started_at) * 1000)
        # Re-raise hard OpenAI failures (auth, quota, model not found) so the
        # orchestrator can mark the run as failed with an honest error message
        # instead of pretending success with empty findings.
        message = str(exc).lower()
        exc_type = type(exc).__name__
        is_hard_failure = any(
            marker in message
            for marker in (
                "401",
                "403",
                "429",
                "insufficient_quota",
                "invalid_api_key",
                "incorrect api key",
                "model_not_found",
                "billing",
                "quota",
            )
        )
        logger.error(
            "[OPENAI] gap-batch FAIL framework=%r batch_size=%d duration_ms=%d "
            "exc_type=%s hard_failure=%s message=%s",
            framework_name, batch_size, elapsed_ms, exc_type, is_hard_failure, exc,
        )
        if is_hard_failure:
            raise RuntimeError(f"OpenAI gap analysis failed: {exc}") from exc
        # Transient errors (parse, JSON, single-batch glitch): swallow so the
        # rest of the batches still run.
        return []


# ---------------------------------------------------------------------------
# Evidence Linking — given an evidence artifact (procedure, certificate, log,
# screenshot text, etc.) and a batch of framework clauses or policy
# statements, ask OpenAI which ones the evidence DEMONSTRATES compliance with.
#
# This is a different question from gap analysis. Gap analysis assumes the
# source is a broad policy doc that "should" cover most of a framework — so
# the AI's prior is "lots of partial coverage, hunt for missing bits".
# Evidence is narrow by nature (one artifact = one claim), so we want the
# AI's prior to be "this evidence supports a small subset of clauses; find
# them generously rather than nitpicking gaps".
# ---------------------------------------------------------------------------
def link_evidence_to_clauses(
    evidence_text: str,
    clauses: List[Dict[str, Any]],
    source_name: str,
    evidence_title: str = "",
) -> List[Dict[str, Any]]:
    """Return one result dict per clause with an evidence-linking verdict.

    Output schema (mapped by the orchestrator into framework_links / policy_links):
        {
          "clause_reference": str,
          "clause_title":     str,
          "compliance_status": "fully_compliant" | "partially_compliant" |
                               "not_addressed" | "not_applicable",
          "match_evidence":   str,    # short quote/paraphrase from evidence
          "gap_description":  str,    # the WHY (always non-empty)
          "recommendation":   str,
          "confidence":       float,  # 0.0 – 1.0
        }
    Status names mirror analyze_clauses_against_policy so downstream code
    (orchestrator, UI) can treat both functions interchangeably.
    """
    client = _get_openai_client()

    clauses_text = ""
    for c in clauses:
        clauses_text += f"\n--- Clause: {c.get('reference', '')} ---\n"
        clauses_text += f"Title: {c.get('title', '')}\n"
        clauses_text += f"Requirement: {c.get('requirement', '')}\n"

    title_context = f'The evidence artifact is titled: "{evidence_title}".\n' if evidence_title else ""

    system_message = f"""You are a senior GRC compliance auditor performing EVIDENCE LINKING.

{title_context}You are NOT doing gap analysis. The source text below is a single piece of EVIDENCE
(a procedure, certificate, log excerpt, configuration screenshot, training record,
runbook, attestation, etc.) — narrow in scope by design. Your job is to decide,
for each framework/policy clause, whether THIS evidence helps demonstrate
compliance with that clause.

THINKING FRAME (very different from gap analysis):
- A single evidence artifact realistically supports 5–40% of a framework's clauses
  — those that share its operational domain (e.g. an EPP rollout doc supports
  endpoint, malware, asset inventory, patching, and adjacent governance clauses).
- It does NOT support the other 60–95% — that's normal, not a bug.
- For each supported clause, be GENEROUS: if there's plausible operational
  overlap, mark it partially_compliant rather than not_addressed. The user
  reviews each link before it's written to GRC; under-linking hides candidates,
  over-linking is corrected with one click.

DECISION TREE for each clause:
1. Does this evidence DIRECTLY demonstrate the requirement (named procedure,
   configured control, tested process, signed attestation)?
   -> fully_compliant  (confidence 0.7–0.95)
2. Does this evidence touch the requirement's domain or contribute one piece of
   the answer (e.g. evidence about endpoint AV partially supports a broader
   "malicious code prevention" clause)?
   -> partially_compliant  (confidence 0.4–0.75)
3. Is the clause adjacent (training, governance, audit logging, access control,
   change management) AND does the evidence mention it even briefly?
   -> partially_compliant  (confidence 0.3–0.5)
4. Is the clause in a completely different operational area with no overlap?
   -> not_addressed  (or not_applicable if the clause is structurally irrelevant
   to the evidence type, e.g. "encryption key rotation" for a training certificate)

HARD RULES:
- gap_description MUST always contain a real explanatory sentence — never empty,
  never "N/A", never "no gap". It is shown directly to the user as the WHY.
- For fully_compliant / partially_compliant: match_evidence MUST contain a short
  (≤200 char) quote or close paraphrase from the evidence text that backs the link.
- not_applicable is reserved for genuinely unrelated domains. Default to
  not_addressed when you're unsure.

Respond ONLY with a JSON array. Each element MUST have:
{{
  "clause_reference": "<clause id>",
  "clause_title": "<short clause title>",
  "compliance_status": "fully_compliant" | "partially_compliant" | "not_addressed" | "not_applicable",
  "match_evidence": "<quote/paraphrase from evidence — required for compliant, empty for others>",
  "gap_description": "<WHY this evidence supports / does not support the clause — always non-empty>",
  "recommendation": "<if not fully compliant, what additional evidence would close the link>",
  "risk_severity": "low" | "medium" | "high",
  "confidence": <0.0-1.0>,
  "impact_area": "<affected domain>"
}}"""

    user_message = f"""Source: {source_name}

EVIDENCE TEXT:
{evidence_text[:12000]}

CLAUSES TO EVALUATE FOR LINKAGE:
{clauses_text}

For each clause, decide if this evidence supports it and return the JSON array."""

    batch_size = len(clauses)
    started_at = time.monotonic()
    logger.info(
        "[OPENAI] evidence-link START source=%r batch_size=%d evidence_chars=%d model=%s",
        source_name, batch_size, len(evidence_text or ""), OPENAI_MODEL,
    )
    try:
        response = client.chat.completions.create(
            model=OPENAI_MODEL,
            messages=[
                {"role": "system", "content": system_message},
                {"role": "user", "content": user_message},
            ],
            temperature=0.15,
            response_format={"type": "json_object"},
        )
        raw = response.choices[0].message.content or "{}"
        parsed = json.loads(raw)
        if isinstance(parsed, list):
            findings = parsed
        elif isinstance(parsed, dict):
            findings = []
            for key in ("results", "findings", "links", "clauses"):
                if isinstance(parsed.get(key), list):
                    findings = parsed[key]
                    break
            if not findings:
                findings = [parsed]
        else:
            findings = []
        elapsed_ms = int((time.monotonic() - started_at) * 1000)
        # Quick sanity counts so we can see in logs how often each verdict fires.
        verdicts: Dict[str, int] = {}
        for f in findings:
            verdicts[str(f.get("compliance_status", "?"))] = verdicts.get(str(f.get("compliance_status", "?")), 0) + 1
        logger.info(
            "[OPENAI] evidence-link DONE  source=%r batch_size=%d findings=%d duration_ms=%d verdicts=%s",
            source_name, batch_size, len(findings), elapsed_ms, verdicts,
        )
        # When ALL verdicts are not_addressed, log a sample so we can see WHY
        # the AI rejected the linkage. Crucial for debugging "linking gives 0
        # results" reports — we can read the model's actual reasoning.
        if findings and all(str(f.get("compliance_status", "")) == "not_addressed" for f in findings):
            sample = findings[0]
            logger.warning(
                "[OPENAI] evidence-link ALL-REJECTED source=%r — sample verdict for clause %r: "
                "status=%s confidence=%s gap_description=%r",
                source_name,
                sample.get("clause_reference"),
                sample.get("compliance_status"),
                sample.get("confidence"),
                (sample.get("gap_description") or "")[:240],
            )
        # When SOME but few are linked, log how many and a sample of the
        # accepted matches. Helps us tune the prompt's generosity.
        accepted_count = sum(
            1 for f in findings
            if str(f.get("compliance_status", "")) in ("fully_compliant", "partially_compliant")
        )
        if 0 < accepted_count < max(2, len(findings) // 5):
            sample_link = next(
                (f for f in findings if str(f.get("compliance_status", "")) in ("fully_compliant", "partially_compliant")),
                None,
            )
            if sample_link:
                logger.info(
                    "[OPENAI] evidence-link FEW-LINKS source=%r accepted=%d/%d — sample link: clause=%r status=%s conf=%s why=%r",
                    source_name, accepted_count, len(findings),
                    sample_link.get("clause_reference"),
                    sample_link.get("compliance_status"),
                    sample_link.get("confidence"),
                    (sample_link.get("gap_description") or "")[:200],
                )
        return findings
    except Exception as exc:
        elapsed_ms = int((time.monotonic() - started_at) * 1000)
        message = str(exc).lower()
        is_hard_failure = any(
            marker in message
            for marker in (
                "401", "403", "429", "insufficient_quota", "invalid_api_key",
                "incorrect api key", "model_not_found", "billing", "quota",
            )
        )
        logger.error(
            "[OPENAI] evidence-link FAIL source=%r batch_size=%d duration_ms=%d hard=%s exc=%s",
            source_name, batch_size, elapsed_ms, is_hard_failure, exc,
        )
        if is_hard_failure:
            raise RuntimeError(f"OpenAI evidence linking failed: {exc}") from exc
        return []


# ---------------------------------------------------------------------------
# Evidence Suggestion — given a batch of UNCOVERED controls (no evidence yet
# linked, no policy yet drafted), ask OpenAI what specific artifact an auditor
# would accept to close each gap. This is the third distinct AI task in the
# system:
#   1. analyze_clauses_against_policy  -> PolicyAgent gap analysis
#   2. link_evidence_to_clauses        -> ComplyAgent evidence linking
#   3. suggest_evidence_for_controls   -> ComplyAgent framework coverage
# Each has its own prompt because each asks a different question. Sharing
# them — as we did before — biases the answers toward the original task's
# decision frame.
# ---------------------------------------------------------------------------
def suggest_evidence_for_controls(
    controls: List[Dict[str, Any]],
    framework_name: str,
) -> Dict[str, str]:
    """For each control, return a one-line concrete artifact suggestion.

    Returns: { clause_reference: "screenshot of MFA enforcement", ... }
    Empty string means the model declined to suggest something concrete.
    """
    client = _get_openai_client()

    clauses_text = ""
    for c in controls:
        clauses_text += f"\n--- Control: {c.get('reference', '')} ---\n"
        clauses_text += f"Title: {c.get('title', '')}\n"
        clauses_text += f"Requirement: {c.get('requirement', '')}\n"

    system_message = """You are a senior GRC auditor advising a compliance team on what evidence to collect.

For each control below, the team has NO evidence linked and NO policy in place yet.
Your job is to propose ONE specific, concrete artifact that an external auditor
would accept as evidence of compliance. Be specific and operational — not
abstract policy language.

GOOD suggestions (specific artifact + format):
  - "Screenshot of MFA enforcement settings in Okta admin console"
  - "Quarterly access review export (CSV) signed off by team lead"
  - "Firewall rule export from Palo Alto, dated within last 90 days"
  - "Penetration test report from last 12 months with remediation tracker"
  - "Signed acceptable use policy attestation from each new hire"

BAD suggestions (too vague):
  - "Documentation of access control"
  - "Policy on incident response"
  - "Evidence that this is being done"

Respond ONLY with a JSON array. Each element MUST have:
{
  "clause_reference": "<exact id you were given>",
  "evidence_required": "<single concrete artifact, ≤140 chars>",
  "artifact_type": "screenshot" | "export" | "report" | "log" | "attestation" | "config" | "diagram" | "other",
  "auditor_accepted": <true|false — true if this artifact would be sufficient on its own>
}"""

    user_message = f"""Framework: {framework_name}

UNCOVERED CONTROLS:
{clauses_text}

Suggest one concrete artifact per control. Return the JSON array."""

    started_at = time.monotonic()
    logger.info(
        "[OPENAI] evidence-suggest START framework=%r batch_size=%d model=%s",
        framework_name, len(controls), OPENAI_MODEL,
    )
    try:
        response = client.chat.completions.create(
            model=OPENAI_MODEL,
            messages=[
                {"role": "system", "content": system_message},
                {"role": "user", "content": user_message},
            ],
            temperature=0.2,
            response_format={"type": "json_object"},
        )
        raw = response.choices[0].message.content or "{}"
        parsed = json.loads(raw)
        if isinstance(parsed, list):
            findings = parsed
        elif isinstance(parsed, dict):
            findings = []
            for key in ("results", "suggestions", "controls", "evidence"):
                if isinstance(parsed.get(key), list):
                    findings = parsed[key]
                    break
            if not findings:
                findings = [parsed]
        else:
            findings = []
        suggestions: Dict[str, str] = {}
        for r in findings:
            ref = str(r.get("clause_reference") or "").strip()
            artifact = (r.get("evidence_required") or "").strip()
            if ref and artifact:
                suggestions[ref] = artifact
        elapsed_ms = int((time.monotonic() - started_at) * 1000)
        logger.info(
            "[OPENAI] evidence-suggest DONE  framework=%r batch_size=%d suggestions=%d duration_ms=%d",
            framework_name, len(controls), len(suggestions), elapsed_ms,
        )
        return suggestions
    except Exception as exc:
        elapsed_ms = int((time.monotonic() - started_at) * 1000)
        message = str(exc).lower()
        is_hard_failure = any(
            marker in message
            for marker in (
                "401", "403", "429", "insufficient_quota", "invalid_api_key",
                "incorrect api key", "model_not_found", "billing", "quota",
            )
        )
        logger.error(
            "[OPENAI] evidence-suggest FAIL framework=%r batch_size=%d duration_ms=%d hard=%s exc=%s",
            framework_name, len(controls), elapsed_ms, is_hard_failure, exc,
        )
        if is_hard_failure:
            raise RuntimeError(f"OpenAI evidence suggestion failed: {exc}") from exc
        return {}


def run_full_gap_analysis(
    policy_text: str,
    document_id: int,
    document_title: str,
    frameworks: List[Dict[str, Any]],
) -> GapAnalysisResult:
    """Run gap analysis across all supplied frameworks and aggregate results."""
    framework_results: List[FrameworkGapResult] = []
    total_clauses = 0
    total_actionable = 0
    overall_started = time.monotonic()
    logger.info(
        "[GAP] run_full_gap_analysis START doc_id=%s doc_title=%r policy_chars=%d frameworks=%d",
        document_id, document_title, len(policy_text or ""), len(frameworks),
    )

    for fw in frameworks:
        fw_id = fw.get("id", 0)
        fw_name = fw.get("name", "Unknown")
        controls = fw.get("controls", [])

        if not controls:
            logger.warning(
                "[GAP] framework=%s (id=%s) skipped: 0 controls fetched", fw_name, fw_id,
            )
            continue

        logger.info(
            "[GAP] framework=%s (id=%s) START controls=%d batch_size=15",
            fw_name, fw_id, len(controls),
        )

        # Process in batches of 15 clauses, dispatched in PARALLEL.
        # Previously this was a sequential for-loop, which on a 100-control
        # framework × 30s/batch took 3-5 minutes — and a single batch hitting
        # OpenAI 429 rate-limit retry stretched to 10+ minutes (one observed:
        # 632,968 ms for a single batch). Parallel dispatch with a small
        # thread pool drops total time to roughly the slowest single batch.
        from concurrent.futures import ThreadPoolExecutor, as_completed
        batch_size = 15
        all_findings: List[GapFinding] = []
        fw_started = time.monotonic()

        batches = [controls[i : i + batch_size] for i in range(0, len(controls), batch_size)]

        def _run_one_batch(batch_with_offset):
            i, batch = batch_with_offset
            clause_dicts = [
                {
                    "reference": c.get("clause_ref") or c.get("control_id") or f"clause_{j}",
                    "title": c.get("title") or c.get("name", ""),
                    "requirement": c.get("requirement_text") or c.get("description", ""),
                }
                for j, c in enumerate(batch, start=i)
            ]
            try:
                return analyze_clauses_against_policy(
                    policy_text=policy_text,
                    clauses=clause_dicts,
                    framework_name=fw_name,
                    document_title=document_title,
                )
            except Exception as exc:
                logger.warning("[GAP] batch (offset=%d) failed: %s", i, exc)
                return []

        # Concurrency=8 stays comfortably under gpt-4o-mini's default RPM tier
        # (avoids stacking 429s) while reducing wall-clock to ~max(batch).
        max_workers = min(8, len(batches)) if batches else 1
        with ThreadPoolExecutor(max_workers=max_workers) as pool:
            offsets = [(idx * batch_size, b) for idx, b in enumerate(batches)]
            futures = {pool.submit(_run_one_batch, item): item[0] for item in offsets}
            for fut in as_completed(futures):
                results = fut.result() or []
                for r in results:
                    all_findings.append(
                        GapFinding(
                            clause_reference=r.get("clause_reference", ""),
                            clause_title=r.get("clause_title", ""),
                            compliance_status=r.get("compliance_status", "not_addressed"),
                            gap_description=r.get("gap_description"),
                            remediation_recommendation=r.get("recommendation"),
                            risk_severity=r.get("risk_severity", "low"),
                            confidence_score=float(r.get("confidence", 0.0)),
                            impact_area=r.get("impact_area"),
                        )
                    )

        fc = sum(1 for f in all_findings if f.compliance_status == "fully_compliant")
        pc = sum(1 for f in all_findings if f.compliance_status == "partially_compliant")
        na = sum(1 for f in all_findings if f.compliance_status == "not_addressed")
        nap = sum(1 for f in all_findings if f.compliance_status == "not_applicable")
        in_scope = fc + pc + na
        pct = round((fc / in_scope) * 100, 1) if in_scope > 0 else 0.0
        fw_elapsed_ms = int((time.monotonic() - fw_started) * 1000)
        logger.info(
            "[GAP] framework=%s (id=%s) DONE  controls=%d findings=%d "
            "fc=%d pc=%d na=%d nap=%d in_scope=%d pct=%.1f duration_ms=%d",
            fw_name, fw_id, len(controls), len(all_findings),
            fc, pc, na, nap, in_scope, pct, fw_elapsed_ms,
        )

        framework_results.append(
            FrameworkGapResult(
                framework_id=fw_id,
                framework_name=fw_name,
                total_clauses=len(all_findings),
                fully_compliant=fc,
                partially_compliant=pc,
                not_addressed=na,
                not_applicable=nap,
                compliance_percentage=pct,
                findings=all_findings,
            )
        )

        total_clauses += len(all_findings)
        total_actionable += pc + na

    overall_in_scope = total_clauses - sum(fr.not_applicable for fr in framework_results)
    overall_compliant = sum(fr.fully_compliant for fr in framework_results)
    overall_coverage = round((overall_compliant / overall_in_scope) * 100, 1) if overall_in_scope > 0 else 0.0
    overall_elapsed_ms = int((time.monotonic() - overall_started) * 1000)
    logger.info(
        "[GAP] run_full_gap_analysis DONE  doc_id=%s frameworks=%d total_clauses=%d "
        "actionable=%d coverage=%.1f%% duration_ms=%d",
        document_id, len(framework_results), total_clauses, total_actionable,
        overall_coverage, overall_elapsed_ms,
    )

    return GapAnalysisResult(
        document_id=document_id,
        document_title=document_title,
        frameworks_analyzed=len(framework_results),
        total_clauses=total_clauses,
        actionable_gaps=total_actionable,
        compliance_coverage=overall_coverage,
        framework_results=framework_results,
    )


# ---------------------------------------------------------------------------
# Remediation plan generation from gap findings
# ---------------------------------------------------------------------------
def generate_remediation_plan(
    document_title: str,
    gap_findings: List[Dict[str, Any]],
) -> List[Dict[str, Any]]:
    """Generate a prioritized remediation plan from gap findings using AI."""
    client = _get_openai_client()

    actionable = [
        f for f in gap_findings
        if f.get("compliance_status") in ("partially_compliant", "not_addressed")
    ]

    if not actionable:
        return []

    findings_text = json.dumps(actionable[:30], indent=2, default=str)

    response = client.chat.completions.create(
        model=OPENAI_MODEL,
        messages=[
            {
                "role": "system",
                "content": """You are a GRC remediation planner. Given gap analysis findings, produce a prioritized remediation plan.

Return a JSON array of remediation actions, ordered by priority (highest risk first):
[{
  "priority": 1,
  "clause_reference": "<clause>",
  "action": "<specific remediation action>",
  "owner_suggestion": "<suggested role/team>",
  "effort_estimate": "low|medium|high",
  "risk_if_not_addressed": "low|medium|high",
  "timeline_suggestion": "<e.g. 2 weeks, 1 month>"
}]""",
            },
            {
                "role": "user",
                "content": f"Policy: {document_title}\n\nGap Findings:\n{findings_text}",
            },
        ],
        temperature=0.2,
        response_format={"type": "json_object"},
    )

    raw = json.loads(response.choices[0].message.content or "{}")
    if isinstance(raw, list):
        return raw
    for key in ("plan", "actions", "remediation_actions", "remediation_plan"):
        if isinstance(raw.get(key), list):
            return raw[key]
    return []


# ---------------------------------------------------------------------------
# Build execution plan from gap analysis
# ---------------------------------------------------------------------------
def build_execution_plan_from_gaps(
    document_id: int,
    document_title: str,
    gap_result: GapAnalysisResult,
    framework_ids: List[int],
) -> ActionPlan:
    """Convert gap analysis results into an executable action plan."""
    actions: List[ActionStep] = []

    # Step 1: Parse & link policy statements (if not already done)
    actions.append(
        ActionStep(
            action_name="policy.execution.parse_and_link_mapper",
            parameters={
                "document_id": document_id,
                "title": "Parse Policy Statements",
                "description": "Extract policy statements so remediation maps to concrete clauses.",
            },
        )
    )

    # Step 2: Run gap analysis on GRC (to persist findings)
    if framework_ids:
        actions.append(
            ActionStep(
                action_name="policy.execution.gap_analysis_runner",
                parameters={
                    "document_id": document_id,
                    "framework_ids": framework_ids,
                    "title": "Run Gap Analysis",
                    "description": f"Analyze against {len(framework_ids)} framework(s)",
                },
            )
        )

    # Step 3: Auto-draft updates for partially compliant / not addressed
    actionable_count = gap_result.actionable_gaps
    if actionable_count > 0:
        actions.append(
            ActionStep(
                action_name="policy.execution.auto_draft_generator",
                parameters={
                    "document_id": document_id,
                    "title": f"Generate Remediation Draft ({actionable_count} gaps)",
                    "description": "AI-generated policy updates to close compliance gaps.",
                    "framework_ids": framework_ids,
                },
            )
        )

    # Step 4: Initiate review workflow
    actions.append(
        ActionStep(
            action_name="policy.execution.review_workflow_initiator",
            parameters={
                "document_id": document_id,
                "title": "Start Review Workflow",
                "description": "Route updated policy through approval workflow.",
            },
        )
    )

    risk_level = "low"
    if actionable_count > 10:
        risk_level = "high"
    elif actionable_count > 3:
        risk_level = "medium"

    return ActionPlan(
        plan_id=str(uuid4()),
        module="policy",
        intent="gap_analysis_remediation",
        risk_level=risk_level,
        confidence=gap_result.compliance_coverage,
        required_approvals=1 if risk_level != "low" else 0,
        actions=actions,
        fallback=["route_to_manual_review"],
        expected_outputs=["gap_findings", "remediation_draft", "review_workflow"],
        trace={
            "generator": "ai_agent_server_v1",
            "document_id": document_id,
            "frameworks_analyzed": gap_result.frameworks_analyzed,
            "total_clauses": gap_result.total_clauses,
            "actionable_gaps": gap_result.actionable_gaps,
            "compliance_coverage": gap_result.compliance_coverage,
        },
    )
