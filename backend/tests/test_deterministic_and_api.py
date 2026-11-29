import asyncio
import json
import sys
from datetime import date, timedelta
from pathlib import Path
from unittest.mock import patch

import httpx

BACKEND_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND_DIR))

from agent import run_verification_workflow  # noqa: E402
import main as main_module  # noqa: E402
from db import IN_MEMORY_SESSIONS  # noqa: E402
from tools import (  # noqa: E402
    _circuit_breaker_trips,
    call_gemini_with_retry,
    check_document_expiry,
    check_duplicates_watchlist,
    compute_gstin_mod36_check_char,
    parse_and_classify_doc,
    validate_jurisdiction_format,
    verify_bank_registry,
    verify_gst_registry,
    verify_stamp_signature,
)


class FakeDB:
    def __init__(self):
        self.tickets = {}
        self.messages = []
        self.audit_logs = []
        self.doc_cache = {}
        self.storage = {}
        self.gst_mock = {
            "29AABCN4821K1Z9": {
                "tax_id": "29AABCN4821K1Z9",
                "legal_name": "NovaGrid Systems Pvt Ltd",
                "trade_name": "NovaGrid Systems Pvt Ltd",
                "status": "ACTIVE",
                "state": "Karnataka",
            },
            "29AAACC5519R1Z8": {
                "tax_id": "29AAACC5519R1Z8",
                "legal_name": "CloudSpark Technologies Pvt Ltd",
                "trade_name": "CloudSpark",
                "status": "ACTIVE",
                "state": "Karnataka",
            },
            "27AAACC0000C1Z1": {
                "tax_id": "27AAACC0000C1Z1",
                "legal_name": "Defunct Shell Enterprises Pvt Ltd",
                "trade_name": "Defunct Shell",
                "status": "CANCELLED",
                "state": "Maharashtra",
            },
        }
        self.bank_mock = {
            "HDFC0001234": {
                "bank_code": "HDFC0001234",
                "bank_name": "HDFC Bank Ltd",
                "branch": "Bellandur, Bengaluru",
                "account_number": "50200048192034",
                "verified_holder_name": "NovaGrid Systems Pvt Ltd",
                "status": "ACTIVE",
            },
            "KKBK0000421": {
                "bank_code": "KKBK0000421",
                "bank_name": "Kotak Mahindra Bank",
                "branch": "Indiranagar, Bengaluru",
                "account_number": "771829304857",
                "verified_holder_name": "CloudSpark",
                "status": "ACTIVE",
            },
            "SBIN0004512": {
                "bank_code": "SBIN0004512",
                "bank_name": "State Bank of India",
                "branch": "Kothrud, Pune",
                "account_number": "309184756201",
                "verified_holder_name": "Rohan Verma",
                "status": "ACTIVE",
            },
        }

    def get_mock_gst_record(self, tax_id):
        return self.gst_mock.get((tax_id or "").strip().upper())

    def get_mock_bank_record(self, bank_code):
        return self.bank_mock.get((bank_code or "").strip().upper())

    def add_sent_email(
        self,
        ticket_id,
        ticket_code,
        recipient_email,
        subject,
        body,
        email_type,
        delivery_status="SIMULATED_SENT",
    ):
        if not hasattr(self, "sent_emails"):
            self.sent_emails = []
        row = {
            "id": f"email-{len(self.sent_emails) + 1}",
            "ticket_id": ticket_id,
            "ticket_code": ticket_code,
            "recipient_email": recipient_email,
            "subject": subject,
            "body": body,
            "email_type": email_type,
            "delivery_status": delivery_status,
            "sent_at": "2026-11-29T10:00:00Z",
        }
        self.sent_emails.insert(0, row)
        return row

    def list_sent_emails(self, ticket_id=None):
        emails = getattr(self, "sent_emails", [])
        if ticket_id:
            return [e for e in emails if e["ticket_id"] == ticket_id]
        return list(emails)

    def is_configured(self):
        return True

    def get_cached_parsed_doc(self, file_hash):
        return self.doc_cache.get(file_hash)

    def save_cached_parsed_doc(self, file_hash, doc_type, extracted_data, model_used):
        self.doc_cache[file_hash] = {
            "file_hash": file_hash,
            "doc_type": doc_type,
            "extracted_data": extracted_data,
            "model_used": model_used,
        }

    def create_ticket(
        self,
        vendor_id,
        submitted_data,
        status="IN_PROGRESS",
        risk_level="LOW",
        extracted_data=None,
        agent_reasoning="",
        vendor_email_draft="",
        clarification_round=0,
    ):
        tid = f"ticket-{len(self.tickets) + 1}"
        row = {
            "id": tid,
            "ticket_code": f"VND-2026-{len(self.tickets) + 1:04d}",
            "vendor_id": vendor_id,
            "status": status,
            "risk_level": risk_level,
            "submitted_data": submitted_data,
            "extracted_data": extracted_data or {},
            "agent_reasoning": agent_reasoning,
            "vendor_email_draft": vendor_email_draft,
            "clarification_round": clarification_round,
            "created_at": "2026-11-28T10:00:00Z",
        }
        self.tickets[tid] = row
        return row

    def get_finalized_ticket_for_vendor(self, vendor_id):
        for row in reversed(list(self.tickets.values())):
            if row["vendor_id"] == vendor_id and row["status"] in ("APPROVED", "REJECTED"):
                return row
        return None

    def get_latest_ticket_for_vendor(self, vendor_id):
        for row in reversed(list(self.tickets.values())):
            if row["vendor_id"] == vendor_id:
                return row
        return None

    def get_latest_pending_ticket(self, vendor_id):
        for row in reversed(list(self.tickets.values())):
            if row["vendor_id"] == vendor_id and row["status"] == "PENDING":
                return row
        return None

    def get_ticket(self, ticket_id):
        return self.tickets.get(ticket_id)

    def update_ticket(self, ticket_id, updates):
        self.tickets[ticket_id].update(updates)
        return self.tickets[ticket_id]

    def delete_ticket(self, ticket_id):
        if ticket_id in self.tickets:
            del self.tickets[ticket_id]
            return True
        return False

    def list_tickets(self, status=None, risk_level=None):
        rows = list(self.tickets.values())
        if status and status != "ALL":
            rows = [r for r in rows if r["status"] == status]
        if risk_level and risk_level != "ALL":
            rows = [r for r in rows if r["risk_level"] == risk_level]
        return rows

    def upload_document(self, vendor_id, ticket_id, doc_slot, filename, file_bytes, content_type):
        path = f"vendor-docs/{vendor_id}/{ticket_id}/{doc_slot}_{filename}"
        self.storage[path] = (file_bytes, content_type or "application/pdf", filename)
        return path

    def download_document(self, storage_path):
        return self.storage[storage_path]

    def add_chat_message(self, ticket_id, sender, message_type, content):
        entry = {
            "id": f"msg-{len(self.messages) + 1}",
            "ticket_id": ticket_id,
            "sender": sender,
            "message_type": message_type,
            "content": content,
            "created_at": "2026-11-28T10:01:00Z",
        }
        self.messages.append(entry)
        return entry

    def get_chat_messages(self, ticket_id):
        return [m for m in self.messages if m["ticket_id"] == ticket_id]

    def add_audit_log(self, ticket_id, actor, action, details, override_reason=None):
        entry = {
            "id": f"log-{len(self.audit_logs) + 1}",
            "ticket_id": ticket_id,
            "actor": actor,
            "action": action,
            "details": details,
            "override_reason": override_reason,
            "created_at": "2026-11-28T10:01:00Z",
        }
        self.audit_logs.append(entry)
        return entry

    def get_audit_logs(self, ticket_id):
        return [l for l in self.audit_logs if l["ticket_id"] == ticket_id]

    def query_watchlist(self, entity_name: str, tax_id: str, bank_account: str):
        if tax_id.upper() == "29AAACB1234F1Z5":
            return [
                {
                    "entity_name": "Blackstone Shell Trading Pvt Ltd",
                    "tax_id": "29AAACB1234F1Z5",
                    "reason": "OFAC Match",
                    "matched_on": ["tax_id"],
                }
            ]
        return []

    def query_duplicate_tickets(
        self, tax_id: str, bank_account: str, exclude_ticket_id=None, exclude_vendor_id=None
    ):
        if bank_account == "999988887777" and exclude_vendor_id != "VND-OTHER":
            return [
                {
                    "ticket_id": "t-prev",
                    "ticket_code": "VND-2026-0001",
                    "vendor_id": "VND-OTHER",
                    "status": "APPROVED",
                    "matched_on": ["bank_account"],
                }
            ]
        return []


