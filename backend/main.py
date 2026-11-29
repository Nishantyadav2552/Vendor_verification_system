import asyncio
import json
import os
from typing import Any, Optional

from dotenv import load_dotenv
from fastapi import FastAPI, File, Form, HTTPException, Query, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response, StreamingResponse

from agent import run_verification_workflow
from db import (
    ConfigurationError,
    db_client,
    get_onboarding_session,
    get_onboarding_session_by_vendor,
)
from schemas import AskTicketRequest, OverrideRequest, ResendEmailRequest, VendorSessionRequest
from services.certificate import generate_audit_certificate_pdf
from tools import answer_ticket_question, send_dummy_email, split_email_subject_body

load_dotenv()

ALLOWED_MIME_TYPES = {
    "application/pdf",
    "image/png",
    "image/jpeg",
    "image/jpg",
    "image/webp",
}
MAX_FILE_SIZE_BYTES = 15 * 1024 * 1024  # 15 MB

app = FastAPI(
    title="Vendor Onboarding Verification System API",
    version="1.0.0",
    description="Hybrid Agentic Vendor Verification API (Deterministic Python + LangGraph + Gemini Multimodal)",
)

raw_origins = os.getenv("CORS_ORIGINS", "*").strip()
if raw_origins == "*" or not raw_origins:
    allow_origins = ["*"]
    allow_credentials = False
else:
    allow_origins = [o.strip() for o in raw_origins.split(",") if o.strip()]
    allow_credentials = True

app.add_middleware(
    CORSMiddleware,
    allow_origins=allow_origins,
    allow_credentials=allow_credentials,
    allow_methods=["*"],
    allow_headers=["*"],
)


def _format_sse(event: str, data: dict[str, Any]) -> str:
    """Serialize an event name and JSON payload into Server-Sent Events (SSE) wire format."""
    return f"event: {event}\ndata: {json.dumps(data, default=str)}\n\n"


def _infer_mime(upload: UploadFile) -> str:
    """Determine a canonical MIME type from the upload's Content-Type header or filename extension."""
    ct = (upload.content_type or "").lower().strip()
    if ct == "image/jpg":
        ct = "image/jpeg"
    if ct in ALLOWED_MIME_TYPES:
        return ct
    name = (upload.filename or "").lower()
    if name.endswith(".pdf"):
        return "application/pdf"
    if name.endswith(".png"):
        return "image/png"
    if name.endswith((".jpg", ".jpeg")):
        return "image/jpeg"
    if name.endswith(".webp"):
        return "image/webp"
    return ct or "application/octet-stream"


async def _read_and_validate_file(upload: UploadFile, slot: str) -> dict[str, Any]:
    """Read an uploaded document into memory and enforce MIME type, non-empty, and 15 MB limits."""
    mime = _infer_mime(upload)
    if mime not in ALLOWED_MIME_TYPES:
        raise HTTPException(
            status_code=400,
            detail=(
                f"Invalid file type for '{slot}' ({upload.filename}: {mime}). "
                f"Allowed formats: PDF, PNG, JPG, WEBP."
            ),
        )
    content = await upload.read()
    if not content:
        raise HTTPException(
            status_code=400,
            detail=f"Uploaded file for '{slot}' ({upload.filename}) is empty.",
        )
    if len(content) > MAX_FILE_SIZE_BYTES:
        raise HTTPException(
            status_code=400,
            detail=f"File '{upload.filename}' exceeds the 15 MB limit.",
        )
    return {
        "filename": upload.filename or f"{slot}.pdf",
        "mime_type": mime,
        "bytes": content,
    }


def _check_runtime_keys() -> None:
    """Verify Supabase and Gemini API credentials are configured before starting a workflow."""
    if not db_client.is_configured():
        raise ConfigurationError(
            "Supabase credentials are missing. Configure SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in backend/.env."
        )
    gemini_key = os.getenv("GEMINI_API_KEY", "").strip()
    if not gemini_key or gemini_key.startswith("your_"):
        raise ConfigurationError(
            "GEMINI_API_KEY is missing. Configure GEMINI_API_KEY in backend/.env."
        )


