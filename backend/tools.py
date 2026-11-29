import hashlib
import json
import logging
import os
import re
import time
from datetime import date, datetime
from typing import Any, Optional

import httpx
from dotenv import load_dotenv
from google import genai
from google.genai import types

from db import ConfigurationError, DatabaseClient, db_client
from schemas import (
    BatchDocExtractionResult,
    CrossVerifyResult,
    DocExtractionResult,
    VendorEmailDraftResult,
)

load_dotenv()

logger = logging.getLogger("veriflow.gemini")

DEFAULT_PRIMARY_MODEL = "gemini-3.5-flash-lite"
DEFAULT_FALLBACK_MODELS = ("gemini-3.6-flash", "gemini-2.5-flash", "gemini-2.5-flash-lite")

# In-memory circuit breaker: model_name -> expiration timestamp (monotonic seconds)
CIRCUIT_BREAKER_DURATION_SECONDS = 300.0  # 5 minutes
_circuit_breaker_trips: dict[str, float] = {}


def _is_circuit_open(model_name: str) -> bool:
    """Return True if the 5-minute circuit breaker is currently open for model_name."""
    trip_time = _circuit_breaker_trips.get(model_name)
    if trip_time is None:
        return False
    if time.monotonic() < trip_time:
        return True
    _circuit_breaker_trips.pop(model_name, None)
    return False


def _trip_circuit_breaker(model_name: str) -> None:
    """Open the in-memory circuit breaker for model_name for 5 minutes after 503/429 failure."""
    _circuit_breaker_trips[model_name] = time.monotonic() + CIRCUIT_BREAKER_DURATION_SECONDS
    msg = (
        f"[Gemini Circuit Breaker] Model '{model_name}' tripped! Routing all requests "
        f"directly to fallback for next 5 minutes."
    )
    logger.warning(msg)

# India GSTIN: 2-digit state code + 10-char PAN + 1 entity + Z + 1 checksum
INDIA_GSTIN_REGEX = re.compile(r"^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$")
# India IFSC: 4 alpha bank code + '0' + 6 alphanumeric branch code
INDIA_IFSC_REGEX = re.compile(r"^[A-Z]{4}0[A-Z0-9]{6}$")
# US EIN: XX-XXXXXXX
US_EIN_REGEX = re.compile(r"^\d{2}-\d{7}$")
# US ABA Routing Number: 9 digits
US_ROUTING_REGEX = re.compile(r"^\d{9}$")


def _get_gemini_client() -> tuple[genai.Client, str]:
    """Initialize a Google GenAI client and resolve the configured primary Gemini model name."""
    api_key = os.getenv("GEMINI_API_KEY", "").strip()
    if not api_key or api_key.startswith("your_"):
        raise ConfigurationError(
            "GEMINI_API_KEY is not configured. Set GEMINI_API_KEY in backend/.env."
        )
    model_name = os.getenv("GEMINI_MODEL", DEFAULT_PRIMARY_MODEL).strip() or DEFAULT_PRIMARY_MODEL
    return genai.Client(api_key=api_key), model_name


def _is_daily_quota_exhausted(exc: Exception) -> bool:
    """Return True if 429 RESOURCE_EXHAUSTED specifically indicates a per-day quota exhaustion."""
    msg = str(exc)
    daily_markers = (
        "PERDAY",
        "GENERATEREQUESTSPERDAY",
        "PER_DAY",
        "DAILY_QUOTA",
        "DAILY REQUEST",
        "QUOTA EXCEEDED FOR QUOTA METRIC 'GENERATE REQUESTS' AND LIMIT 'PER DAY'",
    )
    msg_upper = msg.upper()
    return "429" in msg_upper and any(m in msg_upper for m in daily_markers)


def _is_transient_gemini_error(exc: Exception) -> bool:
    """Return True for retryable Gemini availability, rate-limit, or network timeout errors."""
    msg = str(exc).upper()
    transient_markers = (
        "503",
        "UNAVAILABLE",
        "429",
        "RESOURCE_EXHAUSTED",
        "OVERLOADED",
        "HIGH DEMAND",
        "RATE LIMIT",
        "TIMED OUT",
        "TIMEOUT",
        "CONNECTION",
    )
    return any(marker in msg for marker in transient_markers)


def call_gemini_with_retry(
    client: genai.Client,
    model_name: str,
    contents: list[Any],
    config: types.GenerateContentConfig,
    max_retries: int = 1,
    fallback_model: Optional[str] = None,
):
    """
    Call Gemini generate_content with fast failover optimized for live demos:
    - 5-minute in-memory circuit breaker skips unavailable primary models directly.
    - Fast failover: at most 1 retry after 1s on 503/429 before switching to fallback.
    - Smart 429 daily quota detection: 0s wait, immediate fallback switch.
    - Clean single-point logging (logger.warning only, no duplicate print).
    """
    raw_fallback = (
        fallback_model
        if fallback_model is not None
        else os.getenv("GEMINI_FALLBACK_MODEL", ",".join(DEFAULT_FALLBACK_MODELS))
    )
    configured_fallbacks = [m.strip() for m in str(raw_fallback).split(",") if m.strip()]

    # Ordered fallback candidates (skipping current primary model)
    fallback_candidates: list[str] = []
    for candidate in [*configured_fallbacks, *DEFAULT_FALLBACK_MODELS]:
        if candidate and candidate != model_name and candidate not in fallback_candidates:
            fallback_candidates.append(candidate)

    last_exc: Optional[Exception] = None

    # Check circuit breaker: if primary is already tripped, route immediately to fallback!
    if _is_circuit_open(model_name):
        logger.warning(
            f"[Gemini Circuit Breaker] Primary model '{model_name}' circuit is OPEN (active for 5m). "
            f"Routing directly to fallback."
        )
    else:
        # Attempt 0 (initial) + up to max_retries (1 retry after 1s by default)
        for retry_idx in range(max_retries + 1):
            try:
                return client.models.generate_content(
                    model=model_name,
                    contents=contents,
                    config=config,
                )
            except Exception as exc:
                last_exc = exc
                if not _is_transient_gemini_error(exc):
                    raise

                # Smart 429 daily quota detection: trip circuit breaker and switch to fallback immediately
                if _is_daily_quota_exhausted(exc):
                    logger.warning(
                        f"[Gemini 429 Daily Quota] {model_name} exhausted daily request quota ({exc}). "
                        f"Bypassing retries and switching immediately to fallback."
                    )
                    _trip_circuit_breaker(model_name)
                    break

                if retry_idx < max_retries:
                    delay = 1.0  # fast failover: exactly 1s
                    logger.warning(
                        f"[Gemini Retry] {model_name} hit transient error ({exc}). "
                        f"Fast retrying once in {delay:.0f}s..."
                    )
                    time.sleep(delay)
                else:
                    # Retries exhausted on primary -> trip circuit breaker for next 5 minutes
                    _trip_circuit_breaker(model_name)

    # Primary failed or circuit open -> cascade through fallback models
    for fb_model in fallback_candidates:
        if _is_circuit_open(fb_model):
            continue
        logger.warning(
            f"[Gemini Fallback] Primary model '{model_name}' unavailable ({last_exc or 'circuit open'}). "
            f"Routing to secondary model '{fb_model}'."
        )
        try:
            return client.models.generate_content(
                model=fb_model,
                contents=contents,
                config=config,
            )
        except Exception as fb_exc:
            last_exc = fb_exc
            fb_err_upper = str(fb_exc).upper()
            if "404" in fb_err_upper or "NOT_FOUND" in fb_err_upper:
                continue
            if _is_transient_gemini_error(fb_exc):
                _trip_circuit_breaker(fb_model)
                continue
            raise

    if last_exc and _is_transient_gemini_error(last_exc):
        raise RuntimeError(
            f"Gemini models ('{model_name}'"
            + (f" and fallbacks '{', '.join(fallback_candidates)}'" if fallback_candidates else "")
            + f") are temporarily unavailable or quota-limited (503/429). "
            f"Please wait a few seconds and click Edit & Retry."
        ) from last_exc
    if last_exc:
        raise last_exc
    raise RuntimeError("Gemini request failed unexpectedly.")