def _dummy_files():
    return {
        "tax_cert": {"filename": "tax.pdf", "mime_type": "application/pdf", "bytes": b"%PDF-1.4"},
        "bank_proof": {"filename": "bank.pdf", "mime_type": "application/pdf", "bytes": b"%PDF-1.4"},
        "compliance_doc": {"filename": "iso.pdf", "mime_type": "application/pdf", "bytes": b"%PDF-1.4"},
    }


def _fake_parse_valid(_bytes, _mime, expected):
    future_exp = (date.today() + timedelta(days=365)).isoformat()
    if expected == "tax_cert":
        return {
            "classified_type": "tax_cert",
            "expected_type": "tax_cert",
            "matches_expected_type": True,
            "entity_name": "NovaGrid Systems Pvt Ltd",
            "tax_id": "29AABCN4821K1Z9",
            "confidence": 0.99,
            "notes": "GST cert",
        }
    if expected == "bank_proof":
        return {
            "classified_type": "bank_proof",
            "expected_type": "bank_proof",
            "matches_expected_type": True,
            "account_holder_name": "NovaGrid Systems Pvt Ltd",
            "account_number": "50200048192034",
            "bank_code": "HDFC0001234",
            "confidence": 0.98,
            "notes": "Cancelled cheque",
        }
    return {
        "classified_type": "compliance_doc",
        "expected_type": "compliance_doc",
        "matches_expected_type": True,
        "entity_name": "NovaGrid Systems Pvt Ltd",
        "expiry_date": future_exp,
        "confidence": 0.97,
        "notes": "ISO 27001",
    }


def _fake_parse_batch(doc_files, db=None):
    return {slot: _fake_parse_valid(b"", "", slot) for slot in doc_files}


def _fake_parse_cloudspark(_bytes, _mime, expected, db=None):
    future_exp = (date.today() + timedelta(days=365)).isoformat()
    if expected == "tax_cert":
        return {
            "classified_type": "tax_cert",
            "expected_type": "tax_cert",
            "matches_expected_type": True,
            "entity_name": "CloudSpark Technologies Pvt Ltd",
            "tax_id": "29AAACC5519R1Z8",
            "confidence": 0.99,
            "notes": "GST cert",
        }
    if expected == "bank_proof":
        return {
            "classified_type": "bank_proof",
            "expected_type": "bank_proof",
            "matches_expected_type": True,
            "account_holder_name": "CloudSpark",
            "account_number": "771829304857",
            "bank_code": "KKBK0000421",
            "confidence": 0.98,
            "notes": "Cancelled cheque",
        }
    return {
        "classified_type": "compliance_doc",
        "expected_type": "compliance_doc",
        "matches_expected_type": True,
        "entity_name": "CloudSpark Technologies Pvt Ltd",
        "expiry_date": future_exp,
        "confidence": 0.97,
        "notes": "ISO 27001",
    }


def _fake_parse_batch_cloudspark(doc_files, db=None):
    return {slot: _fake_parse_cloudspark(b"", "", slot) for slot in doc_files}


def test_validate_jurisdiction_india():
    ok = validate_jurisdiction_format("India", "29AABCN4821K1Z9", "HDFC0001234")
    assert ok["passed"] is True
    assert ok["tax_id_valid"] is True
    assert ok["bank_code_valid"] is True

    bad = validate_jurisdiction_format("India", "12-3456789", "ICIC000")
    assert bad["passed"] is False
    assert bad["tax_id_valid"] is False
    assert bad["bank_code_valid"] is False
    assert set(bad["invalid_fields"]) == {"tax_id", "bank_code"}


def test_validate_jurisdiction_us():
    ok = validate_jurisdiction_format("US", "12-3456789", "021000021")
    assert ok["passed"] is True

    bad = validate_jurisdiction_format("US", "29AABCN4821K1Z9", "12345")
    assert bad["passed"] is False
    assert bad["tax_id_valid"] is False
    assert bad["bank_code_valid"] is False


def test_check_document_expiry():
    future = (date.today() + timedelta(days=90)).isoformat()
    ok = check_document_expiry(future)
    assert ok["passed"] is True
    assert ok["status"] == "valid"
    assert ok["days_overdue"] == 0

    past = (date.today() - timedelta(days=185)).isoformat()
    exp = check_document_expiry(past)
    assert exp["passed"] is False
    assert exp["status"] == "expired"
    assert exp["days_overdue"] == 185

    missing = check_document_expiry(None)
    assert missing["passed"] is False
    assert missing["status"] == "missing"