def _stream_langgraph_sse(initial_state: dict[str, Any]) -> StreamingResponse:
    """Run the LangGraph verification pipeline in the background and stream progress over SSE."""
    queue: asyncio.Queue[Optional[tuple[str, dict[str, Any]]]] = asyncio.Queue()

    async def emit(event: str, data: dict[str, Any]) -> None:
        """Push an SSE event onto the per-request async queue."""
        await queue.put((event, data))

    async def runner() -> None:
        """Execute the LangGraph workflow and emit a terminal error event if it raises."""
        try:
            _check_runtime_keys()
            await run_verification_workflow(initial_state, emit=emit, db=db_client)
        except ConfigurationError as exc:
            await emit("error", {"code": "CONFIG_ERROR", "message": str(exc)})
        except Exception as exc:
            await emit(
                "error",
                {
                    "code": "WORKFLOW_ERROR",
                    "message": f"Verification workflow failed: {str(exc)}",
                },
            )
        finally:
            await queue.put(None)

    async def event_generator():
        """Yield formatted SSE events from the queue with 15s keepalive heartbeats."""
        task = asyncio.create_task(runner())
        try:
            while True:
                try:
                    item = await asyncio.wait_for(queue.get(), timeout=15.0)
                except asyncio.TimeoutError:
                    # Keep SSE connection alive across Render / reverse proxies
                    yield ": keepalive\n\n"
                    continue
                if item is None:
                    break
                ev, payload = item
                yield _format_sse(ev, payload)
        finally:
            if not task.done():
                task.cancel()

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@app.get("/health")
async def health() -> dict[str, Any]:
    """Return service liveness and whether Supabase/Gemini environment keys are configured."""
    gemini_key = os.getenv("GEMINI_API_KEY", "").strip()
    return {
        "status": "ok",
        "supabase_configured": db_client.is_configured(),
        "gemini_configured": bool(gemini_key and not gemini_key.startswith("your_")),
        "model": os.getenv("GEMINI_MODEL", "gemini-4-hydrogen"),
    }


@app.post("/api/vendor/session")
async def create_or_resume_session(req: VendorSessionRequest) -> dict[str, Any]:
    """Look up a vendor's finalized ticket or in-progress clarification session without creating DB rows."""
    vendor_id = req.vendor_id.strip()
    if not vendor_id:
        raise HTTPException(status_code=400, detail="vendor_id is required.")

    try:
        finalized = db_client.get_finalized_ticket_for_vendor(vendor_id)
        if finalized:
            messages = db_client.get_chat_messages(finalized["id"])
            audit_logs = db_client.get_audit_logs(finalized["id"])
            return {
                "vendor_id": vendor_id,
                "already_verified": True,
                "resumed": False,
                "ticket": finalized,
                "messages": messages,
                "chat_messages": messages,
                "audit_logs": audit_logs,
            }

        pending_ticket = db_client.get_latest_pending_ticket(vendor_id)
        if pending_ticket:
            messages = db_client.get_chat_messages(pending_ticket["id"])
            audit_logs = db_client.get_audit_logs(pending_ticket["id"])
            return {
                "vendor_id": vendor_id,
                "already_verified": False,
                "resumed": True,
                "ticket": pending_ticket,
                "messages": messages,
                "chat_messages": messages,
                "audit_logs": audit_logs,
            }

        draft_sess = get_onboarding_session_by_vendor(vendor_id)
        if draft_sess and draft_sess.get("status") == "PENDING":
            return {
                "vendor_id": vendor_id,
                "already_verified": False,
                "resumed": True,
                "ticket": {
                    "id": draft_sess["session_id"],
                    "ticket_code": None,
                    "vendor_id": vendor_id,
                    "status": "PENDING",
                    "risk_level": "LOW",
                    "submitted_data": draft_sess.get("submitted_data") or {},
                    "extracted_data": draft_sess.get("extracted_data") or {},
                    "clarification_round": draft_sess.get("clarification_round", 0),
                },
                "messages": draft_sess.get("buffered_messages") or [],
                "chat_messages": draft_sess.get("buffered_messages") or [],
                "audit_logs": draft_sess.get("buffered_logs") or [],
            }

        return {
            "vendor_id": vendor_id,
            "already_verified": False,
            "resumed": False,
            "ticket": None,
            "messages": [],
            "chat_messages": [],
            "audit_logs": [],
        }
    except ConfigurationError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Session lookup failed: {exc}") from exc


