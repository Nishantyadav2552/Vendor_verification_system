from typing import Any, Literal, Optional
from pydantic import BaseModel, Field


class VendorSessionRequest(BaseModel):
    vendor_id: str = Field(..., min_length=2, max_length=64)


class OverrideRequest(BaseModel):
    new_status: Literal["APPROVED", "REJECTED"]
    override_reason: str = Field(..., min_length=3, max_length=2000)


class ResendEmailRequest(BaseModel):
    recipient_email: Optional[str] = None
    subject: Optional[str] = None
    body: Optional[str] = None
    email_type: Optional[Literal["ACTION_REQUIRED", "REJECTION_NOTICE", "APPROVAL_CONFIRMATION"]] = None


class AskTicketRequest(BaseModel):
    question: str = Field(..., min_length=1, max_length=2000)


class VisualAuthenticityResult(BaseModel):
    has_signature: bool = False
    has_stamp_or_seal: bool = False
    stamp_text: Optional[str] = None
    signatory_name: Optional[str] = None
    authenticity_notes: str = ""


class DocExtractionResult(BaseModel):
    classified_type: Literal["tax_cert", "bank_proof", "compliance_doc", "unrelated"]
    expected_type: str
    matches_expected_type: bool
    entity_name: Optional[str] = None
    trade_name: Optional[str] = None
    tax_id: Optional[str] = None
    account_holder_name: Optional[str] = None
    account_number: Optional[str] = None
    bank_code: Optional[str] = None
    expiry_date: Optional[str] = None
    visual_authenticity: Optional[VisualAuthenticityResult] = None
    confidence: float = Field(..., ge=0.0, le=1.0)
    notes: str = ""


class BatchDocExtractionResult(BaseModel):
    tax_cert: Optional[DocExtractionResult] = None
    bank_proof: Optional[DocExtractionResult] = None
    compliance_doc: Optional[DocExtractionResult] = None


class FieldComparisonItem(BaseModel):
    field: str
    submitted_value: Optional[str] = None
    extracted_value: Optional[str] = None
    classification: Literal["EXACT_MATCH", "SOFT_VARIATION", "HARD_CONFLICT"]
    reason: str


class CrossVerifyResult(BaseModel):
    overall_classification: Literal["EXACT_MATCH", "SOFT_VARIATION", "HARD_CONFLICT"]
    comparisons: list[FieldComparisonItem]
    summary: str


class VendorEmailDraftResult(BaseModel):
    subject: str
    body: str


class TicketSummary(BaseModel):
    id: str
    ticket_code: str
    vendor_id: str
    status: Literal["IN_PROGRESS", "APPROVED", "PENDING", "REJECTED"]
    risk_level: Literal["LOW", "MEDIUM", "HIGH"]
    submitted_data: dict[str, Any]
    extracted_data: dict[str, Any]
    agent_reasoning: Optional[str] = ""
    vendor_email_draft: Optional[str] = ""
    clarification_round: int = 0
    created_at: Optional[str] = None
    updated_at: Optional[str] = None