def test_check_duplicates_watchlist():
    fake_db = FakeDB()
    clean = check_duplicates_watchlist("NovaGrid", "29AABCN4821K1Z9", "50200048192034", db=fake_db)
    assert clean["passed"] is True
    assert clean["flagged"] is False

    wl = check_duplicates_watchlist("Blackstone", "29AAACB1234F1Z5", "111", db=fake_db)
    assert wl["passed"] is False
    assert wl["watchlist_hit"] is True

    dup = check_duplicates_watchlist("Other Corp", "29AABCN4821K1Z9", "999988887777", db=fake_db)
    assert dup["passed"] is False
    assert dup["duplicate_hit"] is True


def test_gemini_retry_on_503():
    _circuit_breaker_trips.clear()

    class FakeModels:
        def __init__(self, fail_models):
            self.calls = 0
            self.fail_models = fail_models
            self.models_seen = []
            self.primary_calls = 0

        def generate_content(self, model, contents, config):
            self.calls += 1
            self.models_seen.append(model)
            if model == "gemini-3.5-flash-lite":
                self.primary_calls += 1
                if self.fail_models.get("daily_quota"):
                    raise RuntimeError("429 RESOURCE_EXHAUSTED. GenerateRequestsPerDay")
                if self.primary_calls <= self.fail_models.get("primary", 0):
                    raise RuntimeError("503 UNAVAILABLE.")
            elif model in self.fail_models.get("fail_fallbacks", set()) or self.fail_models.get("fallback", False):
                raise RuntimeError("429 RESOURCE_EXHAUSTED.")
            return {"ok": True, "model": model}

    class FakeClient:
        def __init__(self, fail_models):
            self.models = FakeModels(fail_models)

    sleep_delays = []
    with patch("tools.time.sleep", side_effect=lambda d: sleep_delays.append(d)):
        _circuit_breaker_trips.clear()
        c1 = FakeClient({"primary": 1})
        res = call_gemini_with_retry(c1, "gemini-3.5-flash-lite", ["hi"], None, max_retries=1)
        assert res == {"ok": True, "model": "gemini-3.5-flash-lite"}
        assert sleep_delays == [1.0]

        _circuit_breaker_trips.clear()
        sleep_delays.clear()
        c2 = FakeClient({"primary": 10, "fallback": False})
        res_fb = call_gemini_with_retry(
            c2, "gemini-3.5-flash-lite", ["hi"], None, max_retries=1, fallback_model="gemini-3.6-flash"
        )
        assert res_fb == {"ok": True, "model": "gemini-3.6-flash"}
        assert sleep_delays == [1.0]

        sleep_delays.clear()
        c_sub = FakeClient({"primary": 10, "fallback": False})
        res_cb = call_gemini_with_retry(
            c_sub, "gemini-3.5-flash-lite", ["hi2"], None, max_retries=1, fallback_model="gemini-3.6-flash"
        )
        assert res_cb == {"ok": True, "model": "gemini-3.6-flash"}
        assert sleep_delays == []

        _circuit_breaker_trips.clear()
        sleep_delays.clear()
        c_daily = FakeClient({"daily_quota": True, "fallback": False})
        res_daily = call_gemini_with_retry(
            c_daily, "gemini-3.5-flash-lite", ["hi"], None, max_retries=1, fallback_model="gemini-3.6-flash"
        )
        assert res_daily == {"ok": True, "model": "gemini-3.6-flash"}
        assert sleep_delays == []
    _circuit_breaker_trips.clear()


def test_document_parsing_cache():
    fake_db = FakeDB()
    calls = {"count": 0}

    class FakeResp:
        def __init__(self, payload):
            self.parsed = None
            self.text = json.dumps(payload)

    def fake_call_gemini(*args, **kwargs):
        calls["count"] += 1
        return FakeResp(
            {
                "classified_type": "tax_cert",
                "expected_type": "tax_cert",
                "matches_expected_type": True,
                "entity_name": "NovaGrid Systems Pvt Ltd",
                "tax_id": "29AABCN4821K1Z9",
                "confidence": 0.99,
                "notes": "GST cert",
            }
        )

    with (
        patch.dict("os.environ", {"GEMINI_API_KEY": "test-key"}),
        patch("tools.call_gemini_with_retry", side_effect=fake_call_gemini),
    ):
        r1 = parse_and_classify_doc(b"%PDF-same-bytes", "application/pdf", "tax_cert", db=fake_db)
        assert r1["cache_hit"] is False
        assert calls["count"] == 1

        # Second call with identical bytes must hit SHA-256 cache without calling Gemini
        r2 = parse_and_classify_doc(b"%PDF-same-bytes", "application/pdf", "tax_cert", db=fake_db)
        assert r2["cache_hit"] is True
        assert r2["entity_name"] == "NovaGrid Systems Pvt Ltd"
        assert calls["count"] == 1