@app.post("/api/vendor/submit")
async def submit_vendor_onboarding(
    vendor_id: str = Form(...),
    legal_name: str = Form(...),
    country: str = Form(...),
    tax_id: str = Form(...),
    bank_account: str = Form(...),
    bank_code: str = Form(...),
    contact_email: str = Form(""),
    tax_cert: UploadFile = File(...),
    bank_proof: UploadFile = File(...),
    compliance_doc: UploadFile = File(...),
):
    """Validate uploaded onboarding files, prevent duplicate vendor re-runs, and stream verification via SSE."""
    clean_vendor_id = vendor_id.strip()
    if not clean_vendor_id or not legal_name.strip():
        raise HTTPException(status_code=400, detail="vendor_id and legal_name are required.")

    try:
        existing_ticket = db_client.get_latest_ticket_for_vendor(clean_vendor_id)
        if existing_ticket:
            messages = db_client.get_chat_messages(existing_ticket["id"])
            audit_logs = db_client.get_audit_logs(existing_ticket["id"])
            return JSONResponse(
                status_code=200,
                content={
                    "vendor_id": clean_vendor_id,
                    "already_verified": True,
                    "ticket": existing_ticket,
                    "messages": messages,
                    "chat_messages": messages,
                    "audit_logs": audit_logs,
                },
            )
    except ConfigurationError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc

    files = {
        "tax_cert": await _read_and_validate_file(tax_cert, "tax_cert"),
        "bank_proof": await _read_and_validate_file(bank_proof, "bank_proof"),
        "compliance_doc": await _read_and_validate_file(compliance_doc, "compliance_doc"),
    }

    submitted_data = {
        "legal_name": legal_name.strip(),
        "country": country.strip(),
        "tax_id": tax_id.strip(),
        "bank_account": bank_account.strip(),
        "bank_code": bank_code.strip(),
        "contact_email": contact_email.strip(),
    }

    initial_state = {
        "mode": "submit",
        "vendor_id": clean_vendor_id,
        "submitted_data": submitted_data,
        "files": files,
    }
    return _stream_langgraph_sse(initial_state)


@app.post("/api/vendor/clarify")
async def clarify_vendor_onboarding(
    ticket_id: str = Form(...),
    vendor_id: str = Form(...),
    field_updates: str = Form("{}"),
    explanation: str = Form(""),
    skip: bool = Form(False),
    tax_cert: Optional[UploadFile] = File(None),
    bank_proof: Optional[UploadFile] = File(None),
    compliance_doc: Optional[UploadFile] = File(None),
) -> StreamingResponse:
    """Resume a pending clarification round with updated fields, re-uploaded files, or skip flag."""
    try:
        parsed_fields = json.loads(field_updates) if field_updates else {}
        if not isinstance(parsed_fields, dict):
            raise ValueError("field_updates must be a JSON object")
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=f"Invalid field_updates JSON: {exc}") from exc

    files: dict[str, dict[str, Any]] = {}
    if tax_cert is not None and tax_cert.filename:
        files["tax_cert"] = await _read_and_validate_file(tax_cert, "tax_cert")
    if bank_proof is not None and bank_proof.filename:
        files["bank_proof"] = await _read_and_validate_file(bank_proof, "bank_proof")
    if compliance_doc is not None and compliance_doc.filename:
        files["compliance_doc"] = await _read_and_validate_file(compliance_doc, "compliance_doc")

    initial_state = {
        "mode": "clarify",
        "ticket_id": ticket_id.strip(),
        "vendor_id": vendor_id.strip(),
        "files": files,
        "clarification_payload": {
            "field_updates": parsed_fields,
            "explanation": explanation.strip(),
            "skip": bool(skip),
        },
    }
    return _stream_langgraph_sse(initial_state)


@app.get("/api/tickets")
async def list_tickets(
    status: Optional[str] = Query(None),
    risk_level: Optional[str] = Query(None),
) -> dict[str, Any]:
    """List verification tickets for the Reviewer Dashboard with optional status and risk filters."""
    try:
        tickets = db_client.list_tickets(status=status, risk_level=risk_level)
        return {"tickets": tickets}
    except ConfigurationError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Failed to list tickets: {exc}") from exc


@app.get("/api/tickets/{ticket_id}")
async def get_ticket_detail(ticket_id: str) -> dict[str, Any]:
    """Fetch a single ticket along with its chat messages, audit logs, and dispatched outbox emails."""
    try:
        ticket = db_client.get_ticket(ticket_id)
        if not ticket:
            raise HTTPException(status_code=404, detail=f"Ticket '{ticket_id}' not found.")
        chat_messages = db_client.get_chat_messages(ticket_id)
        audit_logs = db_client.get_audit_logs(ticket_id)
        sent_emails = db_client.list_sent_emails(ticket_id)
        return {
            "ticket": ticket,
            "chat_messages": chat_messages,
            "audit_logs": audit_logs,
            "sent_emails": sent_emails,
        }
    except HTTPException:
        raise
    except ConfigurationError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Failed to fetch ticket: {exc}") from exc


