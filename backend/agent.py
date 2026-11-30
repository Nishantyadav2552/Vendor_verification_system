import asyncio
import inspect
import json
from typing import Any, Awaitable, Callable, Optional, TypedDict
from uuid import uuid4

from langgraph.graph import END, START, StateGraph

from db import (
    DatabaseClient,
    db_client,
    delete_onboarding_session,
    get_onboarding_session,
    save_onboarding_session,
)
from tools import (
    check_document_expiry,
    check_duplicates_watchlist,
    cross_verify_fields,
    draft_vendor_email,
    parse_and_classify_batch_docs,
    parse_and_classify_doc,
    send_dummy_email,
    split_email_subject_body,
    validate_jurisdiction_format,
    verify_bank_registry,
    verify_gst_registry,
    verify_stamp_signature,
)

EventSink = Callable[[str, dict[str, Any]], Awaitable[None]]

TOOL_LABELS = {
    "parse_tax_cert": "Parse & Classify Tax Certificate",
    "parse_bank_proof": "Parse & Classify Bank Proof",
    "parse_compliance_doc": "Parse & Classify Compliance Document",
    "validate_jurisdiction_format": "Jurisdiction Format Validation",
    "check_document_expiry": "Compliance Expiry Check",
    "verify_stamp_signature": "Stamp & Signature Authenticity",
    "verify_gst_registry": "GST Registry Lookup",
    "verify_bank_registry": "Bank / IFSC Registry Lookup",
    "check_duplicates_watchlist": "Sanctions Watchlist & Duplicate Check",
    "cross_verify_fields": "AI Cross-Document Verification",
}


class OnboardingState(TypedDict, total=False):
    mode: str  # "submit" | "clarify"
    session_id: str
    ticket_id: Optional[str]
    ticket_code: Optional[str]
    vendor_id: str
    submitted_data: dict[str, Any]
    files: dict[str, dict[str, Any]]
    extracted_data: dict[str, Any]
    tool_results: dict[str, Any]
    clarification_round: int
    clarification_payload: Optional[dict[str, Any]]
    affected_tools: list[str]
    skip_requested: bool
    buffered_messages: list[dict[str, Any]]
    buffered_logs: list[dict[str, Any]]
    routing_outcome: str  # "APPROVED" | "REJECTED" | "CLARIFY" | "PENDING"
    risk_level: str  # "LOW" | "MEDIUM" | "HIGH"
    fix_widget: Optional[dict[str, Any]]
    failed_checks: list[dict[str, Any]]
    agent_reasoning: str
    vendor_email_draft: str


def _is_format_only_conflict(tr: dict[str, Any]) -> bool:
    """Return True if cross_verify_fields HARD_CONFLICT only reflects fields that failed jurisdiction format."""
    jur = tr.get("validate_jurisdiction_format") or {}
    if jur.get("passed", True):
        return False
    invalid_fields = set(jur.get("invalid_fields") or [])
    if not invalid_fields:
        return False
    cv = tr.get("cross_verify_fields") or {}
    conflicts = [
        c for c in (cv.get("comparisons") or [])
        if c.get("classification") == "HARD_CONFLICT"
    ]
    return bool(conflicts) and all(c.get("field") in invalid_fields for c in conflicts)