async def test_mock_registry_3_state_tools():
    fake_db = FakeDB()

    # 1. GSTIN: Valid Mod-36 + State + PAN (Sandbox fallback)
    g_math = verify_gst_registry(
        "29AABCN4821K1ZA",
        entity_name="NovaGrid Systems Pvt Ltd",
        state_address="Bengaluru, Karnataka",
        db=fake_db,
    )
    assert g_math["status"] == "PASS"
    assert g_math["passed"] is True
    assert g_math["metadata"]["checksum_valid"] is True
    assert g_math["metadata"]["state_code"] == "29"
    assert g_math["metadata"]["state_name"] == "Karnataka"
    assert g_math["metadata"]["pan_char"] == "C"

    # 2. GSTIN: Invalid Mod-36 checksum -> FAIL (INVALID_GSTIN_CHECKSUM)
    g_bad_ck = verify_gst_registry("29AABCN4821K1Z8", db=fake_db)
    assert g_bad_ck["status"] == "FAIL"
    assert g_bad_ck["issue_type"] == "INVALID_GSTIN_CHECKSUM"

    # 3. GSTIN: State mismatch -> FAIL (JURISDICTION_STATE_MISMATCH)
    g_state_bad = verify_gst_registry(
        "29AABCN4821K1ZA",
        entity_name="NovaGrid Systems Pvt Ltd",
        state_address="Mumbai, Maharashtra",
        db=fake_db,
    )
    assert g_state_bad["status"] == "FAIL"
    assert g_state_bad["issue_type"] == "JURISDICTION_STATE_MISMATCH"

    # 4. GSTIN: PAN entity type mismatch -> FAIL (ENTITY_TYPE_MISMATCH)
    pan_p_gstin = "29AABPN4821K1Z" + compute_gstin_mod36_check_char("29AABPN4821K1Z")
    g_pan_bad = verify_gst_registry(
        pan_p_gstin,
        entity_name="Acme Systems Private Limited",
        db=fake_db,
    )
    assert g_pan_bad["status"] == "FAIL"
    assert g_pan_bad["issue_type"] == "ENTITY_TYPE_MISMATCH"

    # 5. GSTIN: Pre-seeded ACTIVE & CANCELLED
    g_pass = verify_gst_registry("29AABCN4821K1Z9", db=fake_db)
    assert g_pass["status"] == "PASS"
    assert g_pass["passed"] is True

    g_fail = verify_gst_registry("27AAACC0000C1Z1", db=fake_db)
    assert g_fail["status"] == "FAIL"
    assert g_fail["issue_type"] == "CANCELLED_GSTIN"

    # 6. Bank IFSC: Live Razorpay 200 OK (matching vs conflicting bank_name)
    class FakeRazorpayResp:
        def __init__(self, status_code, payload=None):
            self.status_code = status_code
            self._payload = payload or {}

        def json(self):
            return self._payload

    async def fake_get_200(self, url, **kwargs):
        return FakeRazorpayResp(
            200,
            {
                "BANK": "HDFC Bank",
                "BRANCH": "Bellandur",
                "CITY": "Bengaluru",
                "STATE": "Karnataka",
            },
        )

    with patch.object(httpx.AsyncClient, "get", new=fake_get_200):
        b_live_ok = await verify_bank_registry(
            "HDFC0001234",
            bank_name="HDFC Bank Ltd",
            account_holder_name="NovaGrid Systems Pvt Ltd",
            db=fake_db,
        )
        assert b_live_ok["status"] == "PASS"
        assert b_live_ok["metadata"]["live_verified"] is True
        assert b_live_ok["metadata"]["branch"] == "Bellandur"

        b_live_mismatch = await verify_bank_registry(
            "HDFC0001234",
            bank_name="ICICI Bank",
            account_holder_name="NovaGrid Systems Pvt Ltd",
            db=fake_db,
        )
        assert b_live_mismatch["status"] == "FAIL"
        assert b_live_mismatch["issue_type"] == "BANK_NAME_MISMATCH"

    # 7. Bank IFSC: 404 / timeout fallback -> mock registry & unlisted SKIPPED
    async def fake_get_404(self, url, **kwargs):
        return FakeRazorpayResp(404)

    with patch.object(httpx.AsyncClient, "get", new=fake_get_404):
        b_fail = await verify_bank_registry(
            "SBIN0004512", account_holder_name="Apex Tech Solutions Pvt Ltd", db=fake_db
        )
        assert b_fail["status"] == "FAIL"
        assert b_fail["passed"] is False

        b_skip = await verify_bank_registry(
            "UNKN0009999", account_holder_name="Custom Vendor", db=fake_db
        )
        assert b_skip["status"] == "SKIPPED"
        assert b_skip["flag_type"] == "INFO"
        assert b_skip["passed"] is True


def test_verify_stamp_signature_3_states():
    sub = {"legal_name": "NovaGrid Systems Pvt Ltd"}

    # 1. Valid stamp & signature -> PASS
    ok = verify_stamp_signature(
        {
            "bank_proof": {
                "matches_expected_type": True,
                "account_holder_name": "NovaGrid Systems Pvt Ltd",
                "visual_authenticity": {
                    "has_signature": True,
                    "has_stamp_or_seal": True,
                    "stamp_text": "VERIFIED NOVAGRID SYSTEMS PVT LTD",
                    "signatory_name": "Authorised Signatory",
                    "authenticity_notes": "Circular stamp and signature detected",
                },
            },
            "compliance_doc": {
                "matches_expected_type": True,
                "entity_name": "NovaGrid Systems Pvt Ltd",
                "visual_authenticity": {
                    "has_signature": True,
                    "has_stamp_or_seal": True,
                    "stamp_text": "NOVAGRID SYSTEMS PVT LTD",
                    "signatory_name": "Compliance Lead",
                    "authenticity_notes": "Seal and signature present",
                },
            },
        },
        sub,
    )
    assert ok["status"] == "PASS"
    assert ok["passed"] is True

    # 2. Missing both stamp and signature -> MISSING_STAMP_SIGNATURE (fixable)
    unsigned = verify_stamp_signature(
        {
            "bank_proof": {
                "matches_expected_type": True,
                "account_holder_name": "NovaGrid Systems Pvt Ltd",
                "visual_authenticity": {
                    "has_signature": False,
                    "has_stamp_or_seal": False,
                    "stamp_text": None,
                    "signatory_name": None,
                    "authenticity_notes": "Signature & stamp block is blank",
                },
            }
        },
        sub,
    )
    assert unsigned["status"] == "FAIL"
    assert unsigned["passed"] is False
    assert unsigned["issue_type"] == "MISSING_STAMP_SIGNATURE"
    assert unsigned["missing_slots"] == ["bank_proof"]

    # 3. Stamp contradicts legal name -> STAMP_MISMATCH
    mismatch = verify_stamp_signature(
        {
            "bank_proof": {
                "matches_expected_type": True,
                "account_holder_name": "NovaGrid Systems Pvt Ltd",
                "visual_authenticity": {
                    "has_signature": True,
                    "has_stamp_or_seal": True,
                    "stamp_text": "OMEGA LOGISTICS ENTERPRISES",
                    "signatory_name": "John Doe",
                    "authenticity_notes": "Stamp belongs to different entity",
                },
            }
        },
        sub,
    )
    assert mismatch["status"] == "FAIL"
    assert mismatch["passed"] is False
    assert mismatch["issue_type"] == "STAMP_MISMATCH"