@app.post("/api/tickets/{ticket_id}/override")
async def override_ticket_status(ticket_id: str, req: OverrideRequest) -> dict[str, Any]:
    """Apply a human reviewer APPROVED/REJECTED override with a mandatory audit reason."""
    reason = req.override_reason.strip()
    if len(reason) < 3:
        raise HTTPException(
            status_code=400,
            detail="A mandatory override_reason (at least 3 characters) is required.",
        )

    try:
        ticket = db_client.get_ticket(ticket_id)
        if not ticket:
            raise HTTPException(status_code=404, detail=f"Ticket '{ticket_id}' not found.")

        previous_status = ticket["status"]
        updated = db_client.update_ticket(
            ticket_id,
            {
                "status": req.new_status,
            },
        )
        audit_entry = db_client.add_audit_log(
            ticket_id=ticket_id,
            actor="human_reviewer",
            action="override",
            details={
                "previous_status": previous_status,
                "new_status": req.new_status,
            },
            override_reason=reason,
        )
        db_client.add_chat_message(
            ticket_id=ticket_id,
            sender="agent",
            message_type="ticket_card",
            content={
                "ticket_id": ticket_id,
                "ticket_code": updated["ticket_code"],
                "status": req.new_status,
                "risk_level": updated["risk_level"],
                "summary": f"Human Compliance Reviewer updated status from {previous_status} to {req.new_status}: {reason}",
                "vendor_email_draft": updated.get("vendor_email_draft", ""),
                "override_reason": reason,
            },
        )
        return {
            "ticket": updated,
            "audit_log": audit_entry,
        }
    except HTTPException:
        raise
    except ConfigurationError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Override failed: {exc}") from exc


@app.delete("/api/tickets/{ticket_id}")
async def delete_ticket(ticket_id: str) -> dict[str, Any]:
    """Permanently delete a ticket and its cascaded child records from Supabase."""
    try:
        deleted = db_client.delete_ticket(ticket_id)
        if not deleted:
            raise HTTPException(status_code=404, detail=f"Ticket '{ticket_id}' not found.")
        return {"deleted": True, "ticket_id": ticket_id}
    except HTTPException:
        raise
    except ConfigurationError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Failed to delete ticket: {exc}") from exc


@app.get("/api/tickets/{ticket_id}/documents/{doc_slot}")
async def preview_ticket_document(ticket_id: str, doc_slot: str) -> Response:
    """Stream an uploaded PDF or image from Supabase Storage inline for modal review."""
    if doc_slot not in {"tax_cert", "bank_proof", "compliance_doc"}:
        raise HTTPException(status_code=400, detail=f"Invalid document slot '{doc_slot}'.")

    try:
        submitted_data: dict[str, Any] = {}
        ticket = db_client.get_ticket(ticket_id)
        if ticket:
            submitted_data = ticket.get("submitted_data") or {}
        else:
            sess = get_onboarding_session(ticket_id)
            if not sess:
                raise HTTPException(status_code=404, detail=f"Ticket '{ticket_id}' not found.")
            submitted_data = sess.get("submitted_data") or {}

        uploaded_files = submitted_data.get("uploaded_files") or {}
        storage_path = uploaded_files.get(doc_slot)
        if not storage_path:
            raise HTTPException(
                status_code=404,
                detail=f"No uploaded file found for slot '{doc_slot}' on ticket '{ticket_id}'.",
            )

        file_bytes, mime_type, filename = db_client.download_document(storage_path)
        return Response(
            content=file_bytes,
            media_type=mime_type,
            headers={"Content-Disposition": f'inline; filename="{filename}"'},
        )
    except HTTPException:
        raise
    except ConfigurationError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Failed to load document: {exc}") from exc


@app.get("/api/mock/gst/{tax_id}")
async def mock_gst_registry_lookup(tax_id: str) -> JSONResponse:
    """Internal mock GST registry adapter querying gst_registry_mock (200 if found, 404 otherwise)."""
    try:
        record = db_client.get_mock_gst_record(tax_id)
        if not record:
            return JSONResponse(status_code=404, content={"found": False})
        return JSONResponse(status_code=200, content={"found": True, **record})
    except ConfigurationError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Mock GST lookup failed: {exc}") from exc


@app.get("/api/mock/bank/{bank_code}")
async def mock_bank_registry_lookup(bank_code: str) -> JSONResponse:
    """Internal mock Bank/IFSC registry adapter querying bank_registry_mock (200 if found, 404 otherwise)."""
    try:
        record = db_client.get_mock_bank_record(bank_code)
        if not record:
            return JSONResponse(status_code=404, content={"found": False})
        return JSONResponse(status_code=200, content={"found": True, **record})
    except ConfigurationError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Mock Bank lookup failed: {exc}") from exc