def _collect_failed_checks(state: OnboardingState) -> list[dict[str, Any]]:
    """Aggregate all failed deterministic, registry, authenticity, and AI cross-check items from tool_results."""
    tr = state.get("tool_results") or {}
    failed: list[dict[str, Any]] = []

    for slot, tool_key, label in [
        ("tax_cert", "parse_tax_cert", "Tax Certificate"),
        ("bank_proof", "parse_bank_proof", "Bank Proof"),
        ("compliance_doc", "parse_compliance_doc", "Compliance Document"),
    ]:
        res = tr.get(tool_key)
        if res and not res.get("matches_expected_type", True):
            failed.append(
                {
                    "check": tool_key,
                    "title": f"Wrong / Unrelated {label}",
                    "severity": "fixable",
                    "detail": (
                        f"Uploaded file in '{slot}' slot was classified as "
                        f"'{res.get('classified_type')}' instead of '{slot}'. "
                        f"{res.get('notes', '')}"
                    ).strip(),
                }
            )

    jur = tr.get("validate_jurisdiction_format")
    if jur and not jur.get("passed", True):
        failed.append(
            {
                "check": "validate_jurisdiction_format",
                "title": "Jurisdiction Tax / Bank Code Format Error",
                "severity": "fixable",
                "detail": jur.get("message", "Invalid Tax ID or Bank Code format."),
                "invalid_fields": jur.get("invalid_fields", []),
            }
        )

    exp = tr.get("check_document_expiry")
    if exp and not exp.get("passed", True):
        failed.append(
            {
                "check": "check_document_expiry",
                "title": "Compliance Document Expired or Missing Expiry",
                "severity": "fixable",
                "detail": exp.get("message", "Compliance document is expired or missing expiry date."),
            }
        )

    wl = tr.get("check_duplicates_watchlist")
    if wl and wl.get("flagged", False):
        failed.append(
            {
                "check": "check_duplicates_watchlist",
                "title": "Watchlist / Duplicate Entity Match",
                "severity": "hard_fraud",
                "detail": wl.get("message", "Entity matched watchlist or duplicate record."),
            }
        )

    cv = tr.get("cross_verify_fields")
    if cv:
        overall = cv.get("overall_classification", "EXACT_MATCH")
        if overall == "HARD_CONFLICT" and not _is_format_only_conflict(tr):
            conflicts = [
                c for c in cv.get("comparisons", [])
                if c.get("classification") == "HARD_CONFLICT"
            ]
            detail = "; ".join(
                f"{c.get('field')}: {c.get('reason')}" for c in conflicts
            ) or cv.get("summary", "Hard conflict detected across documents.")
            failed.append(
                {
                    "check": "cross_verify_fields",
                    "title": "Hard Identity / Beneficiary Conflict",
                    "severity": "hard_fraud",
                    "detail": detail,
                }
            )
        elif overall == "SOFT_VARIATION":
            softs = [
                c for c in cv.get("comparisons", [])
                if c.get("classification") == "SOFT_VARIATION"
            ]
            detail = "; ".join(
                f"{c.get('field')}: {c.get('reason')}" for c in softs
            ) or cv.get("summary", "Soft variation / DBA ambiguity detected.")
            failed.append(
                {
                    "check": "cross_verify_fields",
                    "title": "DBA / Soft Name or Field Variation",
                    "severity": "soft_variation",
                    "detail": detail,
                }
            )

    gst_reg = tr.get("verify_gst_registry")
    if gst_reg and gst_reg.get("status") == "FAIL":
        gst_issue = gst_reg.get("issue_type")
        if gst_issue == "INVALID_GSTIN_FORMAT":
            # Handled by validate_jurisdiction_format as a fixable format typo
            pass
        elif gst_issue in ("JURISDICTION_STATE_MISMATCH", "ENTITY_TYPE_MISMATCH"):
            failed.append(
                {
                    "check": "verify_gst_registry",
                    "title": (
                        "GST Jurisdiction State Mismatch"
                        if gst_issue == "JURISDICTION_STATE_MISMATCH"
                        else "PAN Entity Type Mismatch"
                    ),
                    "severity": "medium_review",
                    "detail": gst_reg.get("message", "GSTIN validation requires human review."),
                }
            )
        else:
            failed.append(
                {
                    "check": "verify_gst_registry",
                    "title": "GST Registry / Checksum Conflict",
                    "severity": "hard_fraud",
                    "detail": gst_reg.get("message", "GST registry check failed."),
                }
            )

    bank_reg = tr.get("verify_bank_registry")
    if bank_reg and bank_reg.get("status") == "FAIL":
        failed.append(
            {
                "check": "verify_bank_registry",
                "title": "Bank / IFSC Registry Conflict",
                "severity": "hard_fraud",
                "detail": bank_reg.get("message", "Bank registry check failed."),
            }
        )

    stamp_sig = tr.get("verify_stamp_signature")
    if stamp_sig and stamp_sig.get("status") == "FAIL":
        issue_type = stamp_sig.get("issue_type")
        if issue_type == "STAMP_MISMATCH":
            failed.append(
                {
                    "check": "verify_stamp_signature",
                    "title": "Stamp Name Mismatch",
                    "severity": "stamp_mismatch",
                    "detail": stamp_sig.get("message", "Stamp name contradicts submitted entity."),
                }
            )
        else:
            failed.append(
                {
                    "check": "verify_stamp_signature",
                    "title": "Missing Stamp & Signature",
                    "severity": "fixable",
                    "missing_slots": stamp_sig.get("missing_slots") or ["bank_proof"],
                    "detail": stamp_sig.get("message", "Document is missing stamp and signature."),
                }
            )

    return failed


def _collect_info_flags(state: OnboardingState) -> list[dict[str, Any]]:
    """Collect non-blocking informational flags (e.g. sandbox registry skips) for UI and audit logs."""
    tr = state.get("tool_results") or {}
    flags: list[dict[str, Any]] = []
    for tool_id, label in [
        ("verify_gst_registry", "GST Registry Lookup"),
        ("verify_bank_registry", "Bank / IFSC Registry Lookup"),
    ]:
        res = tr.get(tool_id)
        if res and (res.get("status") == "SKIPPED" or res.get("flag_type") == "INFO"):
            flags.append(
                {
                    "tool": tool_id,
                    "title": label,
                    "flag_type": res.get("flag_type", "INFO"),
                    "message": res.get("message", ""),
                }
            )
    return flags


def _build_fix_widget(
    failed_checks: list[dict[str, Any]],
    submitted_data: dict[str, Any],
    clarification_round: int,
) -> dict[str, Any]:
    """Select the highest-priority interactive clarification widget (reupload, edit_fields, or explain_dba)."""
    # Priority: 1. Wrong document -> reupload, 2. Invalid format -> edit_fields,
    # 3. Expired doc -> reupload compliance_doc, 4. Soft variation -> explain_dba
    for item in failed_checks:
        if item["check"].startswith("parse_"):
            slot = item["check"].replace("parse_", "")
            slot_label = {
                "tax_cert": "Tax Registration Certificate",
                "bank_proof": "Bank Proof / Cancelled Cheque",
                "compliance_doc": "Compliance Certificate (e.g. ISO / SOC 2)",
            }.get(slot, slot)
            return {
                "widget_type": "reupload",
                "target_slot": slot,
                "title": f"Re-upload {slot_label}",
                "description": item["detail"],
                "round": clarification_round + 1,
                "allow_skip": True,
            }

    for item in failed_checks:
        if item["check"] == "validate_jurisdiction_format":
            invalid_fields = item.get("invalid_fields") or ["tax_id", "bank_code"]
            field_specs = []
            country = submitted_data.get("country", "India")
            if "tax_id" in invalid_fields:
                field_specs.append(
                    {
                        "name": "tax_id",
                        "label": "Tax ID (15-char GSTIN for India / XX-XXXXXXX EIN for US)",
                        "value": submitted_data.get("tax_id", ""),
                        "placeholder": "29AABCN4821K1Z9" if country.lower().startswith("in") else "12-3456789",
                    }
                )
            if "bank_code" in invalid_fields:
                field_specs.append(
                    {
                        "name": "bank_code",
                        "label": "Bank Code (11-char IFSC for India / 9-digit Routing for US)",
                        "value": submitted_data.get("bank_code", ""),
                        "placeholder": "HDFC0001234" if country.lower().startswith("in") else "021000021",
                    }
                )
            return {
                "widget_type": "edit_fields",
                "title": f"Correct {country} Format Details",
                "description": item["detail"],
                "fields": field_specs,
                "round": clarification_round + 1,
                "allow_skip": True,
            }

    for item in failed_checks:
        if item["check"] == "verify_stamp_signature" and item.get("severity") == "fixable":
            target_slot = (item.get("missing_slots") or ["bank_proof"])[0]
            slot_label = {
                "bank_proof": "Bank Proof / Cancelled Cheque",
                "compliance_doc": "Compliance Certificate (e.g. ISO / SOC 2)",
            }.get(target_slot, target_slot)
            return {
                "widget_type": "reupload",
                "target_slot": target_slot,
                "title": f"Re-upload Signed & Stamped {slot_label}",
                "description": item["detail"],
                "round": clarification_round + 1,
                "allow_skip": True,
            }

    for item in failed_checks:
        if item["check"] == "check_document_expiry":
            return {
                "widget_type": "reupload",
                "target_slot": "compliance_doc",
                "title": "Upload Valid (Unexpired) Compliance Certificate",
                "description": item["detail"],
                "round": clarification_round + 1,
                "allow_skip": True,
            }

    # Soft variation / DBA ambiguity
    soft_item = next(
        (c for c in failed_checks if c["check"] == "cross_verify_fields"),
        None,
    )
    return {
        "widget_type": "explain_dba",
        "title": "Confirm Trade Name / DBA Relationship",
        "description": (
            soft_item["detail"]
            if soft_item
            else "Minor discrepancy detected between legal name and trade/bank name."
        ),
        "placeholder": "e.g., 'CloudSpark' is our registered Trade Name / DBA for 'CloudSpark Technologies Pvt Ltd'.",
        "round": clarification_round + 1,
        "allow_skip": True,
    }