async def test_langgraph_all_scenarios():
    fake_db = FakeDB()

    # 1. Happy Path -> APPROVED (LOW)
    events = []

    async def cap(ev, data):
        events.append((ev, data))

    with (
        patch("agent.parse_and_classify_doc", side_effect=_fake_parse_valid),
        patch("agent.parse_and_classify_batch_docs", side_effect=_fake_parse_batch),
        patch(
            "agent.cross_verify_fields",
            return_value={
                "overall_classification": "EXACT_MATCH",
                "comparisons": [],
                "summary": "All fields match.",
            },
        ),
        patch("agent.draft_vendor_email", return_value="Subject: Approved\n\nWelcome!"),
    ):
        res = await run_verification_workflow(
            {
                "mode": "submit",
                "vendor_id": "VND-NOVAGRID-01",
                "submitted_data": {
                    "legal_name": "NovaGrid Systems Pvt Ltd",
                    "country": "India",
                    "tax_id": "29AABCN4821K1Z9",
                    "bank_account": "50200048192034",
                    "bank_code": "HDFC0001234",
                },
                "files": _dummy_files(),
            },
            emit=cap,
            db=fake_db,
        )
        assert res["routing_outcome"] == "APPROVED"
        assert res["risk_level"] == "LOW"
        assert any(e[0] == "ticket_generated" for e in events)
        assert len(fake_db.audit_logs) >= 7

    # 2. Hard Conflict (Beneficiary Fraud) -> REJECTED (HIGH), NO clarification loop
    events_fraud = []

    async def cap_fraud(ev, data):
        events_fraud.append((ev, data))

    with (
        patch("agent.parse_and_classify_doc", side_effect=_fake_parse_valid),
        patch("agent.parse_and_classify_batch_docs", side_effect=_fake_parse_batch),
        patch(
            "agent.cross_verify_fields",
            return_value={
                "overall_classification": "HARD_CONFLICT",
                "comparisons": [
                    {
                        "field": "account_holder_name",
                        "submitted_value": "Apex Tech Solutions Pvt Ltd",
                        "extracted_value": "Rohan Verma",
                        "classification": "HARD_CONFLICT",
                        "reason": "Corporate entity vs personal savings account.",
                    }
                ],
                "summary": "Beneficiary mismatch.",
            },
        ),
        patch("agent.draft_vendor_email", return_value="Subject: Rejected\n\nRejected."),
    ):
        res = await run_verification_workflow(
            {
                "mode": "submit",
                "vendor_id": "VND-APEXTECH-02",
                "submitted_data": {
                    "legal_name": "Apex Tech Solutions Pvt Ltd",
                    "country": "India",
                    "tax_id": "27AAACA7712M1Z4",
                    "bank_account": "309184756201",
                    "bank_code": "SBIN0004512",
                },
                "files": _dummy_files(),
            },
            emit=cap_fraud,
            db=fake_db,
        )
        assert res["routing_outcome"] == "REJECTED"
        assert res["risk_level"] == "HIGH"
        assert not any(e[0] == "clarification_needed" for e in events_fraud)

    # 3. Watchlist Hit -> REJECTED (HIGH), NO clarification loop
    events_wl = []

    async def cap_wl(ev, data):
        events_wl.append((ev, data))

    with (
        patch("agent.parse_and_classify_doc", side_effect=_fake_parse_valid),
        patch("agent.parse_and_classify_batch_docs", side_effect=_fake_parse_batch),
        patch(
            "agent.cross_verify_fields",
            return_value={
                "overall_classification": "EXACT_MATCH",
                "comparisons": [],
                "summary": "Match.",
            },
        ),
        patch("agent.draft_vendor_email", return_value="Subject: Rejected\n\nSanctions match."),
    ):
        res = await run_verification_workflow(
            {
                "mode": "submit",
                "vendor_id": "VND-BLACKSTONE",
                "submitted_data": {
                    "legal_name": "Blackstone Shell Trading Pvt Ltd",
                    "country": "India",
                    "tax_id": "29AAACB1234F1Z5",
                    "bank_account": "998877665544",
                    "bank_code": "HDFC0001234",
                },
                "files": _dummy_files(),
            },
            emit=cap_wl,
            db=fake_db,
        )
        assert res["routing_outcome"] == "REJECTED"
        assert res["risk_level"] == "HIGH"
        assert not any(e[0] == "clarification_needed" for e in events_wl)

    # 4. Jurisdiction Conflict -> CLARIFY (edit_fields) -> Clarify Round 1 fixes -> APPROVED
    events_jur = []

    async def cap_jur(ev, data):
        events_jur.append((ev, data))

    with (
        patch("agent.parse_and_classify_doc", side_effect=_fake_parse_valid),
        patch("agent.parse_and_classify_batch_docs", side_effect=_fake_parse_batch),
        patch(
            "agent.cross_verify_fields",
            return_value={
                "overall_classification": "EXACT_MATCH",
                "comparisons": [],
                "summary": "Entity matches.",
            },
        ),
        patch("agent.draft_vendor_email", return_value="Subject: Approved\n\nFixed!"),
    ):
        res1 = await run_verification_workflow(
            {
                "mode": "submit",
                "vendor_id": "VND-VERVE-03",
                "submitted_data": {
                    "legal_name": "Verve Industrial Components Pvt Ltd",
                    "country": "India",
                    "tax_id": "12-3456789",
                    "bank_account": "918020045128901",
                    "bank_code": "ICIC000",
                },
                "files": _dummy_files(),
            },
            emit=cap_jur,
            db=fake_db,
        )
        assert res1["routing_outcome"] == "CLARIFY"
        assert res1["fix_widget"]["widget_type"] == "edit_fields"
        tid = res1.get("session_id") or res1.get("ticket_id")

        # Resume with valid GSTIN & IFSC; verify only affected tools run (no parse_* re-runs)
        events_jur2 = []

        async def cap_jur2(ev, data):
            events_jur2.append((ev, data))

        res2 = await run_verification_workflow(
            {
                "mode": "clarify",
                "ticket_id": tid,
                "vendor_id": "VND-VERVE-03",
                "files": {},
                "clarification_payload": {
                    "field_updates": {
                        "tax_id": "33AAACV9102D1ZT",
                        "bank_code": "ICIC0000842",
                    },
                    "explanation": "",
                    "skip": False,
                },
            },
            emit=cap_jur2,
            db=fake_db,
        )
        assert res2["routing_outcome"] == "APPROVED"
        started_tools = [d["tool"] for ev, d in events_jur2 if ev == "tool_start"]
        assert "parse_tax_cert" not in started_tools
        assert "validate_jurisdiction_format" in started_tools

    # 5. Wrong/Expired Doc -> CLARIFY (reupload) -> Skip ("I don't have this right now") -> PENDING (MEDIUM)
    def fake_parse_wrong_comp(b, m, expected):
        if expected == "compliance_doc":
            return {
                "classified_type": "unrelated",
                "expected_type": "compliance_doc",
                "matches_expected_type": False,
                "confidence": 0.95,
                "notes": "Marketing brochure",
            }
        return _fake_parse_valid(b, m, expected)

    def fake_parse_wrong_comp_batch(doc_files, db=None):
        return {slot: fake_parse_wrong_comp(b"", "", slot) for slot in doc_files}

    events_exp = []

    async def cap_exp(ev, data):
        events_exp.append((ev, data))

    with (
        patch("agent.parse_and_classify_doc", side_effect=fake_parse_wrong_comp),
        patch("agent.parse_and_classify_batch_docs", side_effect=fake_parse_wrong_comp_batch),
        patch(
            "agent.cross_verify_fields",
            return_value={
                "overall_classification": "EXACT_MATCH",
                "comparisons": [],
                "summary": "Tax/bank match.",
            },
        ),
        patch("agent.draft_vendor_email", return_value="Subject: Action Required\n\nPlease send ISO cert."),
    ):
        res_w = await run_verification_workflow(
            {
                "mode": "submit",
                "vendor_id": "VND-KINETIX-04",
                "submitted_data": {
                    "legal_name": "Kinetix Freight Services Pvt Ltd",
                    "country": "India",
                    "tax_id": "07AAACK6391P1ZX",
                    "bank_account": "604918273645",
                    "bank_code": "UTIB0000391",
                },
                "files": _dummy_files(),
            },
            emit=cap_exp,
            db=fake_db,
        )
        assert res_w["routing_outcome"] == "CLARIFY"
        assert res_w["fix_widget"]["widget_type"] == "reupload"
        assert res_w["fix_widget"]["target_slot"] == "compliance_doc"

        res_skip = await run_verification_workflow(
            {
                "mode": "clarify",
                "ticket_id": res_w.get("session_id") or res_w.get("ticket_id"),
                "vendor_id": "VND-KINETIX-04",
                "files": {},
                "clarification_payload": {"field_updates": {}, "explanation": "", "skip": True},
            },
            emit=cap_exp,
            db=fake_db,
        )
        assert res_skip["routing_outcome"] == "PENDING"
        assert res_skip["risk_level"] == "MEDIUM"

    # 6. DBA Soft Variation -> CLARIFY (explain_dba) -> Explanation -> PENDING (LOW risk)
    events_dba = []

    async def cap_dba(ev, data):
        events_dba.append((ev, data))

    with (
        patch("agent.parse_and_classify_doc", side_effect=_fake_parse_cloudspark),
        patch("agent.parse_and_classify_batch_docs", side_effect=_fake_parse_batch_cloudspark),
        patch(
            "agent.cross_verify_fields",
            return_value={
                "overall_classification": "SOFT_VARIATION",
                "comparisons": [
                    {
                        "field": "legal_name",
                        "submitted_value": "CloudSpark",
                        "extracted_value": "CloudSpark Technologies Pvt Ltd",
                        "classification": "SOFT_VARIATION",
                        "reason": "Trade name / DBA variation.",
                    }
                ],
                "summary": "DBA variation detected.",
            },
        ),
        patch("agent.draft_vendor_email", return_value="Subject: Pending Review\n\nUnder review."),
    ):
        res_dba1 = await run_verification_workflow(
            {
                "mode": "submit",
                "vendor_id": "VND-CLOUDSPARK-05",
                "submitted_data": {
                    "legal_name": "CloudSpark",
                    "country": "India",
                    "tax_id": "29AAACC5519R1Z8",
                    "bank_account": "771829304857",
                    "bank_code": "KKBK0000421",
                },
                "files": _dummy_files(),
            },
            emit=cap_dba,
            db=fake_db,
        )
        assert res_dba1["routing_outcome"] == "CLARIFY"
        assert res_dba1["fix_widget"]["widget_type"] == "explain_dba"

        res_dba2 = await run_verification_workflow(
            {
                "mode": "clarify",
                "ticket_id": res_dba1.get("session_id") or res_dba1.get("ticket_id"),
                "vendor_id": "VND-CLOUDSPARK-05",
                "files": {},
                "clarification_payload": {
                    "field_updates": {},
                    "explanation": "CloudSpark is our registered trade name.",
                    "skip": False,
                },
            },
            emit=cap_dba,
            db=fake_db,
        )
        assert res_dba2["routing_outcome"] == "PENDING"
        assert res_dba2["risk_level"] == "LOW"

    # 7. 2-round clarification cap -> unresolved after 2 rounds -> PENDING (MEDIUM)
    events_cap = []

    async def cap_2rnd(ev, data):
        events_cap.append((ev, data))

    with (
        patch("agent.parse_and_classify_doc", side_effect=_fake_parse_valid),
        patch("agent.parse_and_classify_batch_docs", side_effect=_fake_parse_batch),
        patch(
            "agent.cross_verify_fields",
            return_value={
                "overall_classification": "EXACT_MATCH",
                "comparisons": [],
                "summary": "Match.",
            },
        ),
        patch("agent.draft_vendor_email", return_value="Subject: Pending\n\nStill invalid format."),
    ):
        r0 = await run_verification_workflow(
            {
                "mode": "submit",
                "vendor_id": "VND-CAP-06",
                "submitted_data": {
                    "legal_name": "Verve Industrial Components Pvt Ltd",
                    "country": "India",
                    "tax_id": "BAD1",
                    "bank_account": "918020045128901",
                    "bank_code": "BADIFSC",
                },
                "files": _dummy_files(),
            },
            emit=cap_2rnd,
            db=fake_db,
        )
        assert r0["routing_outcome"] == "CLARIFY"
        tid_cap = r0.get("session_id") or r0.get("ticket_id")

        # Round 1 still invalid -> still CLARIFY
        r1 = await run_verification_workflow(
            {
                "mode": "clarify",
                "ticket_id": tid_cap,
                "vendor_id": "VND-CAP-06",
                "files": {},
                "clarification_payload": {
                    "field_updates": {"tax_id": "BAD2", "bank_code": "BADIFSC2"},
                    "explanation": "",
                    "skip": False,
                },
            },
            emit=cap_2rnd,
            db=fake_db,
        )
        assert r1["routing_outcome"] == "CLARIFY"

        # Round 2 still invalid -> hits 2-round cap -> PENDING (MEDIUM)
        r2 = await run_verification_workflow(
            {
                "mode": "clarify",
                "ticket_id": tid_cap,
                "vendor_id": "VND-CAP-06",
                "files": {},
                "clarification_payload": {
                    "field_updates": {"tax_id": "BAD3", "bank_code": "BADIFSC3"},
                    "explanation": "",
                    "skip": False,
                },
            },
            emit=cap_2rnd,
            db=fake_db,
        )
        assert r2["routing_outcome"] == "PENDING"
        assert r2["risk_level"] == "MEDIUM"

    # 8. Custom vendor not in mock registries -> SKIPPED (INFO) -> APPROVED (LOW) with info_flags
    events_custom = []

    async def cap_custom(ev, data):
        events_custom.append((ev, data))

    with (
        patch("agent.parse_and_classify_doc", side_effect=_fake_parse_valid),
        patch("agent.parse_and_classify_batch_docs", side_effect=_fake_parse_batch),
        patch(
            "agent.cross_verify_fields",
            return_value={
                "overall_classification": "EXACT_MATCH",
                "comparisons": [],
                "summary": "All fields match.",
            },
        ),
        patch("agent.draft_vendor_email", return_value="Subject: Approved\n\nWelcome!"),
    ):
        res_custom = await run_verification_workflow(
            {
                "mode": "submit",
                "vendor_id": "VND-CUSTOM-08",
                "submitted_data": {
                    "legal_name": "Custom Sandbox Vendor Pvt Ltd",
                    "country": "India",
                    "tax_id": "29AABCN4821K1ZA",
                    "bank_account": "50200099999999",
                    "bank_code": "UTIB0009999",
                },
                "files": _dummy_files(),
            },
            emit=cap_custom,
            db=fake_db,
        )
        assert res_custom["routing_outcome"] == "APPROVED"
        assert res_custom["risk_level"] == "LOW"
        custom_ticket = fake_db.get_ticket(res_custom["ticket_id"])
        info_flags = (custom_ticket.get("extracted_data") or {}).get("_info_flags") or []
        assert len(info_flags) == 2
        assert any("sandbox" in f["message"].lower() for f in info_flags)
        assert any(
            ev == "tool_result" and data.get("status") == "skipped"
            for ev, data in events_custom
        )