@app.get("/api/emails")
async def list_emails(ticket_id: Optional[str] = Query(None)) -> dict[str, Any]:
    """Return simulated outbox emails ordered newest-first, optionally filtered by ticket_id."""
    try:
        emails = db_client.list_sent_emails(ticket_id=ticket_id)
        return {"emails": emails}
    except ConfigurationError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Failed to list sent emails: {exc}") from exc


@app.post("/api/tickets/{ticket_id}/resend-email")
async def resend_ticket_email(
    ticket_id: str,
    req: Optional[ResendEmailRequest] = None,
) -> dict[str, Any]:
    """Allow a human reviewer to edit and re-dispatch a simulated vendor notification email."""
    try:
        ticket = db_client.get_ticket(ticket_id)
        if not ticket:
            raise HTTPException(status_code=404, detail=f"Ticket '{ticket_id}' not found.")

        payload = req or ResendEmailRequest()
        submitted = ticket.get("submitted_data") or {}
        recipient = (
            (payload.recipient_email or "").strip()
            or (submitted.get("contact_email") or "").strip()
            or "vendor-noreply@example.com"
        )

        status_to_type = {
            "PENDING": "ACTION_REQUIRED",
            "REJECTED": "REJECTION_NOTICE",
            "APPROVED": "APPROVAL_CONFIRMATION",
        }
        email_type = payload.email_type or status_to_type.get(
            ticket.get("status", ""), "ACTION_REQUIRED"
        )

        default_subject = f"Vendor Onboarding Update — {ticket['ticket_code']}"
        draft_subject, draft_body = split_email_subject_body(
            ticket.get("vendor_email_draft") or "",
            default_subject,
        )
        subject = (payload.subject or "").strip() or draft_subject
        body = (payload.body or "").strip() or draft_body

        if not body:
            raise HTTPException(
                status_code=400,
                detail="Email body cannot be empty when resending.",
            )

        record = send_dummy_email(
            ticket_id=ticket_id,
            ticket_code=ticket["ticket_code"],
            recipient_email=recipient,
            subject=subject,
            body=body,
            email_type=email_type,
            db=db_client,
            actor="human_reviewer",
        )
        return {"email": record, "ticket_id": ticket_id}
    except HTTPException:
        raise
    except ConfigurationError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Failed to resend email: {exc}") from exc


@app.post("/api/tickets/{ticket_id}/ask")
async def ask_ticket_question(ticket_id: str, req: AskTicketRequest) -> dict[str, Any]:
    """Answer a vendor's read-only post-verification question using Gemini and persist the Q&A turn."""
    clean_question = req.question.strip()
    if not clean_question:
        raise HTTPException(status_code=400, detail="Question cannot be empty.")

    try:
        ticket = db_client.get_ticket(ticket_id)
        if not ticket:
            raise HTTPException(status_code=404, detail=f"Ticket '{ticket_id}' not found.")

        recent_messages = db_client.get_chat_messages(ticket_id)[-8:]
        reply = await asyncio.to_thread(
            answer_ticket_question,
            ticket,
            recent_messages,
            clean_question,
        )

        db_client.add_chat_message(
            ticket_id=ticket_id,
            sender="vendor",
            message_type="text",
            content={"text": clean_question},
        )
        db_client.add_chat_message(
            ticket_id=ticket_id,
            sender="agent",
            message_type="text",
            content={"text": reply},
        )
        return {"reply": reply}
    except HTTPException:
        raise
    except ConfigurationError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Failed to answer question: {exc}") from exc


@app.get("/api/tickets/{ticket_id}/audit-certificate")
async def download_audit_certificate(ticket_id: str) -> StreamingResponse:
    """Generate and stream a downloadable SOC 2 / ISO Audit Certificate PDF for a ticket."""
    try:
        pdf_buf, ticket_code = await asyncio.to_thread(
            generate_audit_certificate_pdf,
            ticket_id,
            db_client,
        )
        safe_code = "".join(ch if ch.isalnum() or ch in ("-", "_") else "_" for ch in ticket_code)
        return StreamingResponse(
            pdf_buf,
            media_type="application/pdf",
            headers={
                "Content-Disposition": f"attachment; filename=audit-certificate-{safe_code}.pdf"
            },
        )
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ConfigurationError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(
            status_code=500, detail=f"Failed to generate audit certificate: {exc}"
        ) from exc