def _build_agent_reasoning(
    state: OnboardingState,
    failed_checks: list[dict[str, Any]],
    outcome: str,
    risk_level: str,
) -> str:
    """Build a structured plain-text summary of verification outcomes, info notes, and flagged checks."""
    tr = state.get("tool_results") or {}
    lines = [
        f"Final Decision: {outcome} (Risk Level: {risk_level}) after {state.get('clarification_round', 0)} clarification round(s).",
    ]
    jur = tr.get("validate_jurisdiction_format")
    if jur:
        lines.append(f"- Jurisdiction Format: {'PASS' if jur.get('passed') else 'FAIL'} — {jur.get('message')}")
    exp = tr.get("check_document_expiry")
    if exp:
        lines.append(f"- Compliance Expiry: {'PASS' if exp.get('passed') else 'FAIL'} — {exp.get('message')}")
    wl = tr.get("check_duplicates_watchlist")
    if wl:
        lines.append(f"- Watchlist & Duplicates: {'PASS' if wl.get('passed') else 'FLAGGED'} — {wl.get('message')}")
    gst_reg = tr.get("verify_gst_registry")
    if gst_reg:
        lines.append(f"- GST Registry: {gst_reg.get('status')} — {gst_reg.get('message')}")
    bank_reg = tr.get("verify_bank_registry")
    if bank_reg:
        lines.append(f"- Bank Registry: {bank_reg.get('status')} — {bank_reg.get('message')}")
    cv = tr.get("cross_verify_fields")
    if cv:
        lines.append(
            f"- AI Cross-Verification: {cv.get('overall_classification')} — {cv.get('summary')}"
        )
    if state.get("submitted_data", {}).get("dba_explanation"):
        lines.append(
            f"- Vendor DBA Explanation: \"{state['submitted_data']['dba_explanation']}\""
        )
    if state.get("skip_requested"):
        lines.append("- Vendor clicked 'I don't have this right now'; routed for manual compliance follow-up.")
    info_flags = _collect_info_flags(state)
    if info_flags:
        lines.append("Informational Flags:")
        for inf in info_flags:
            lines.append(f"  • [INFO] {inf['title']}: {inf['message']}")
    if failed_checks:
        lines.append("Flagged Items:")
        for fc in failed_checks:
            lines.append(f"  • [{fc['severity'].upper()}] {fc['title']}: {fc['detail']}")
    return "\n".join(lines)