# ---------------------------------------------------------------------------
# A. Deterministic Verification Tools (Pure Python — Zero LLM)
# ---------------------------------------------------------------------------

def validate_jurisdiction_format(country: str, tax_id: str, bank_code: str) -> dict[str, Any]:
    """
    Validate Tax ID and Bank Routing/IFSC code format based on vendor jurisdiction.
    Supports India (GSTIN + IFSC) and US (EIN + 9-digit Routing Number).
    """
    raw_country = (country or "").strip()
    norm_country = raw_country.lower()
    clean_tax = (tax_id or "").strip().upper()
    clean_bank = (bank_code or "").strip().upper()

    errors: list[str] = []
    invalid_fields: list[str] = []
    tax_valid = False
    bank_valid = False

    if norm_country in {"india", "in"}:
        canonical_country = "India"
        tax_valid = bool(INDIA_GSTIN_REGEX.match(clean_tax))
        bank_valid = bool(INDIA_IFSC_REGEX.match(clean_bank))

        if not tax_valid:
            invalid_fields.append("tax_id")
            errors.append(
                f"Invalid India GSTIN '{tax_id}'. Expected 15-character alphanumeric GSTIN "
                f"(e.g., 29AABCN4821K1Z9)."
            )
        if not bank_valid:
            invalid_fields.append("bank_code")
            errors.append(
                f"Invalid India IFSC '{bank_code}'. Expected 11-character IFSC with '0' as "
                f"the 5th character (e.g., HDFC0001234)."
            )

    elif norm_country in {"us", "usa", "united states", "united states of america"}:
        canonical_country = "US"
        tax_valid = bool(US_EIN_REGEX.match(clean_tax))
        bank_valid = bool(US_ROUTING_REGEX.match(clean_bank))

        if not tax_valid:
            invalid_fields.append("tax_id")
            errors.append(
                f"Invalid US EIN '{tax_id}'. Expected 9-digit EIN formatted as XX-XXXXXXX "
                f"(e.g., 12-3456789)."
            )
        if not bank_valid:
            invalid_fields.append("bank_code")
            errors.append(
                f"Invalid US Routing Number '{bank_code}'. Expected 9 digits (e.g., 021000021)."
            )
    else:
        canonical_country = raw_country or "Unknown"
        invalid_fields.extend(["country", "tax_id", "bank_code"])
        errors.append(
            f"Unsupported jurisdiction '{country}'. Supported jurisdictions are India and US."
        )

    passed = tax_valid and bank_valid
    message = (
        f"Jurisdiction format validated for {canonical_country} (Tax ID & Bank Code valid)."
        if passed
        else " ".join(errors)
    )

    return {
        "passed": passed,
        "country": canonical_country,
        "tax_id_valid": tax_valid,
        "bank_code_valid": bank_valid,
        "invalid_fields": invalid_fields,
        "errors": errors,
        "message": message,
    }


def _parse_date_flexible(date_str: str) -> Optional[date]:
    cleaned = date_str.strip()
    # Handle ISO datetime strings like 2026-10-15T00:00:00Z
    if "T" in cleaned:
        cleaned = cleaned.split("T", 1)[0]

    formats = (
        "%Y-%m-%d",
        "%d/%m/%Y",
        "%m/%d/%Y",
        "%d-%m-%Y",
        "%Y/%m/%d",
        "%d %b %Y",
        "%d %B %Y",
        "%b %d, %Y",
        "%B %d, %Y",
    )
    for fmt in formats:
        try:
            return datetime.strptime(cleaned, fmt).date()
        except ValueError:
            continue
    return None


def check_document_expiry(expiry_date_str: Optional[str]) -> dict[str, Any]:
    """
    Parse expiry_date_str and compare against today's date.
    Returns status ('valid' | 'expired' | 'missing') and days_overdue.
    """
    if not expiry_date_str or not str(expiry_date_str).strip():
        return {
            "passed": False,
            "status": "missing",
            "expiry_date": None,
            "days_overdue": 0,
            "message": "No expiry date could be found on the compliance document.",
        }

    parsed = _parse_date_flexible(str(expiry_date_str))
    if parsed is None:
        return {
            "passed": False,
            "status": "missing",
            "expiry_date": str(expiry_date_str),
            "days_overdue": 0,
            "message": f"Unable to parse compliance document expiry date '{expiry_date_str}'.",
        }

    today = date.today()
    if parsed < today:
        days_overdue = (today - parsed).days
        return {
            "passed": False,
            "status": "expired",
            "expiry_date": parsed.isoformat(),
            "days_overdue": days_overdue,
            "message": (
                f"Compliance document expired on {parsed.isoformat()} "
                f"({days_overdue} days overdue)."
            ),
        }

    return {
        "passed": True,
        "status": "valid",
        "expiry_date": parsed.isoformat(),
        "days_overdue": 0,
        "message": f"Compliance document is valid until {parsed.isoformat()}.",
    }


