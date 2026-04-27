from __future__ import annotations

from datetime import datetime
from typing import Any, Dict, List, Literal, Optional

from pydantic import BaseModel, Field


# ---------------------------------------------------------------------------
# Enums / type aliases
# ---------------------------------------------------------------------------
RiskLevel = Literal["low", "medium", "high"]
ComplianceStatus = Literal[
    "fully_compliant", "partially_compliant", "not_addressed", "not_applicable"
]
RemediationStatus = Literal["open", "in_progress", "closed", "accepted_risk"]
ExecutionStatus = Literal["pending", "running", "completed", "failed"]


# ---------------------------------------------------------------------------
# Action plan models (mirrors main GRC schemas)
# ---------------------------------------------------------------------------
class ActionStep(BaseModel):
    action_name: str = Field(min_length=1)
    parameters: Dict[str, Any] = Field(default_factory=dict)
    requires_approval: bool = False


class ActionPlan(BaseModel):
    plan_id: str
    module: str
    intent: str
    risk_level: RiskLevel = "low"
    confidence: float = Field(ge=0, le=100)
    required_approvals: int = 0
    actions: List[ActionStep] = Field(default_factory=list)
    fallback: List[str] = Field(default_factory=list)
    expected_outputs: List[str] = Field(default_factory=list)
    trace: Dict[str, Any] = Field(default_factory=dict)


# ---------------------------------------------------------------------------
# Gap analysis models
# ---------------------------------------------------------------------------
class GapFinding(BaseModel):
    clause_reference: str
    clause_title: str = ""
    compliance_status: ComplianceStatus
    gap_description: Optional[str] = None
    remediation_recommendation: Optional[str] = None
    risk_severity: RiskLevel = "low"
    confidence_score: float = 0.0
    impact_area: Optional[str] = None


class FrameworkGapResult(BaseModel):
    framework_id: int
    framework_name: str
    total_clauses: int = 0
    fully_compliant: int = 0
    partially_compliant: int = 0
    not_addressed: int = 0
    not_applicable: int = 0
    compliance_percentage: float = 0.0
    findings: List[GapFinding] = Field(default_factory=list)


class GapAnalysisResult(BaseModel):
    document_id: int
    document_title: str = ""
    frameworks_analyzed: int = 0
    total_clauses: int = 0
    actionable_gaps: int = 0
    compliance_coverage: float = 0.0
    framework_results: List[FrameworkGapResult] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# Request / response models
# ---------------------------------------------------------------------------
class RunGapAnalysisRequest(BaseModel):
    document_id: int
    framework_ids: Optional[List[int]] = None
    run_all: bool = False


class ExecutePolicyActionRequest(BaseModel):
    action_name: str
    document_id: Optional[int] = None
    parameters: Dict[str, Any] = Field(default_factory=dict)


class GeneratePlanRequest(BaseModel):
    document_id: int
    framework_ids: Optional[List[int]] = None
    intent: str = "document_full_analysis"
    auto_execute: bool = False


class PlanResponse(BaseModel):
    run_id: str
    status: ExecutionStatus
    plan: ActionPlan
    gap_analysis: Optional[GapAnalysisResult] = None


class ExecutionStepResult(BaseModel):
    action_name: str
    status: str
    message: Optional[str] = None
    output: Dict[str, Any] = Field(default_factory=dict)


class ExecutePlanRequest(BaseModel):
    run_id: str
    steps: Optional[List[str]] = None  # execute specific steps only; None = all


class ExecutePlanResponse(BaseModel):
    run_id: str
    status: ExecutionStatus
    results: List[ExecutionStepResult] = Field(default_factory=list)


class AgentRunSummary(BaseModel):
    run_id: str
    document_id: Optional[int] = None
    intent: str
    status: ExecutionStatus
    risk_level: RiskLevel = "low"
    confidence: float = 0.0
    created_at: str
    gap_summary: Optional[Dict[str, Any]] = None


class HealthResponse(BaseModel):
    status: str
    grc_connection: str
    openai_configured: bool
    version: str


# ---------------------------------------------------------------------------
# Agentic orchestrator models (local, not proxied to Main GRC)
# ---------------------------------------------------------------------------
AgentModule = Literal["policy", "evidence", "framework"]
ApprovalStatus = Literal["pending", "approved", "rejected", "not_required"]


class AgenticPlanRequest(BaseModel):
    module: AgentModule = "policy"
    intent: str
    trigger_type: Optional[str] = "manual"
    trigger_source: Optional[str] = None
    context: Dict[str, Any] = Field(default_factory=dict)


class AgenticApprovalRequest(BaseModel):
    approved: bool
    comments: Optional[str] = None


class AgenticExecuteRequest(BaseModel):
    comments: Optional[str] = None


class AgenticTriggerReasoningRequest(BaseModel):
    module: AgentModule = "policy"
    task_key: str
    payload: Dict[str, Any] = Field(default_factory=dict)


class AgenticTriggerExecutionRequest(BaseModel):
    run_id: int


class AgenticRunSummary(BaseModel):
    id: int
    session_number: int
    run_id: str
    module: AgentModule
    intent: str
    risk_level: RiskLevel = "low"
    confidence: float = 0.0
    status: ExecutionStatus = "pending"
    approval_status: ApprovalStatus = "pending"
    document_id: Optional[int] = None
    requested_by: Optional[str] = None
    requested_by_id: Optional[str] = None
    created_at: str


class AgenticApprovalChain(BaseModel):
    chain_key: str
    label: str
    pending_count: int = 0


class AgenticApprovalChainsResponse(BaseModel):
    chains: List[AgenticApprovalChain] = Field(default_factory=list)


class AgenticPendingCountResponse(BaseModel):
    count: int = 0