def build_verification_graph(db: DatabaseClient, emit: EventSink):
    """Build and compile the LangGraph StateGraph for vendor onboarding verification."""

    async def intake_node(state: OnboardingState) -> OnboardingState:
        """Initialize an in-memory submit session or resume a clarification round and select affected tools."""
        mode = state.get("mode", "submit")
        vendor_id = state["vendor_id"]
        submitted_data = dict(state.get("submitted_data") or {})
        files = state.get("files") or {}

        if mode == "submit":
            session_id = state.get("session_id") or str(uuid4())

            await emit(
                "session_info",
                {
                    "session_id": session_id,
                    "ticket_id": session_id,
                    "ticket_code": None,
                    "clarification_round": 0,
                },
            )
            await emit(
                "status_update",
                {
                    "status": "IN_PROGRESS",
                    "message": "Session started. Uploading documents to secure storage...",
                },
            )

            uploaded_paths: dict[str, str] = {}
            for slot in ("tax_cert", "bank_proof", "compliance_doc"):
                f = files.get(slot)
                if f:
                    path = await asyncio.to_thread(
                        db.upload_document,
                        vendor_id,
                        session_id,
                        slot,
                        f["filename"],
                        f["bytes"],
                        f["mime_type"],
                    )
                    uploaded_paths[slot] = path

            submitted_data["uploaded_files"] = uploaded_paths

            buffered_messages = [
                {
                    "sender": "vendor",
                    "message_type": "form_card",
                    "content": {
                        "submitted_data": {
                            k: v for k, v in submitted_data.items() if k != "uploaded_files"
                        },
                        "files": {
                            slot: files[slot]["filename"]
                            for slot in ("tax_cert", "bank_proof", "compliance_doc")
                            if slot in files
                        },
                    },
                }
            ]

            save_onboarding_session(
                session_id,
                {
                    "session_id": session_id,
                    "vendor_id": vendor_id,
                    "submitted_data": submitted_data,
                    "extracted_data": {},
                    "tool_results": {},
                    "clarification_round": 0,
                    "buffered_messages": buffered_messages,
                    "buffered_logs": [],
                    "status": "IN_PROGRESS",
                },
            )

            affected_tools = [
                "parse_tax_cert",
                "parse_bank_proof",
                "parse_compliance_doc",
                "validate_jurisdiction_format",
                "check_document_expiry",
                "verify_stamp_signature",
                "verify_gst_registry",
                "verify_bank_registry",
                "check_duplicates_watchlist",
                "cross_verify_fields",
            ]
            return {
                "session_id": session_id,
                "ticket_id": None,
                "ticket_code": None,
                "submitted_data": submitted_data,
                "extracted_data": {},
                "tool_results": {},
                "clarification_round": 0,
                "affected_tools": affected_tools,
                "skip_requested": False,
                "buffered_messages": buffered_messages,
                "buffered_logs": [],
            }

        # mode == "clarify"
        lookup_id = state.get("session_id") or state.get("ticket_id") or ""
        draft_sess = get_onboarding_session(lookup_id)

        if draft_sess:
            session_id = draft_sess["session_id"]
            ticket_id = None
            ticket_code = None
            stored_submitted = dict(draft_sess.get("submitted_data") or {})
            stored_extracted = dict(draft_sess.get("extracted_data") or {})
            stored_tool_results = dict(draft_sess.get("tool_results") or {})
            buffered_messages = list(draft_sess.get("buffered_messages") or [])
            buffered_logs = list(draft_sess.get("buffered_logs") or [])
            new_round = int(draft_sess.get("clarification_round") or 0) + 1
        else:
            ticket = db.get_ticket(lookup_id)
            if not ticket:
                raise ValueError(f"Onboarding session or ticket '{lookup_id}' not found.")
            session_id = lookup_id
            ticket_id = ticket["id"]
            ticket_code = ticket["ticket_code"]
            stored_submitted = dict(ticket.get("submitted_data") or {})
            stored_extracted_full = dict(ticket.get("extracted_data") or {})
            stored_tool_results = dict(stored_extracted_full.get("_tool_results") or {})
            stored_extracted = {
                k: v for k, v in stored_extracted_full.items() if k != "_tool_results"
            }
            buffered_messages = []
            buffered_logs = []
            new_round = int(ticket.get("clarification_round") or 0) + 1
        payload = state.get("clarification_payload") or {}
        skip_requested = bool(payload.get("skip", False))

        affected_tools: list[str] = []
        if not skip_requested:
            field_updates = payload.get("field_updates") or {}
            if field_updates:
                for k, v in field_updates.items():
                    if v is not None and str(v).strip() != "":
                        stored_submitted[k] = str(v).strip()
                affected_tools.extend(
                    [
                        "validate_jurisdiction_format",
                        "verify_stamp_signature",
                        "verify_gst_registry",
                        "verify_bank_registry",
                        "check_duplicates_watchlist",
                        "cross_verify_fields",
                    ]
                )

            explanation = (payload.get("explanation") or "").strip()
            if explanation:
                stored_submitted["dba_explanation"] = explanation
                if "cross_verify_fields" not in affected_tools:
                    affected_tools.append("cross_verify_fields")

            for slot in ("tax_cert", "bank_proof", "compliance_doc"):
                if slot in files:
                    f = files[slot]
                    path = await asyncio.to_thread(
                        db.upload_document,
                        vendor_id,
                        ticket_id or session_id,
                        slot,
                        f["filename"],
                        f["bytes"],
                        f["mime_type"],
                    )
                    uploaded_map = dict(stored_submitted.get("uploaded_files") or {})
                    uploaded_map[slot] = path
                    stored_submitted["uploaded_files"] = uploaded_map

                    parse_key = f"parse_{slot}"
                    if parse_key not in affected_tools:
                        affected_tools.append(parse_key)
                    if slot == "compliance_doc":
                        affected_tools.extend(["check_document_expiry", "verify_stamp_signature"])
                    else:
                        affected_tools.extend(
                            [
                                "validate_jurisdiction_format",
                                "verify_stamp_signature",
                                "verify_gst_registry",
                                "verify_bank_registry",
                                "check_duplicates_watchlist",
                            ]
                        )
                    if "cross_verify_fields" not in affected_tools:
                        affected_tools.append("cross_verify_fields")

            # Deduplicate preserving canonical execution order
            canonical_order = [
                "parse_tax_cert",
                "parse_bank_proof",
                "parse_compliance_doc",
                "validate_jurisdiction_format",
                "check_document_expiry",
                "verify_stamp_signature",
                "verify_gst_registry",
                "verify_bank_registry",
                "check_duplicates_watchlist",
                "cross_verify_fields",
            ]
            affected_tools = [t for t in canonical_order if t in set(affected_tools)]

        clarify_msg = {
            "sender": "vendor",
            "message_type": "text",
            "content": {
                "text": (
                    "I don't have this right now — please route for compliance review."
                    if skip_requested
                    else f"Submitted clarification update (Round {new_round})."
                ),
                "clarification_payload": {
                    "field_updates": payload.get("field_updates") or {},
                    "explanation": payload.get("explanation") or "",
                    "reuploaded_slots": list(files.keys()),
                    "skip": skip_requested,
                },
            },
        }

        if ticket_id:
            db.update_ticket(
                ticket_id,
                {
                    "status": "IN_PROGRESS",
                    "submitted_data": stored_submitted,
                    "clarification_round": new_round,
                },
            )
            db.add_chat_message(
                ticket_id=ticket_id,
                sender=clarify_msg["sender"],
                message_type=clarify_msg["message_type"],
                content=clarify_msg["content"],
            )
        else:
            buffered_messages.append(clarify_msg)
            save_onboarding_session(
                session_id,
                {
                    "session_id": session_id,
                    "vendor_id": vendor_id,
                    "submitted_data": stored_submitted,
                    "extracted_data": stored_extracted,
                    "tool_results": stored_tool_results,
                    "clarification_round": new_round,
                    "buffered_messages": buffered_messages,
                    "buffered_logs": buffered_logs,
                    "status": "IN_PROGRESS",
                },
            )

        await emit(
            "session_info",
            {
                "session_id": session_id,
                "ticket_id": ticket_id or session_id,
                "ticket_code": ticket_code,
                "clarification_round": new_round,
            },
        )
        await emit(
            "status_update",
            {
                "status": "IN_PROGRESS",
                "message": (
                    "Vendor requested manual follow-up. Finalizing ticket..."
                    if skip_requested
                    else f"Re-running {len(affected_tools)} affected verification check(s)..."
                ),
            },
        )

        return {
            "session_id": session_id,
            "ticket_id": ticket_id,
            "ticket_code": ticket_code,
            "submitted_data": stored_submitted,
            "extracted_data": stored_extracted,
            "tool_results": stored_tool_results,
            "clarification_round": new_round,
            "affected_tools": affected_tools,
            "skip_requested": skip_requested,
            "buffered_messages": buffered_messages,
            "buffered_logs": buffered_logs,
        }

    async def tool_execution_node(state: OnboardingState) -> OnboardingState:
        session_id = state.get("session_id") or ""
        ticket_id = state.get("ticket_id")
        submitted_data = state["submitted_data"]
        files = state.get("files") or {}
        extracted_data = dict(state.get("extracted_data") or {})
        tool_results = dict(state.get("tool_results") or {})
        affected = state.get("affected_tools") or []
        rnd = state.get("clarification_round", 0)
        buffered_logs = list(state.get("buffered_logs") or [])
        buffered_messages = list(state.get("buffered_messages") or [])

        def _record_log(actor: str, action: str, details: dict[str, Any]) -> None:
            if ticket_id:
                db.add_audit_log(
                    ticket_id=ticket_id,
                    actor=actor,
                    action=action,
                    details=details,
                )
            else:
                buffered_logs.append(
                    {
                        "actor": actor,
                        "action": action,
                        "details": details,
                    }
                )

        async def _run_and_emit(
            tool_id: str,
            fn: Callable[[], Any],
            status_fn: Callable[[dict[str, Any]], tuple[str, str]],
        ):
            label = TOOL_LABELS[tool_id]
            await emit("tool_start", {"tool": tool_id, "label": label, "round": rnd})
            if inspect.iscoroutinefunction(fn):
                result = await fn()
            else:
                raw = await asyncio.to_thread(fn)
                result = await raw if inspect.isawaitable(raw) else raw
            tool_results[tool_id] = result
            ui_status, summary = status_fn(result)
            cache_hit = bool(result.get("cache_hit", False))
            if cache_hit:
                summary = f"{summary} (cache_hit: true)"

            _record_log(
                actor="agent",
                action="tool_call",
                details={
                    "tool": tool_id,
                    "label": label,
                    "round": rnd,
                    "status": ui_status,
                    "summary": summary,
                    "result": result,
                    "cache_hit": cache_hit,
                },
            )
            await emit(
                "tool_result",
                {
                    "tool": tool_id,
                    "label": label,
                    "status": ui_status,
                    "summary": summary,
                    "data": result,
                    "round": rnd,
                    "cache_hit": cache_hit,
                },
            )
            return result

        # 1-3: Parse & classify uploaded docs.
        # When all 3 or multiple docs are submitted, batch them into 1 Gemini multimodal call
        # to cut API usage per vendor run from 5 calls down to 2 and avoid quota exhaustion.
        slots_to_parse = [
            slot for slot in ("tax_cert", "bank_proof", "compliance_doc")
            if f"parse_{slot}" in affected and slot in files
        ]

        if len(slots_to_parse) > 1:
            batch_files = {s: files[s] for s in slots_to_parse}
            for s in slots_to_parse:
                tool_id = f"parse_{s}"
                label = TOOL_LABELS[tool_id]
                await emit("tool_start", {"tool": tool_id, "label": label, "round": rnd})

            batch_results = await asyncio.to_thread(parse_and_classify_batch_docs, batch_files, db)

            for s in slots_to_parse:
                tool_id = f"parse_{s}"
                label = TOOL_LABELS[tool_id]
                res = batch_results.get(s) or {}
                tool_results[tool_id] = res
                extracted_data[s] = res
                ui_status = "pass" if res.get("matches_expected_type") else "flag"
                cache_hit = bool(res.get("cache_hit", False))
                summary = (
                    f"Classified as {res.get('classified_type')} (confidence {int(round((res.get('confidence') or 0) * 100))}%)."
                    if res.get("matches_expected_type")
                    else f"Document mismatch: detected '{res.get('classified_type')}' instead of '{s}'."
                )
                if cache_hit:
                    summary = f"{summary} (cache_hit: true)"
                _record_log(
                    actor="agent",
                    action="tool_call",
                    details={
                        "tool": tool_id,
                        "label": label,
                        "round": rnd,
                        "status": ui_status,
                        "summary": summary,
                        "result": res,
                        "batched": True,
                        "cache_hit": cache_hit,
                    },
                )
                await emit(
                    "tool_result",
                    {
                        "tool": tool_id,
                        "label": label,
                        "status": ui_status,
                        "summary": summary,
                        "data": res,
                        "round": rnd,
                        "cache_hit": cache_hit,
                    },
                )
        elif len(slots_to_parse) == 1:
            slot = slots_to_parse[0]
            tool_id = f"parse_{slot}"
            f = files[slot]
            res = await _run_and_emit(
                tool_id,
                lambda fb=f["bytes"], mt=f["mime_type"], s=slot: parse_and_classify_doc(fb, mt, s, db=db),
                lambda r, s=slot: (
                    "pass" if r.get("matches_expected_type") else "flag",
                    (
                        f"Classified as {r.get('classified_type')} (confidence {int(round((r.get('confidence') or 0) * 100))}%)."
                        if r.get("matches_expected_type")
                        else f"Document mismatch: detected '{r.get('classified_type')}' instead of '{s}'."
                    ),
                ),
            )
            extracted_data[slot] = res

        # 4: Deterministic jurisdiction format validation
        if "validate_jurisdiction_format" in affected:
            await _run_and_emit(
                "validate_jurisdiction_format",
                lambda: validate_jurisdiction_format(
                    submitted_data.get("country", ""),
                    submitted_data.get("tax_id", ""),
                    submitted_data.get("bank_code", ""),
                ),
                lambda r: ("pass" if r.get("passed") else "flag", r.get("message", "")),
            )

        # 5: Deterministic compliance document expiry check
        if "check_document_expiry" in affected:
            comp_doc = extracted_data.get("compliance_doc") or {}
            # If unrelated doc was uploaded in compliance slot, expiry is missing/invalid
            expiry_str = (
                comp_doc.get("expiry_date")
                if comp_doc.get("matches_expected_type", True)
                else None
            )
            await _run_and_emit(
                "check_document_expiry",
                lambda es=expiry_str: check_document_expiry(es),
                lambda r: ("pass" if r.get("passed") else "flag", r.get("message", "")),
            )

        # 5b: Deterministic Stamp & Signature Authenticity check (0 extra API calls)
        if "verify_stamp_signature" in affected:
            await _run_and_emit(
                "verify_stamp_signature",
                lambda: verify_stamp_signature(extracted_data, submitted_data),
                lambda r: ("pass" if r.get("passed") else "flag", r.get("message", "")),
            )

        # 6a: Multi-stage GSTN Verification (Mod-36 + State + PAN + Mock/Sandbox)
        if "verify_gst_registry" in affected:
            tax_doc = extracted_data.get("tax_cert") or {}
            effective_tax = submitted_data.get("tax_id") or tax_doc.get("tax_id") or ""
            effective_entity = submitted_data.get("legal_name") or tax_doc.get("entity_name") or ""
            effective_addr = submitted_data.get("state") or tax_doc.get("notes") or ""
            await _run_and_emit(
                "verify_gst_registry",
                lambda et=effective_tax, en=effective_entity, sa=effective_addr: verify_gst_registry(
                    et,
                    entity_name=en,
                    state_address=sa,
                    db=db,
                ),
                lambda r: (
                    "pass"
                    if r.get("status") == "PASS"
                    else ("skipped" if r.get("status") == "SKIPPED" else "flag"),
                    r.get("message", ""),
                ),
            )

        # 6b: Live Razorpay IFSC Lookup + Mock Fallback
        if "verify_bank_registry" in affected:
            bank_doc = extracted_data.get("bank_proof") or {}
            effective_bank_code = submitted_data.get("bank_code") or bank_doc.get("bank_code") or ""
            effective_holder = (
                bank_doc.get("account_holder_name") or submitted_data.get("legal_name") or ""
            )
            await _run_and_emit(
                "verify_bank_registry",
                lambda bc=effective_bank_code, ah=effective_holder: verify_bank_registry(
                    bank_code=bc,
                    account_holder_name=ah,
                    db=db,
                ),
                lambda r: (
                    "pass"
                    if r.get("status") == "PASS"
                    else ("skipped" if r.get("status") == "SKIPPED" else "flag"),
                    r.get("message", ""),
                ),
            )

        # 7: Deterministic watchlist & duplicate check
        if "check_duplicates_watchlist" in affected:
            tax_doc = extracted_data.get("tax_cert") or {}
            bank_doc = extracted_data.get("bank_proof") or {}
            effective_tax = submitted_data.get("tax_id") or tax_doc.get("tax_id") or ""
            effective_bank = submitted_data.get("bank_account") or bank_doc.get("account_number") or ""
            effective_name = submitted_data.get("legal_name") or tax_doc.get("entity_name") or ""
            await _run_and_emit(
                "check_duplicates_watchlist",
                lambda: check_duplicates_watchlist(
                    entity_name=effective_name,
                    tax_id=effective_tax,
                    bank_account=effective_bank,
                    db=db,
                    current_ticket_id=ticket_id,
                    exclude_vendor_id=state["vendor_id"],
                ),
                lambda r: ("pass" if r.get("passed") else "flag", r.get("message", "")),
            )

        # 7: Gemini cross-verification
        if "cross_verify_fields" in affected:
            await _run_and_emit(
                "cross_verify_fields",
                lambda: cross_verify_fields(submitted_data, extracted_data),
                lambda r: (
                    "pass"
                    if r.get("overall_classification") == "EXACT_MATCH"
                    else ("warn" if r.get("overall_classification") == "SOFT_VARIATION" else "flag"),
                    f"{r.get('overall_classification')}: {r.get('summary', '')}",
                ),
            )

        # Persist snapshot to existing ticket (if resumed) or in-memory session
        persisted_extracted = {**extracted_data, "_tool_results": tool_results}
        if ticket_id:
            db.update_ticket(ticket_id, {"extracted_data": persisted_extracted})
        elif session_id:
            save_onboarding_session(
                session_id,
                {
                    "session_id": session_id,
                    "vendor_id": state["vendor_id"],
                    "submitted_data": submitted_data,
                    "extracted_data": extracted_data,
                    "tool_results": tool_results,
                    "clarification_round": rnd,
                    "buffered_messages": buffered_messages,
                    "buffered_logs": buffered_logs,
                    "status": "IN_PROGRESS",
                },
            )

        await emit(
            "status_update",
            {
                "status": "IN_PROGRESS",
                "message": "Verification checks completed. Evaluating compliance routing...",
                "extracted_data": extracted_data,
            },
        )

        return {
            "extracted_data": extracted_data,
            "tool_results": tool_results,
            "buffered_logs": buffered_logs,
            "buffered_messages": buffered_messages,
        }

    def route_evaluation(state: OnboardingState) -> str:
        """Determine the next LangGraph node: reject_hard_fraud, approve, clarify, or pending_review."""
        tr = state.get("tool_results") or {}
        failed = _collect_failed_checks(state)
        rnd = int(state.get("clarification_round") or 0)
        skip_requested = bool(state.get("skip_requested", False))

        wl = tr.get("check_duplicates_watchlist") or {}
        cv = tr.get("cross_verify_fields") or {}
        cv_class = cv.get("overall_classification", "EXACT_MATCH")
        cv_hard_conflict = cv_class == "HARD_CONFLICT" and not _is_format_only_conflict(tr)
        has_hard_registry_fail = any(
            fc.get("severity") == "hard_fraud" for fc in failed
        )

        # Hard fraud / credibility signal -> NO clarification loop
        if wl.get("flagged", False) or cv_hard_conflict or has_hard_registry_fail:
            return "reject_hard_fraud"

        # All checks pass
        if not failed:
            return "approve"

        if skip_requested:
            return "pending_review"

        if any(fc.get("severity") in ("stamp_mismatch", "medium_review") for fc in failed):
            return "pending_review"

        # If ONLY soft variation (DBA ambiguity) remains and vendor already had a clarification round,
        # route directly to PENDING - LOW RISK for Human Reviewer override.
        only_soft = all(fc.get("severity") == "soft_variation" for fc in failed)
        if only_soft and rnd >= 1:
            return "pending_review"

        if rnd < 2:
            return "clarify"

        return "pending_review"

    async def clarification_node(state: OnboardingState) -> OnboardingState:
        """Pause verification and emit a clarification_needed fix widget to the vendor."""
        session_id = state.get("session_id") or ""
        ticket_id = state.get("ticket_id")
        ticket_code = state.get("ticket_code")
        rnd = int(state.get("clarification_round") or 0)
        failed = _collect_failed_checks(state)
        fix_widget = _build_fix_widget(failed, state["submitted_data"], rnd)
        reasoning = _build_agent_reasoning(state, failed, "PENDING", "LOW")

        prompt_msg = (
            f"We found an item that needs quick clarification before we can approve "
            f"(Attempt {rnd + 1} of 2):"
        )

        buffered_logs = list(state.get("buffered_logs") or [])
        buffered_messages = list(state.get("buffered_messages") or [])

        clarify_audit = {
            "actor": "agent",
            "action": "status_change",
            "details": {
                "status": "PENDING",
                "reason": "Clarification requested from vendor",
                "round": rnd + 1,
                "fix_widget": fix_widget,
            },
        }
        clarify_chat = {
            "sender": "agent",
            "message_type": "fix_widget",
            "content": {
                "message": prompt_msg,
                "fix_widget": fix_widget,
            },
        }

        if ticket_id:
            db.update_ticket(
                ticket_id,
                {
                    "status": "PENDING",
                    "risk_level": "LOW",
                    "agent_reasoning": reasoning,
                },
            )
            db.add_audit_log(ticket_id=ticket_id, **clarify_audit)
            db.add_chat_message(ticket_id=ticket_id, **clarify_chat)
        else:
            buffered_logs.append(clarify_audit)
            buffered_messages.append(clarify_chat)
            save_onboarding_session(
                session_id,
                {
                    "session_id": session_id,
                    "vendor_id": state["vendor_id"],
                    "submitted_data": state["submitted_data"],
                    "extracted_data": state.get("extracted_data") or {},
                    "tool_results": state.get("tool_results") or {},
                    "clarification_round": rnd,
                    "buffered_messages": buffered_messages,
                    "buffered_logs": buffered_logs,
                    "agent_reasoning": reasoning,
                    "status": "PENDING",
                },
            )

        await emit(
            "clarification_needed",
            {
                "session_id": session_id,
                "ticket_id": ticket_id or session_id,
                "ticket_code": ticket_code,
                "round": rnd,
                "message": prompt_msg,
                "fix_widget": fix_widget,
            },
        )
        return {
            "routing_outcome": "CLARIFY",
            "fix_widget": fix_widget,
            "failed_checks": failed,
            "buffered_logs": buffered_logs,
            "buffered_messages": buffered_messages,
        }

    async def _finalize_ticket(
        state: OnboardingState,
        final_status: str,
        risk_level: str,
    ) -> OnboardingState:
        """Draft vendor email, persist the official ticket + buffered logs, dispatch simulated email, and emit ticket_generated."""
        session_id = state.get("session_id") or ""
        ticket_id = state.get("ticket_id")
        submitted_data = state["submitted_data"]
        extracted_data = state.get("extracted_data") or {}
        tool_results = state.get("tool_results") or {}
        failed = _collect_failed_checks(state)
        info_flags = _collect_info_flags(state)
        rnd = int(state.get("clarification_round") or 0)

        vendor_name = submitted_data.get("legal_name") or state["vendor_id"]
        email_draft = await asyncio.to_thread(
            draft_vendor_email,
            vendor_name,
            final_status,
            failed,
        )
        reasoning = _build_agent_reasoning(state, failed, final_status, risk_level)
        persisted_extracted = {
            **extracted_data,
            "_tool_results": tool_results,
            "_info_flags": info_flags,
        }

        if ticket_id:
            final_ticket = db.update_ticket(
                ticket_id,
                {
                    "status": final_status,
                    "risk_level": risk_level,
                    "extracted_data": persisted_extracted,
                    "agent_reasoning": reasoning,
                    "vendor_email_draft": email_draft,
                    "clarification_round": rnd,
                },
            )
        else:
            # Deferred Ticket Creation: only create official ticket_code & DB row once finalized
            final_ticket = db.create_ticket(
                vendor_id=state["vendor_id"],
                submitted_data=submitted_data,
                status=final_status,
                risk_level=risk_level,
                extracted_data=persisted_extracted,
                agent_reasoning=reasoning,
                vendor_email_draft=email_draft,
                clarification_round=rnd,
            )
            ticket_id = final_ticket["id"]

            for msg in state.get("buffered_messages") or []:
                db.add_chat_message(
                    ticket_id=ticket_id,
                    sender=msg["sender"],
                    message_type=msg["message_type"],
                    content=msg["content"],
                )
            for log in state.get("buffered_logs") or []:
                db.add_audit_log(
                    ticket_id=ticket_id,
                    actor=log["actor"],
                    action=log["action"],
                    details=log["details"],
                )
            if session_id:
                delete_onboarding_session(session_id)

        db.add_audit_log(
            ticket_id=ticket_id,
            actor="agent",
            action="status_change",
            details={
                "status": final_status,
                "risk_level": risk_level,
                "failed_checks": failed,
            },
        )

        email_type_map = {
            "PENDING": "ACTION_REQUIRED",
            "REJECTED": "REJECTION_NOTICE",
            "APPROVED": "APPROVAL_CONFIRMATION",
        }
        email_type = email_type_map.get(final_status, "ACTION_REQUIRED")
        default_subject = f"Vendor Onboarding {final_status.title()} — {final_ticket['ticket_code']}"
        email_subject, email_body = split_email_subject_body(email_draft, default_subject)
        recipient_email = (
            (submitted_data.get("contact_email") or "").strip()
            or "vendor-noreply@example.com"
        )
        dispatched_email = send_dummy_email(
            ticket_id=ticket_id,
            ticket_code=final_ticket["ticket_code"],
            recipient_email=recipient_email,
            subject=email_subject,
            body=email_body,
            email_type=email_type,
            db=db,
            actor="agent",
        )

        summary_msg = {
            "APPROVED": "All compliance, format, expiry, and cross-document checks passed. Your vendor onboarding is approved!",
            "REJECTED": "Onboarding halted due to a hard compliance/credibility conflict. See the rejection notice below.",
            "PENDING": "Your application has been routed to a Human Compliance Reviewer for final verification.",
        }[final_status]

        db.add_chat_message(
            ticket_id=ticket_id,
            sender="agent",
            message_type="ticket_card",
            content={
                "ticket_id": ticket_id,
                "ticket_code": final_ticket["ticket_code"],
                "status": final_status,
                "risk_level": risk_level,
                "summary": summary_msg,
                "vendor_email_draft": email_draft,
                "contact_email": recipient_email,
                "email_dispatch": {
                    "id": dispatched_email.get("id"),
                    "recipient_email": recipient_email,
                    "email_type": email_type,
                    "delivery_status": dispatched_email.get("delivery_status", "SIMULATED_SENT"),
                },
                "failed_checks": failed,
                "info_flags": info_flags,
            },
        )

        await emit(
            "ticket_generated",
            {
                "ticket": final_ticket,
                "summary": summary_msg,
                "failed_checks": failed,
                "info_flags": info_flags,
                "dispatched_email": dispatched_email,
            },
        )

        return {
            "ticket_id": ticket_id,
            "ticket_code": final_ticket["ticket_code"],
            "routing_outcome": final_status,
            "risk_level": risk_level,
            "failed_checks": failed,
            "agent_reasoning": reasoning,
            "vendor_email_draft": email_draft,
        }

    async def approve_node(state: OnboardingState) -> OnboardingState:
        """Finalize the ticket as APPROVED with LOW risk."""
        return await _finalize_ticket(state, "APPROVED", "LOW")

    async def reject_node(state: OnboardingState) -> OnboardingState:
        """Finalize the ticket as REJECTED with HIGH risk."""
        return await _finalize_ticket(state, "REJECTED", "HIGH")

    async def pending_node(state: OnboardingState) -> OnboardingState:
        """Finalize the ticket as PENDING for Human Reviewer inspection (LOW for DBA-only, else MEDIUM)."""
        failed = _collect_failed_checks(state)
        only_soft = bool(failed) and all(
            fc.get("severity") == "soft_variation" for fc in failed
        )
        risk = "LOW" if only_soft else "MEDIUM"
        return await _finalize_ticket(state, "PENDING", risk)

    builder = StateGraph(OnboardingState)
    builder.add_node("intake", intake_node)
    builder.add_node("tool_execution", tool_execution_node)
    builder.add_node("clarification", clarification_node)
    builder.add_node("approve", approve_node)
    builder.add_node("reject", reject_node)
    builder.add_node("pending", pending_node)

    builder.add_edge(START, "intake")
    builder.add_edge("intake", "tool_execution")
    builder.add_conditional_edges(
        "tool_execution",
        route_evaluation,
        {
            "approve": "approve",
            "reject_hard_fraud": "reject",
            "clarify": "clarification",
            "pending_review": "pending",
        },
    )
    builder.add_edge("clarification", END)
    builder.add_edge("approve", END)
    builder.add_edge("reject", END)
    builder.add_edge("pending", END)

    return builder.compile()


async def run_verification_workflow(
    initial_state: OnboardingState,
    emit: EventSink,
    db: Optional[DatabaseClient] = None,
) -> OnboardingState:
    """Entry point to compile and execute the LangGraph vendor onboarding verification workflow."""
    graph = build_verification_graph(db or db_client, emit)
    return await graph.ainvoke(initial_state)