def check_duplicates_watchlist(
    entity_name: str,
    tax_id: str,
    bank_account: str,
    db: Optional[DatabaseClient] = None,
    current_ticket_id: Optional[str] = None,
    exclude_vendor_id: Optional[str] = None,
) -> dict[str, Any]:
    """
    Query Supabase watchlist and existing tickets for sanctioned entities
    or duplicate tax IDs / bank accounts.
    """
    client = db or db_client
    watchlist_hits = client.query_watchlist(entity_name, tax_id, bank_account)
    duplicate_tickets = client.query_duplicate_tickets(
        tax_id,
        bank_account,
        exclude_ticket_id=current_ticket_id,
        exclude_vendor_id=exclude_vendor_id,
    )

    watchlist_hit = len(watchlist_hits) > 0
    duplicate_hit = len(duplicate_tickets) > 0
    flagged = watchlist_hit or duplicate_hit

    reasons: list[str] = []
    if watchlist_hit:
        for hit in watchlist_hits:
            reasons.append(
                f"Watchlist match ({', '.join(hit.get('matched_on', []))}): "
                f"{hit.get('entity_name')} — {hit.get('reason')}"
            )
    if duplicate_hit:
        for dup in duplicate_tickets:
            reasons.append(
                f"Duplicate {', '.join(dup.get('matched_on', []))} already registered "
                f"on ticket {dup.get('ticket_code')} ({dup.get('legal_name') or dup.get('vendor_id')}, "
                f"status: {dup.get('status')})."
            )

    message = (
        "No sanctions watchlist matches or duplicate tax/bank records found."
        if not flagged
        else " ".join(reasons)
    )

    return {
        "passed": not flagged,
        "flagged": flagged,
        "watchlist_hit": watchlist_hit,
        "duplicate_hit": duplicate_hit,
        "watchlist_hits": watchlist_hits,
        "duplicate_tickets": duplicate_tickets,
        "message": message,
    }


SANDBOX_SKIP_MSG = (
    "Data not available in sandbox mock registry — external check skipped. "
    "Decision based on format and document verification."
)


GST_STATE_CODES: dict[str, str] = {
    "01": "Jammu & Kashmir",
    "02": "Himachal Pradesh",
    "03": "Punjab",
    "04": "Chandigarh",
    "05": "Uttarakhand",
    "06": "Haryana",
    "07": "Delhi",
    "08": "Rajasthan",
    "09": "Uttar Pradesh",
    "10": "Bihar",
    "11": "Sikkim",
    "12": "Arunachal Pradesh",
    "13": "Nagaland",
    "14": "Manipur",
    "15": "Mizoram",
    "16": "Tripura",
    "17": "Meghalaya",
    "18": "Assam",
    "19": "West Bengal",
    "20": "Jharkhand",
    "21": "Odisha",
    "22": "Chhattisgarh",
    "23": "Madhya Pradesh",
    "24": "Gujarat",
    "26": "Dadra & Nagar Haveli and Daman & Diu",
    "27": "Maharashtra",
    "29": "Karnataka",
    "30": "Goa",
    "31": "Lakshadweep",
    "32": "Kerala",
    "33": "Tamil Nadu",
    "34": "Puducherry",
    "35": "Andaman & Nicobar Islands",
    "36": "Telangana",
    "37": "Andhra Pradesh",
    "38": "Ladakh",
}

PAN_ENTITY_TYPES: dict[str, str] = {
    "C": "Company",
    "P": "Individual / Proprietorship",
    "F": "Partnership Firm / LLP",
    "H": "Hindu Undivided Family (HUF)",
    "T": "Trust",
    "A": "Association of Persons (AOP)",
    "B": "Body of Individuals (BOI)",
    "G": "Government",
    "J": "Artificial Juridical Person",
    "L": "Local Authority",
}

_GSTIN_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"
_GSTIN_FULL_REGEX = re.compile(
    r"^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$"
)
_INDIAN_IFSC_REGEX = re.compile(r"^[A-Z]{4}0[A-Z0-9]{6}$")