async def test_fastapi_endpoints_with_asgi():
    fake_db = FakeDB()
    with (
        patch.object(main_module, "db_client", fake_db),
        patch("agent.db_client", fake_db),
        patch.dict("os.environ", {"GEMINI_API_KEY": "test-key-for-asgi"}),
        patch("agent.parse_and_classify_doc", side_effect=_fake_parse_cloudspark),
        patch("agent.parse_and_classify_batch_docs", side_effect=_fake_parse_batch_cloudspark),
        patch(
            "agent.cross_verify_fields",
            return_value={
                "overall_classification": "SOFT_VARIATION",
                "comparisons": [
                    {
                        "field": "legal_name",
                        "submitted_value": "CloudSpark",
                        "extracted_value": "CloudSpark Technologies Pvt Ltd",
                        "classification": "SOFT_VARIATION",
                        "reason": "DBA variation.",
                    }
                ],
                "summary": "DBA soft variation.",
            },
        ),
        patch("agent.draft_vendor_email", return_value="Subject: Pending\n\nReviewing."),
    ):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=main_module.app), base_url="http://test"
        ) as client:
            # 1. Health
            h = await client.get("/health")
            assert h.status_code == 200
            assert h.json()["status"] == "ok"

            # 1b. Mock Registry Endpoints (200 found, 404 not found)
            gst_ok = await client.get("/api/mock/gst/29AABCN4821K1Z9")
            assert gst_ok.status_code == 200
            assert gst_ok.json()["found"] is True
            assert gst_ok.json()["status"] == "ACTIVE"

            gst_404 = await client.get("/api/mock/gst/99UNKNOWN00001Z9")
            assert gst_404.status_code == 404
            assert gst_404.json()["found"] is False

            bank_ok = await client.get("/api/mock/bank/HDFC0001234")
            assert bank_ok.status_code == 200
            assert bank_ok.json()["found"] is True

            bank_404 = await client.get("/api/mock/bank/UNKN0009999")
            assert bank_404.status_code == 404
            assert bank_404.json()["found"] is False

            # 2. New vendor session
            s1 = await client.post("/api/vendor/session", json={"vendor_id": "VND-API-01"})
            assert s1.status_code == 200
            assert s1.json()["resumed"] is False

            # 3. Invalid MIME type rejected (400)
            bad_sub = await client.post(
                "/api/vendor/submit",
                data={
                    "vendor_id": "VND-API-01",
                    "legal_name": "CloudSpark",
                    "country": "India",
                    "tax_id": "29AAACC5519R1Z8",
                    "bank_account": "771829304857",
                    "bank_code": "KKBK0000421",
                },
                files={
                    "tax_cert": ("tax.exe", b"MZ", "application/x-msdownload"),
                    "bank_proof": ("bank.pdf", b"%PDF", "application/pdf"),
                    "compliance_doc": ("iso.pdf", b"%PDF", "application/pdf"),
                },
            )
            assert bad_sub.status_code == 400

            # 4. Valid SSE submit -> clarification_needed
            sub = await client.post(
                "/api/vendor/submit",
                data={
                    "vendor_id": "VND-API-01",
                    "legal_name": "CloudSpark",
                    "country": "India",
                    "tax_id": "29AAACC5519R1Z8",
                    "bank_account": "771829304857",
                    "bank_code": "KKBK0000421",
                },
                files={
                    "tax_cert": ("tax.pdf", b"%PDF", "application/pdf"),
                    "bank_proof": ("bank.pdf", b"%PDF", "application/pdf"),
                    "compliance_doc": ("iso.pdf", b"%PDF", "application/pdf"),
                },
            )
            assert sub.status_code == 200
            assert "event: clarification_needed" in sub.text

            # 5. Resume session now finds in-memory PENDING clarification session (no DB ticket yet!)
            assert len(fake_db.tickets) == 0, "Deferred ticket creation: no DB ticket before finalization"
            s2 = await client.post("/api/vendor/session", json={"vendor_id": "VND-API-01"})
            assert s2.status_code == 200
            assert s2.json()["resumed"] is True
            session_or_tid = s2.json()["ticket"]["id"]

            # 6. Clarify endpoint with invalid JSON -> 400
            bad_cl = await client.post(
                "/api/vendor/clarify",
                data={"ticket_id": session_or_tid, "vendor_id": "VND-API-01", "field_updates": "{not-json"},
            )
            assert bad_cl.status_code == 400

            # 7. Clarify endpoint skip=true -> SSE ticket_generated (PENDING) & persists DB ticket
            cl = await client.post(
                "/api/vendor/clarify",
                data={"ticket_id": session_or_tid, "vendor_id": "VND-API-01", "skip": "true"},
            )
            assert cl.status_code == 200
            assert "event: ticket_generated" in cl.text

            # 8. List & filter tickets (now persisted!)
            lst = await client.get("/api/tickets?status=PENDING&risk_level=LOW")
            assert lst.status_code == 200
            assert len(lst.json()["tickets"]) == 1
            tid = lst.json()["tickets"][0]["id"]

            # 9. Get ticket detail
            det = await client.get(f"/api/tickets/{tid}")
            assert det.status_code == 200
            assert len(det.json()["chat_messages"]) >= 2
            assert len(det.json()["audit_logs"]) >= 7

            # 10. Override requires mandatory reason (>=3 non-whitespace chars)
            bad_ov_short = await client.post(
                f"/api/tickets/{tid}/override",
                json={"new_status": "APPROVED", "override_reason": "ok"},
            )
            assert bad_ov_short.status_code == 422

            bad_ov_blank = await client.post(
                f"/api/tickets/{tid}/override",
                json={"new_status": "APPROVED", "override_reason": "   "},
            )
            assert bad_ov_blank.status_code == 400

            ov = await client.post(
                f"/api/tickets/{tid}/override",
                json={
                    "new_status": "APPROVED",
                    "override_reason": "Verified CloudSpark DBA on GST certificate.",
                },
            )
            assert ov.status_code == 200
            assert ov.json()["ticket"]["status"] == "APPROVED"
            assert ov.json()["audit_log"]["actor"] == "human_reviewer"
            assert ov.json()["audit_log"]["action"] == "override"

            # 10b. Re-verifying completed vendor_id returns already_verified=true without running workflow
            s_done = await client.post("/api/vendor/session", json={"vendor_id": "VND-API-01"})
            assert s_done.status_code == 200
            assert s_done.json()["already_verified"] is True
            assert s_done.json()["ticket"]["id"] == tid

            sub_done = await client.post(
                "/api/vendor/submit",
                data={
                    "vendor_id": "VND-API-01",
                    "legal_name": "CloudSpark",
                    "country": "India",
                    "tax_id": "29AAACC5519R1Z8",
                    "bank_account": "771829304857",
                    "bank_code": "KKBK0000421",
                },
                files={
                    "tax_cert": ("tax.pdf", b"%PDF", "application/pdf"),
                    "bank_proof": ("bank.pdf", b"%PDF", "application/pdf"),
                    "compliance_doc": ("iso.pdf", b"%PDF", "application/pdf"),
                },
            )
            assert sub_done.status_code == 200
            assert sub_done.json()["already_verified"] is True
            assert sub_done.json()["ticket"]["id"] == tid

            # 10c. Document preview endpoint returns uploaded PDF bytes
            doc_res = await client.get(f"/api/tickets/{tid}/documents/tax_cert")
            assert doc_res.status_code == 200
            assert doc_res.headers["content-type"].startswith("application/pdf")
            assert doc_res.content == b"%PDF"

            bad_slot = await client.get(f"/api/tickets/{tid}/documents/unknown_slot")
            assert bad_slot.status_code == 400

            # 10c2. Simulated Outbox & Resend Email endpoints
            outbox_all = await client.get("/api/emails")
            assert outbox_all.status_code == 200
            assert len(outbox_all.json()["emails"]) >= 1

            outbox_filtered = await client.get(f"/api/emails?ticket_id={tid}")
            assert outbox_filtered.status_code == 200
            assert len(outbox_filtered.json()["emails"]) == 1
            assert outbox_filtered.json()["emails"][0]["delivery_status"] == "SIMULATED_SENT"
            assert outbox_filtered.json()["emails"][0]["email_type"] == "ACTION_REQUIRED"

            resend_res = await client.post(
                f"/api/tickets/{tid}/resend-email",
                json={
                    "recipient_email": "ops@cloudspark.io",
                    "subject": "Updated Notice: CloudSpark",
                    "body": "Please confirm your DBA document.",
                },
            )
            assert resend_res.status_code == 200
            assert resend_res.json()["email"]["recipient_email"] == "ops@cloudspark.io"
            assert resend_res.json()["email"]["subject"] == "Updated Notice: CloudSpark"

            outbox_after = await client.get(f"/api/emails?ticket_id={tid}")
            assert len(outbox_after.json()["emails"]) == 2

            # 10c3. Post-Verification Q&A endpoint
            with patch.object(
                main_module,
                "answer_ticket_question",
                return_value="Your ticket was approved after all checks passed.",
            ):
                ask_res = await client.post(
                    f"/api/tickets/{tid}/ask",
                    json={"question": "What happens next?"},
                )
            assert ask_res.status_code == 200
            assert ask_res.json()["reply"] == "Your ticket was approved after all checks passed."

            msgs_after_ask = fake_db.get_chat_messages(tid)
            assert any(
                m["sender"] == "vendor" and m["content"].get("text") == "What happens next?"
                for m in msgs_after_ask
            )
            assert any(
                m["sender"] == "agent"
                and m["content"].get("text") == "Your ticket was approved after all checks passed."
                for m in msgs_after_ask
            )

            ask_404 = await client.post(
                "/api/tickets/non-existent-id/ask",
                json={"question": "Hello?"},
            )
            assert ask_404.status_code == 404

            # 10c4. Audit Certificate PDF endpoint
            cert_res = await client.get(f"/api/tickets/{tid}/audit-certificate")
            assert cert_res.status_code == 200
            assert cert_res.headers["content-type"].startswith("application/pdf")
            assert "audit-certificate-" in cert_res.headers.get("content-disposition", "")
            assert cert_res.content.startswith(b"%PDF-")

            cert_404 = await client.get("/api/tickets/non-existent-id/audit-certificate")
            assert cert_404.status_code == 404

            # 10d. Delete ticket endpoint removes ticket from reviewer DB
            del_res = await client.delete(f"/api/tickets/{tid}")
            assert del_res.status_code == 200
            assert del_res.json()["deleted"] is True

            get_deleted = await client.get(f"/api/tickets/{tid}")
            assert get_deleted.status_code == 404

            del_again = await client.delete(f"/api/tickets/{tid}")
            assert del_again.status_code == 404

    # 11. Graceful error handling when GEMINI_API_KEY is missing on /api/vendor/submit
    with (
        patch.object(main_module, "db_client", fake_db),
        patch.dict("os.environ", {"GEMINI_API_KEY": ""}),
    ):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=main_module.app), base_url="http://test"
        ) as client:
            err_sub = await client.post(
                "/api/vendor/submit",
                data={
                    "vendor_id": "VND-NOKEY",
                    "legal_name": "NovaGrid Systems Pvt Ltd",
                    "country": "India",
                    "tax_id": "29AABCN4821K1Z9",
                    "bank_account": "50200048192034",
                    "bank_code": "HDFC0001234",
                },
                files={
                    "tax_cert": ("tax.pdf", b"%PDF", "application/pdf"),
                    "bank_proof": ("bank.pdf", b"%PDF", "application/pdf"),
                    "compliance_doc": ("iso.pdf", b"%PDF", "application/pdf"),
                },
            )
            assert err_sub.status_code == 200
            assert "event: error" in err_sub.text
            assert "CONFIG_ERROR" in err_sub.text


async def run_all_async():
    await test_mock_registry_3_state_tools()
    await test_langgraph_all_scenarios()
    await test_fastapi_endpoints_with_asgi()


if __name__ == "__main__":
    IN_MEMORY_SESSIONS.clear()
    test_validate_jurisdiction_india()
    test_validate_jurisdiction_us()
    test_check_document_expiry()
    test_check_duplicates_watchlist()
    test_gemini_retry_on_503()
    test_document_parsing_cache()
    test_verify_stamp_signature_3_states()
    asyncio.run(run_all_async())
    print("ALL BACKEND TESTS PASSED")