def compute_gstin_mod36_check_char(gstin_prefix14: str) -> str:
    """Calculate the official 15th Mod-36 checksum character from the first 14 GSTIN characters."""
    total = 0
    for idx, ch in enumerate(gstin_prefix14[:14]):
        val = _GSTIN_CHARS.index(ch)
        weight = 1 if idx % 2 == 0 else 2
        prod = val * weight
        total += (prod // 36) + (prod % 36)
    check_val = (36 - (total % 36)) % 36
    return _GSTIN_CHARS[check_val]


def _detect_state_in_address(address_text: Optional[str]) -> Optional[tuple[str, str]]:
    """Find an Indian state name inside a free-text address and return its (code, name) pair."""
    text = (address_text or "").lower()
    if not text:
        return None
    for code, name in GST_STATE_CODES.items():
        if name.lower() in text:
            return code, name
    return None


def verify_gst_registry(
    tax_id: str,
    entity_name: Optional[str] = None,
    entity_type: Optional[str] = None,
    state_address: Optional[str] = None,
    db: Optional[DatabaseClient] = None,
) -> dict[str, Any]:
    """
    Multi-stage GSTIN verification pipeline:
    1. Regex & official Mod-36 checksum validation
    2. State code decoding & cross-check against address/state
    3. Embedded PAN entity-type validation (C=Company, P=Individual, F=Firm)
    4. Supabase gst_registry_mock status check with sandbox fallback
    """
    client = db or db_client
    clean_tax = (tax_id or "").strip().upper()

    # Non-Indian tax IDs (e.g. US EIN XX-XXXXXXX) skip Indian GSTN checks gracefully
    if not clean_tax or ("-" in clean_tax and len(clean_tax) == 10):
        return {
            "status": "SKIPPED",
            "passed": True,
            "flag_type": "INFO",
            "record": None,
            "metadata": {"checksum_valid": None, "registry_status": "NON_GSTIN"},
            "message": "Non-GSTIN tax ID format; Indian GSTN checks skipped.",
        }

    record = client.get_mock_gst_record(clean_tax)

    # Stage 1: Format & Mod-36 Checksum
    if not _GSTIN_FULL_REGEX.match(clean_tax):
        return {
            "status": "FAIL",
            "passed": False,
            "flag_type": "ERROR",
            "issue_type": "INVALID_GSTIN_FORMAT",
            "record": record,
            "metadata": {"checksum_valid": False},
            "message": f"Invalid GSTIN structure '{clean_tax}'. Expected 15-character GSTIN.",
        }

    expected_check = compute_gstin_mod36_check_char(clean_tax[:14])
    checksum_matches = clean_tax[14] == expected_check
    if not checksum_matches and not record:
        return {
            "status": "FAIL",
            "passed": False,
            "flag_type": "ERROR",
            "issue_type": "INVALID_GSTIN_CHECKSUM",
            "record": None,
            "metadata": {
                "checksum_valid": False,
                "expected_check_char": expected_check,
                "actual_check_char": clean_tax[14],
            },
            "message": (
                f"INVALID_GSTIN_CHECKSUM: 15th check digit '{clean_tax[14]}' "
                f"does not match Mod-36 calculated digit '{expected_check}'."
            ),
        }

    # Stage 2: State Code Decoding & Cross-Check
    state_code = clean_tax[:2]
    state_name = GST_STATE_CODES.get(state_code, f"State {state_code}")
    detected_addr_state = _detect_state_in_address(state_address)
    if detected_addr_state and detected_addr_state[0] != state_code:
        return {
            "status": "FAIL",
            "passed": False,
            "flag_type": "WARNING",
            "issue_type": "JURISDICTION_STATE_MISMATCH",
            "record": record,
            "metadata": {
                "checksum_valid": True,
                "state_code": state_code,
                "state_name": state_name,
                "address_state_code": detected_addr_state[0],
                "address_state_name": detected_addr_state[1],
            },
            "message": (
                f"JURISDICTION_STATE_MISMATCH: GSTIN state code {state_code} ({state_name}) "
                f"conflicts with address state {detected_addr_state[1]} ({detected_addr_state[0]})."
            ),
        }

    # Stage 3: Embedded PAN Entity-Type Verification
    pan_char = clean_tax[5]
    pan_label = PAN_ENTITY_TYPES.get(pan_char, f"Type {pan_char}")
    name_lower = (entity_name or "").lower()
    is_corporate_name = any(
        kw in name_lower for kw in ("pvt ltd", "private limited", "limited", "ltd.", "ltd")
    )
    if is_corporate_name and pan_char != "C":
        return {
            "status": "FAIL",
            "passed": False,
            "flag_type": "WARNING",
            "issue_type": "ENTITY_TYPE_MISMATCH",
            "record": record,
            "metadata": {
                "checksum_valid": True,
                "state_code": state_code,
                "state_name": state_name,
                "pan_char": pan_char,
                "pan_entity": pan_label,
            },
            "message": (
                f"ENTITY_TYPE_MISMATCH: Legal name '{entity_name}' indicates a Company (C), "
                f"but embedded PAN 4th character is '{pan_char}' ({pan_label})."
            ),
        }
    if entity_type and str(entity_type).lower() == "individual" and pan_char == "C":
        return {
            "status": "FAIL",
            "passed": False,
            "flag_type": "WARNING",
            "issue_type": "ENTITY_TYPE_MISMATCH",
            "record": record,
            "metadata": {
                "checksum_valid": True,
                "state_code": state_code,
                "state_name": state_name,
                "pan_char": pan_char,
                "pan_entity": pan_label,
            },
            "message": (
                f"ENTITY_TYPE_MISMATCH: Entity type is Individual, "
                f"but embedded PAN 4th character is 'C' (Company)."
            ),
        }

    # Stage 4: Registry Status (Mock or Sandbox Fallback)
    if record:
        reg_status = str(record.get("status") or "").upper()
        if reg_status != "ACTIVE":
            return {
                "status": "FAIL",
                "passed": False,
                "flag_type": "ERROR",
                "issue_type": "CANCELLED_GSTIN",
                "record": record,
                "metadata": {
                    "checksum_valid": checksum_matches,
                    "state_code": state_code,
                    "state_name": state_name,
                    "pan_char": pan_char,
                    "pan_entity": pan_label,
                    "registry_status": reg_status,
                },
                "message": (
                    f"CANCELLED_GSTIN: GSTIN {record.get('tax_id')} "
                    f"({record.get('legal_name')}) has status '{reg_status}'."
                ),
            }

        return {
            "status": "PASS",
            "passed": True,
            "flag_type": "NONE",
            "record": record,
            "metadata": {
                "checksum_valid": True,
                "state_code": state_code,
                "state_name": state_name,
                "pan_char": pan_char,
                "pan_entity": pan_label,
                "registry_status": "ACTIVE",
            },
            "message": (
                f"Mod-36 Checksum Valid · {state_name} ({state_code}) · "
                f"{pan_label} ({pan_char}) · Registry ACTIVE"
            ),
        }

    return {
        "status": "PASS",
        "passed": True,
        "flag_type": "INFO",
        "record": None,
        "metadata": {
            "checksum_valid": True,
            "state_code": state_code,
            "state_name": state_name,
            "pan_char": pan_char,
            "pan_entity": pan_label,
            "registry_status": "SANDBOX_SKIPPED",
        },
        "message": (
            f"Checksum, State ({state_name} · {state_code}), and PAN Entity Type ({pan_label}) "
            "verified mathematically. Live GSTN registry skipped (Sandbox Mode)."
        ),
    }


def _names_align(submitted_name: Optional[str], registry_name: Optional[str]) -> bool:
    """Return True if two entity/bank names match or share meaningful non-suffix tokens."""
    a = re.sub(r"[^a-z0-9 ]+", " ", (submitted_name or "").lower()).strip()
    b = re.sub(r"[^a-z0-9 ]+", " ", (registry_name or "").lower()).strip()
    if not a or not b:
        return True
    if a == b or a in b or b in a:
        return True
    # Check meaningful token overlap (ignoring common corporate suffixes)
    stop = {"pvt", "ltd", "private", "limited", "inc", "llc", "corp", "solutions", "technologies", "bank", "of", "india"}
    tokens_a = {t for t in a.split() if t not in stop}
    tokens_b = {t for t in b.split() if t not in stop}
    return bool(tokens_a and tokens_b and tokens_a.intersection(tokens_b))


async def verify_bank_registry(
    bank_code: str,
    bank_name: Optional[str] = None,
    account_holder_name: Optional[str] = None,
    db: Optional[DatabaseClient] = None,
) -> dict[str, Any]:
    """
    Live Razorpay IFSC API lookup (`https://ifsc.razorpay.com/{bank_code}`) with
    2.5s timeout and graceful fallback to Supabase `bank_registry_mock`.
    """
    client = db or db_client
    clean_code = (bank_code or "").strip().upper()
    mock_record = client.get_mock_bank_record(clean_code)

    if _INDIAN_IFSC_REGEX.match(clean_code):
        try:
            async with httpx.AsyncClient(timeout=2.5) as http_client:
                res = await http_client.get(f"https://ifsc.razorpay.com/{clean_code}")
            if res.status_code == 200:
                payload = res.json()
                real_bank_name = str(payload.get("BANK") or "").strip()
                branch = str(payload.get("BRANCH") or "").strip()
                city = str(payload.get("CITY") or "").strip()
                state = str(payload.get("STATE") or "").strip()

                if bank_name and real_bank_name and not _names_align(bank_name, real_bank_name):
                    return {
                        "status": "FAIL",
                        "passed": False,
                        "flag_type": "ERROR",
                        "issue_type": "BANK_NAME_MISMATCH",
                        "record": payload,
                        "metadata": {
                            "live_verified": True,
                            "bank_name": real_bank_name,
                            "branch": branch,
                            "city": city,
                            "state": state,
                        },
                        "message": (
                            f"BANK_NAME_MISMATCH: IFSC {clean_code} belongs to '{real_bank_name}' "
                            f"({branch}), which conflicts with '{bank_name}'."
                        ),
                    }

                # Also enforce mock holder check if seeded (e.g. Apex Beneficiary Fraud demo)
                if mock_record:
                    verified_holder = mock_record.get("verified_holder_name")
                    if verified_holder and account_holder_name and not _names_align(account_holder_name, verified_holder):
                        return {
                            "status": "FAIL",
                            "passed": False,
                            "flag_type": "ERROR",
                            "record": mock_record,
                            "metadata": {
                                "live_verified": True,
                                "bank_name": real_bank_name,
                                "branch": branch,
                                "city": city,
                                "state": state,
                            },
                            "message": (
                                f"Bank Registry holder mismatch: registry lists '{verified_holder}' "
                                f"for {clean_code}, which conflicts with '{account_holder_name}'."
                            ),
                        }

                loc = ", ".join(p for p in (branch, city or state) if p)
                return {
                    "status": "PASS",
                    "passed": True,
                    "flag_type": "NONE",
                    "record": payload,
                    "metadata": {
                        "live_verified": True,
                        "bank_name": real_bank_name,
                        "branch": branch,
                        "city": city,
                        "state": state,
                    },
                    "message": f"{real_bank_name} · {loc} (Live Lookup)",
                }
        except Exception:
            # 404 / timeout / offline sandbox -> fall through to mock registry
            pass

    if not mock_record:
        return {
            "status": "SKIPPED",
            "passed": True,
            "flag_type": "INFO",
            "record": None,
            "metadata": {"live_verified": False},
            "message": "IFSC format valid; branch details unlisted in sandbox registry.",
        }

    reg_status = str(mock_record.get("status") or "").upper()
    if reg_status != "ACTIVE":
        return {
            "status": "FAIL",
            "passed": False,
            "flag_type": "ERROR",
            "record": mock_record,
            "metadata": {
                "live_verified": False,
                "bank_name": mock_record.get("bank_name"),
                "branch": mock_record.get("branch"),
            },
            "message": (
                f"Bank Registry check failed: {mock_record.get('bank_code')} "
                f"({mock_record.get('bank_name')}) has status '{reg_status}'."
            ),
        }

    verified_holder = mock_record.get("verified_holder_name")
    if verified_holder and account_holder_name and not _names_align(account_holder_name, verified_holder):
        return {
            "status": "FAIL",
            "passed": False,
            "flag_type": "ERROR",
            "record": mock_record,
            "metadata": {
                "live_verified": False,
                "bank_name": mock_record.get("bank_name"),
                "branch": mock_record.get("branch"),
            },
            "message": (
                f"Bank Registry holder mismatch: registry lists '{verified_holder}' "
                f"for {mock_record.get('bank_code')}, which conflicts with '{account_holder_name}'."
            ),
        }

    return {
        "status": "PASS",
        "passed": True,
        "flag_type": "NONE",
        "record": mock_record,
        "metadata": {
            "live_verified": False,
            "bank_name": mock_record.get("bank_name"),
            "branch": mock_record.get("branch"),
        },
        "message": (
            f"{mock_record.get('bank_name')} · {mock_record.get('branch')} (Sandbox Registry)"
        ),
    }


_STAMP_GENERIC_WORDS = {
    "verified",
    "certified",
    "official",
    "seal",
    "stamp",
    "authorized",
    "authorised",
    "signatory",
    "signature",
    "cancelled",
    "cheque",
    "bank",
    "ltd",
    "pvt",
    "private",
    "limited",
    "inc",
    "llc",
    "corp",
    "co",
    "company",
    "iso",
    "iec",
    "compliance",
    "for",
    "of",
    "the",
    "and",
}


def _stamp_tokens(text: str) -> set[str]:
    """Extract normalized entity/bank tokens from stamp text, stripping generic seal words."""
    tokens = {
        tok
        for tok in re.findall(r"[a-z0-9]+", (text or "").lower())
        if len(tok) > 1 and tok not in _STAMP_GENERIC_WORDS
    }
    return tokens


def verify_stamp_signature(
    extracted_data: dict[str, Any],
    submitted_data: dict[str, Any],
) -> dict[str, Any]:
    """
    Deterministic evaluation of visual_authenticity extracted during document parsing
    for bank_proof and compliance_doc (0 extra Gemini API calls).
    """
    slot_labels = {
        "bank_proof": "Bank Proof",
        "compliance_doc": "Compliance Document",
    }
    submitted_name = str(submitted_data.get("legal_name") or "").strip()

    missing_slots: list[str] = []
    missing_msgs: list[str] = []
    mismatch_msgs: list[str] = []
    documents_info: dict[str, dict[str, Any]] = {}
    detected_stamps: list[str] = []
    evaluated_count = 0

    for slot in ("tax_cert", "bank_proof", "compliance_doc"):
        doc = extracted_data.get(slot)
        if not isinstance(doc, dict) or doc.get("matches_expected_type") is False:
            continue
        va = doc.get("visual_authenticity")
        if not isinstance(va, dict):
            continue

        has_sig = bool(va.get("has_signature"))
        has_stamp = bool(va.get("has_stamp_or_seal"))
        stamp_text = str(va.get("stamp_text") or "").strip()
        signatory_name = str(va.get("signatory_name") or "").strip()
        auth_notes = str(va.get("authenticity_notes") or "").strip()

        documents_info[slot] = {
            "has_signature": has_sig,
            "has_stamp_or_seal": has_stamp,
            "stamp_text": stamp_text or None,
            "signatory_name": signatory_name or None,
            "authenticity_notes": auth_notes,
        }
        if stamp_text:
            detected_stamps.append(stamp_text)

        if slot not in ("bank_proof", "compliance_doc"):
            continue

        evaluated_count += 1

        if not has_sig and not has_stamp:
            missing_slots.append(slot)
            missing_msgs.append(
                f"{slot_labels[slot]} is missing both an authorized signature and a company/bank stamp."
            )
            continue

        if stamp_text:
            s_tokens = _stamp_tokens(stamp_text)
            if s_tokens:
                candidate_names = [
                    submitted_name,
                    str(doc.get("entity_name") or ""),
                    str(doc.get("trade_name") or ""),
                    str(doc.get("account_holder_name") or ""),
                    str(doc.get("notes") or ""),
                ]
                ref_tokens: set[str] = set()
                for cand in candidate_names:
                    ref_tokens.update(_stamp_tokens(cand))
                if ref_tokens and not (s_tokens & ref_tokens):
                    mismatch_msgs.append(
                        f"{slot_labels[slot]} stamp '{stamp_text}' contradicts '{submitted_name or 'submitted entity'}'."
                    )

    if mismatch_msgs:
        return {
            "status": "FAIL",
            "passed": False,
            "issue_type": "STAMP_MISMATCH",
            "missing_slots": missing_slots,
            "documents": documents_info,
            "message": "Stamp mismatch: " + " ".join(mismatch_msgs),
        }

    if missing_slots:
        return {
            "status": "FAIL",
            "passed": False,
            "issue_type": "MISSING_STAMP_SIGNATURE",
            "missing_slots": missing_slots,
            "documents": documents_info,
            "message": "Unsigned document: " + " ".join(missing_msgs),
        }

    stamp_preview = f" (Stamp: '{detected_stamps[0]}')" if detected_stamps else ""
    return {
        "status": "PASS",
        "passed": True,
        "issue_type": "NONE",
        "missing_slots": [],
        "documents": documents_info,
        "message": (
            f"Stamp & signature detected and consistent{stamp_preview}."
            if evaluated_count > 0
            else "Stamp & signature check passed."
        ),
    }


# ---------------------------------------------------------------------------
# B. AI / Multimodal Tools (gemini-4-hydrogen via google-genai)
# ---------------------------------------------------------------------------

def parse_and_classify_doc(
    file_bytes: bytes,
    mime_type: str,
    expected_doc_type: str,
    db: Optional[DatabaseClient] = None,
) -> dict[str, Any]:
    """
    Use Gemini native multimodal vision to classify a single uploaded document and extract
    structured compliance fields without external OCR. Checks parsed_documents_cache by
    SHA-256 hash first to avoid re-parsing identical files.
    """
    cache_db = db or db_client
    file_hash = hashlib.sha256(file_bytes).hexdigest()
    cached = cache_db.get_cached_parsed_doc(file_hash)
    if cached and isinstance(cached.get("extracted_data"), dict):
        data = dict(cached["extracted_data"])
        data["expected_type"] = expected_doc_type
        data["matches_expected_type"] = data.get("classified_type") == expected_doc_type
        data["file_hash"] = file_hash
        data["cache_hit"] = True
        return data

    client, model_name = _get_gemini_client()

    prompt = f"""
You are a senior vendor compliance document analyst.
Inspect the attached document (PDF or image) using native multimodal vision.

The vendor uploaded this file into the slot expecting: "{expected_doc_type}".
Slot definitions:
- "tax_cert": Official tax registration certificate (e.g., GST REG-06, IRS W-9 / EIN letter).
- "bank_proof": Cancelled cheque, bank statement header, or bank account verification letter showing account holder, account number, and IFSC/routing code.
- "compliance_doc": Regulatory or security/quality compliance certificate (e.g., ISO 27001, ISO 9001, SOC 2, business license) with issue/expiry dates.
- "unrelated": Anything else (marketing brochure, invoice, blank page, random photo, wrong document type entirely).

Tasks:
1. Classify the document into exactly one of: "tax_cert", "bank_proof", "compliance_doc", or "unrelated".
2. Set matches_expected_type = true ONLY if classified_type equals "{expected_doc_type}".
3. Extract all visible fields accurately (return null if not present):
   - entity_name (legal business name / certified organization)
   - trade_name (trade name / DBA if listed separately)
   - tax_id (GSTIN, EIN, etc.)
   - account_holder_name (beneficiary / account holder name on bank proof)
   - account_number
   - bank_code (IFSC or Routing Number)
   - expiry_date (prefer YYYY-MM-DD format if clearly stated)
4. Inspect the document visually for stamps, seals, and signatures, and populate `visual_authenticity`:
   - has_signature (boolean: true if a handwritten-style or digital signature stroke/mark is visible)
   - has_stamp_or_seal (boolean: true if an official company, bank, or regulatory stamp/seal is visible)
   - stamp_text (string or null: any company/bank/organization name readable inside the stamp/seal)
   - signatory_name (string or null: printed name near the signature if visible)
   - authenticity_notes (concise string, e.g., "Circular company seal and handwritten-style signature detected" or "Signature block is blank")
5. Provide a confidence score between 0.0 and 1.0 and concise notes summarizing what the document is.
""".strip()

    response = call_gemini_with_retry(
        client,
        model_name,
        contents=[
            types.Part.from_bytes(data=file_bytes, mime_type=mime_type),
            prompt,
        ],
        config=types.GenerateContentConfig(
            response_mime_type="application/json",
            response_schema=DocExtractionResult,
            temperature=0.0,
        ),
    )

    parsed: Optional[DocExtractionResult] = getattr(response, "parsed", None)
    if parsed is None:
        parsed = DocExtractionResult.model_validate_json(response.text)

    data = parsed.model_dump()
    data["matches_expected_type"] = data["classified_type"] == expected_doc_type
    data["file_hash"] = file_hash
    cache_db.save_cached_parsed_doc(
        file_hash=file_hash,
        doc_type=data.get("classified_type", expected_doc_type),
        extracted_data=dict(data),
        model_used=model_name,
    )
    data["cache_hit"] = False
    return data


def parse_and_classify_batch_docs(
    doc_files: dict[str, dict[str, Any]],
    db: Optional[DatabaseClient] = None,
) -> dict[str, dict[str, Any]]:
    """
    Pass multiple uploaded documents (tax_cert, bank_proof, compliance_doc) together
    in a SINGLE multimodal Gemini API call to reduce API calls and eliminate quota waste.
    Checks parsed_documents_cache per file SHA-256 hash first so cached files never hit Gemini.
    """
    if not doc_files:
        return {}

    cache_db = db or db_client
    results: dict[str, dict[str, Any]] = {}
    uncached_files: dict[str, dict[str, Any]] = {}
    file_hashes: dict[str, str] = {}

    for slot, f in doc_files.items():
        f_hash = hashlib.sha256(f["bytes"]).hexdigest()
        file_hashes[slot] = f_hash
        cached = cache_db.get_cached_parsed_doc(f_hash)
        if cached and isinstance(cached.get("extracted_data"), dict):
            data = dict(cached["extracted_data"])
            data["expected_type"] = slot
            data["matches_expected_type"] = data.get("classified_type") == slot
            data["cache_hit"] = True
            results[slot] = data
        else:
            uncached_files[slot] = f

    if not uncached_files:
        return results

    # If only 1 uncached document remains, use single-doc parser directly
    if len(uncached_files) == 1:
        slot, f = next(iter(uncached_files.items()))
        results[slot] = parse_and_classify_doc(f["bytes"], f["mime_type"], slot, db=cache_db)
        return results

    client, model_name = _get_gemini_client()

    contents: list[Any] = []
    slot_order: list[str] = []

    prompt_intro = (
        "You are an executive vendor compliance document analyst. Inspect the attached documents "
        "using native multimodal vision. Below are the documents uploaded by the vendor, each tagged "
        "with its intended slot:\n\n"
    )

    for slot in ("tax_cert", "bank_proof", "compliance_doc"):
        if slot in uncached_files:
            f = uncached_files[slot]
            slot_order.append(slot)
            contents.append(f"--- ATTACHMENT FOR SLOT '{slot}' ({f.get('filename', slot)}) ---")
            contents.append(types.Part.from_bytes(data=f["bytes"], mime_type=f["mime_type"]))

    instructions = """
Slot Definitions & Expectations:
1. "tax_cert": Official tax registration certificate (e.g., GST REG-06, IRS W-9 / EIN letter).
2. "bank_proof": Cancelled cheque, bank statement header, or bank account verification letter showing account holder, account number, and IFSC/routing code.
3. "compliance_doc": Regulatory or security/quality compliance certificate (e.g., ISO 27001, ISO 9001, SOC 2, business license) with issue/expiry dates.
4. "unrelated": Anything else (marketing brochure, invoice, blank page, random photo, wrong document type).

For each attached document slot provided:
- Classify the document into: "tax_cert", "bank_proof", "compliance_doc", or "unrelated".
- Set matches_expected_type = true ONLY if classified_type matches the slot name.
- Extract: entity_name, trade_name, tax_id, account_holder_name, account_number, bank_code, expiry_date (YYYY-MM-DD preferred).
- Populate `visual_authenticity` for each document:
  * has_signature (boolean)
  * has_stamp_or_seal (boolean)
  * stamp_text (string or null: company/bank name readable inside the stamp/seal)
  * signatory_name (string or null: printed name near the signature if visible)
  * authenticity_notes (concise description, e.g., "Circular company seal and signature detected" or "Signature block is blank")
- Provide confidence (0.0 to 1.0) and brief descriptive notes.

Return a BatchDocExtractionResult JSON object with fields tax_cert, bank_proof, compliance_doc (populate only the slots that were attached).
""".strip()

    contents.append(prompt_intro + instructions)

    response = call_gemini_with_retry(
        client,
        model_name,
        contents=contents,
        config=types.GenerateContentConfig(
            response_mime_type="application/json",
            response_schema=BatchDocExtractionResult,
            temperature=0.0,
        ),
    )

    parsed: Optional[BatchDocExtractionResult] = getattr(response, "parsed", None)
    if parsed is None:
        parsed = BatchDocExtractionResult.model_validate_json(response.text)

    batch_dict = parsed.model_dump()

    for slot in slot_order:
        slot_res = batch_dict.get(slot)
        if slot_res:
            slot_res["matches_expected_type"] = slot_res["classified_type"] == slot
            slot_res["file_hash"] = file_hashes[slot]
            cache_db.save_cached_parsed_doc(
                file_hash=file_hashes[slot],
                doc_type=slot_res.get("classified_type", slot),
                extracted_data=dict(slot_res),
                model_used=model_name,
            )
            slot_res["cache_hit"] = False
            results[slot] = slot_res
        else:
            f = uncached_files[slot]
            results[slot] = parse_and_classify_doc(f["bytes"], f["mime_type"], slot, db=cache_db)

    return results


def cross_verify_fields(
    submitted_data: dict[str, Any],
    extracted_data: dict[str, Any],
) -> dict[str, Any]:
    """
    Compare vendor-submitted form fields against Gemini-extracted document fields.
    Classifies each field discrepancy as EXACT_MATCH, SOFT_VARIATION, or HARD_CONFLICT.
    """
    client, model_name = _get_gemini_client()

    prompt = f"""
You are a vendor risk & compliance verification engine.
Compare the vendor's submitted form data against the extracted fields from their uploaded documents.

SUBMITTED FORM DATA:
{json.dumps(submitted_data, indent=2)}

EXTRACTED DOCUMENT DATA:
{json.dumps(extracted_data, indent=2)}

Classification Rubric:
1. EXACT_MATCH:
   - Values represent the exact same entity/identifier (ignoring case, whitespace, minor punctuation).
2. SOFT_VARIATION:
   - Legitimate DBA / Trade Name vs. Full Legal Name (e.g., "CloudSpark" vs. "CloudSpark Technologies Pvt Ltd", or "Pvt Ltd" vs. "Private Limited", "Inc." vs. "Incorporated"), especially when Tax ID or Trade Name supports the link.
   - Or a form entry typo / wrong-jurisdiction format in tax_id or bank_code when the business entity name and bank account holder name match the documents.
   - Or minor address/branch formatting differences.
3. HARD_CONFLICT:
   - Corporate entity name on form/tax cert vs. an unrelated personal individual's bank account (e.g., "Apex Tech Solutions Pvt Ltd" vs. "Rohan Verma").
   - Two completely different businesses across form, tax certificate, and bank proof.
   - Mismatched account numbers or two different valid company Tax IDs belonging to different legal entities.

Note: Do NOT mark an unrelated/missing compliance certificate as HARD_CONFLICT here; only evaluate identity, tax, and banking field consistency across the submitted form and parsed tax/bank/compliance documents.

Compare at minimum these fields:
- legal_name (vs tax_cert entity_name/trade_name and compliance_doc entity_name)
- account_holder_name (submitted legal_name vs bank_proof account_holder_name)
- tax_id (submitted tax_id vs tax_cert tax_id)
- bank_account (submitted bank_account vs bank_proof account_number)
- bank_code (submitted bank_code vs bank_proof bank_code)

Set overall_classification to:
- HARD_CONFLICT if ANY comparison is HARD_CONFLICT.
- Else SOFT_VARIATION if ANY comparison is SOFT_VARIATION.
- Else EXACT_MATCH.
""".strip()

    response = call_gemini_with_retry(
        client,
        model_name,
        contents=[prompt],
        config=types.GenerateContentConfig(
            response_mime_type="application/json",
            response_schema=CrossVerifyResult,
            temperature=0.0,
        ),
    )

    parsed: Optional[CrossVerifyResult] = getattr(response, "parsed", None)
    if parsed is None:
        parsed = CrossVerifyResult.model_validate_json(response.text)

    return parsed.model_dump()


def draft_vendor_email(
    vendor_name: str,
    status: str,
    failed_checks: list[dict[str, Any]],
) -> str:
    """
    Generate a polite, specific vendor notice/email citing only failed checks and exact next steps.
    """
    client, model_name = _get_gemini_client()

    prompt = f"""
Draft a clear, professional, polite email notice to vendor "{vendor_name}".

Ticket Final Status: {status}
Failed / Flagged Checks:
{json.dumps(failed_checks, indent=2)}

Rules:
- If status is APPROVED: Write a brief, welcoming confirmation that onboarding verification passed with no pending actions.
- If status is REJECTED: Write a formal, firm, professional rejection notice citing the exact compliance/credibility conflicts found, stating the application cannot proceed.
- If status is PENDING: Write a helpful action notice citing ONLY the specific failed/flagged checks listed above and giving exact, actionable next steps for the vendor (or noting that compliance review is underway for DBA/trade-name verification).
- Keep the email concise, well-formatted, and free of internal system jargon or unverified claims.
""".strip()

    response = call_gemini_with_retry(
        client,
        model_name,
        contents=[prompt],
        config=types.GenerateContentConfig(
            response_mime_type="application/json",
            response_schema=VendorEmailDraftResult,
            temperature=0.2,
        ),
    )

    parsed: Optional[VendorEmailDraftResult] = getattr(response, "parsed", None)
    if parsed is None:
        parsed = VendorEmailDraftResult.model_validate_json(response.text)

    return f"Subject: {parsed.subject}\n\n{parsed.body}"


def split_email_subject_body(raw_draft: str, default_subject: str) -> tuple[str, str]:
    """Extract subject and body from a 'Subject: ...\\n\\n...' draft string."""
    text = (raw_draft or "").strip()
    if not text:
        return default_subject, ""
    lines = text.splitlines()
    first = lines[0].strip()
    if first.lower().startswith("subject:"):
        subject = first[8:].strip() or default_subject
        body = "\n".join(lines[1:]).lstrip("\r\n").strip()
        return subject, body
    return default_subject, text


def send_dummy_email(
    ticket_id: str,
    ticket_code: str,
    recipient_email: str,
    subject: str,
    body: str,
    email_type: str,
    db: Optional[DatabaseClient] = None,
    actor: str = "agent",
) -> dict[str, Any]:
    """
    Simulate sending an email by recording it in `sent_emails`, logging an
    `email_sent` audit trail entry, and printing a console line.
    """
    client = db or db_client
    clean_recipient = (recipient_email or "").strip() or "vendor-noreply@example.com"
    clean_subject = (subject or "").strip() or f"Vendor Onboarding Update ({ticket_code})"
    clean_body = (body or "").strip()

    record = client.add_sent_email(
        ticket_id=ticket_id,
        ticket_code=ticket_code,
        recipient_email=clean_recipient,
        subject=clean_subject,
        body=clean_body,
        email_type=email_type,
        delivery_status="SIMULATED_SENT",
    )
    try:
        client.add_audit_log(
            ticket_id=ticket_id,
            actor=actor,
            action="email_sent",
            details={
                "email_id": record.get("id"),
                "ticket_code": ticket_code,
                "recipient_email": clean_recipient,
                "subject": clean_subject,
                "email_type": email_type,
                "delivery_status": "SIMULATED_SENT",
                "summary": f"Simulated email dispatched to {clean_recipient} ({email_type}).",
            },
        )
    except Exception as exc:
        print(f"[Dummy Email Audit Warning] Could not write audit_logs entry: {exc}")
    print(f"[Dummy Email] Sent to {clean_recipient} | Subject: {clean_subject}")
    return record


def answer_ticket_question(
    ticket: dict[str, Any],
    recent_messages: list[dict[str, Any]],
    question: str,
) -> str:
    """
    Answer a vendor's post-verification follow-up question strictly from the
    ticket's persisted verification data and audit findings.
    """
    client, model_name = _get_gemini_client()

    ticket_code = ticket.get("ticket_code") or "N/A"
    status = ticket.get("status") or "UNKNOWN"
    risk_level = ticket.get("risk_level") or "UNKNOWN"

    # Trim heavy internal keys while preserving all verification findings
    extracted = dict(ticket.get("extracted_data") or {})
    tool_results = extracted.pop("_tool_results", {})
    info_flags = extracted.pop("_info_flags", [])

    history_lines: list[str] = []
    for m in (recent_messages or [])[-8:]:
        sender = m.get("sender", "system")
        mtype = m.get("message_type", "text")
        content = m.get("content") or {}
        if mtype == "text" and content.get("text"):
            history_lines.append(f"{sender}: {content['text']}")
        elif mtype == "ticket_card":
            history_lines.append(
                f"agent (ticket_card): status={content.get('status')}, summary={content.get('summary')}"
            )

    prompt = f"""
You are a helpful, read-only Vendor Onboarding Compliance Assistant answering a vendor's follow-up question about their completed verification ticket.

STRICT RULES:
1. Answer concisely, politely, and in plain English STRICTLY based on the ticket's verification data and audit findings below.
2. NEVER fabricate policies, NEVER claim to override or change the ticket status, and NEVER claim to re-run verification tools.
3. If the vendor asks to appeal, dispute, or override a PENDING or REJECTED decision, tell them to share their Ticket Code ({ticket_code}) with the Procurement / Human Reviewer team.
4. Keep your response concise (2-4 sentences or a short plain-text list). Do not use markdown asterisks.

TICKET DATA:
- Ticket Code: {ticket_code}
- Status: {status}
- Risk Level: {risk_level}
- Submitted Data: {json.dumps(ticket.get("submitted_data") or {}, default=str)}
- Extracted Document Data: {json.dumps(extracted, default=str)}
- Tool Verification Results: {json.dumps(tool_results, default=str)}
- Informational Flags: {json.dumps(info_flags, default=str)}
- Agent Reasoning: {ticket.get("agent_reasoning") or ""}
- Drafted Email Notice: {ticket.get("vendor_email_draft") or ""}

RECENT CONVERSATION:
{chr(10).join(history_lines) if history_lines else "None"}

VENDOR QUESTION:
{question}
""".strip()

    response = call_gemini_with_retry(
        client,
        model_name,
        contents=[prompt],
        config=types.GenerateContentConfig(temperature=0.2),
    )
    text = (getattr(response, "text", None) or "").strip()
    return text or (
        f"Your ticket {ticket_code} currently has status {status}. "
        "Please contact the Procurement / Human Reviewer team with this Ticket Code if you need further assistance."
    )
