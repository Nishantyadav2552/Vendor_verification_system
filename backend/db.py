import os
import re
from datetime import datetime, timezone
from typing import Any, Optional
from uuid import uuid4

from dotenv import load_dotenv
from supabase import Client, create_client

load_dotenv()


class ConfigurationError(RuntimeError):
    """Raised when required external service credentials are missing."""


class DatabaseClient:
    """Wrapper around Supabase Postgres tables and Storage bucket operations."""

    def __init__(self) -> None:
        """Load Supabase URL, service-role key, and storage bucket name from environment."""
        self.url = os.getenv("SUPABASE_URL", "").strip()
        self.key = (
            os.getenv("SUPABASE_SERVICE_ROLE_KEY", "").strip()
            or os.getenv("SUPABASE_KEY", "").strip()
        )
        self.bucket = os.getenv("SUPABASE_STORAGE_BUCKET", "vendor-docs").strip() or "vendor-docs"
        self._client: Optional[Client] = None

    def is_configured(self) -> bool:
        """Return True when real Supabase URL and service-role credentials are present."""
        return bool(
            self.url
            and self.key
            and not self.url.startswith("https://your-project-ref")
            and not self.key.startswith("your_")
        )

    def _get_client(self) -> Client:
        """Lazily initialize and return the Supabase Python client, raising ConfigurationError if unset."""
        if not self.is_configured():
            raise ConfigurationError(
                "Supabase credentials are not configured. Set SUPABASE_URL and "
                "SUPABASE_SERVICE_ROLE_KEY in backend/.env."
            )
        if self._client is None:
            self._client = create_client(self.url, self.key)
        return self._client

    def _next_ticket_code(self) -> str:
        """Generate a unique human-readable ticket code (e.g. VND-2026-0001)."""
        client = self._get_client()
        year = datetime.now(timezone.utc).year
        res = client.table("tickets").select("id", count="exact").execute()
        seq = (res.count or 0) + 1
        candidate = f"VND-{year}-{seq:04d}"
        # Guard against collisions if rows were deleted
        existing = (
            client.table("tickets")
            .select("id")
            .eq("ticket_code", candidate)
            .execute()
        )
        if existing.data:
            suffix = uuid4().hex[:4].upper()
            candidate = f"VND-{year}-{seq:04d}-{suffix}"
        return candidate

    def get_finalized_ticket_for_vendor(self, vendor_id: str) -> Optional[dict[str, Any]]:
        """Return the latest APPROVED or REJECTED ticket for a vendor, if one exists."""
        client = self._get_client()
        res = (
            client.table("tickets")
            .select("*")
            .eq("vendor_id", vendor_id)
            .in_("status", ["APPROVED", "REJECTED"])
            .order("created_at", desc=True)
            .limit(1)
            .execute()
        )
        return res.data[0] if res.data else None

    def get_latest_pending_ticket(self, vendor_id: str) -> Optional[dict[str, Any]]:
        """Return the most recent PENDING ticket for a vendor to support resuming clarification."""
        client = self._get_client()
        res = (
            client.table("tickets")
            .select("*")
            .eq("vendor_id", vendor_id)
            .eq("status", "PENDING")
            .order("created_at", desc=True)
            .limit(1)
            .execute()
        )
        return res.data[0] if res.data else None

    def get_latest_ticket_for_vendor(self, vendor_id: str) -> Optional[dict[str, Any]]:
        """Return the most recent ticket of any status for a vendor (enforces single-application rule)."""
        client = self._get_client()
        res = (
            client.table("tickets")
            .select("*")
            .eq("vendor_id", vendor_id)
            .order("created_at", desc=True)
            .limit(1)
            .execute()
        )
        return res.data[0] if res.data else None

    def create_ticket(
        self,
        vendor_id: str,
        submitted_data: dict[str, Any],
        status: str = "IN_PROGRESS",
        risk_level: str = "LOW",
        extracted_data: Optional[dict[str, Any]] = None,
        agent_reasoning: str = "",
        vendor_email_draft: str = "",
        clarification_round: int = 0,
    ) -> dict[str, Any]:
        """Insert a finalized or active verification ticket row and assign its ticket_code."""
        client = self._get_client()
        payload = {
            "ticket_code": self._next_ticket_code(),
            "vendor_id": vendor_id,
            "status": status,
            "risk_level": risk_level,
            "submitted_data": submitted_data,
            "extracted_data": extracted_data or {},
            "agent_reasoning": agent_reasoning,
            "vendor_email_draft": vendor_email_draft,
            "clarification_round": clarification_round,
        }
        res = client.table("tickets").insert(payload).execute()
        return res.data[0]

    def get_ticket(self, ticket_id: str) -> Optional[dict[str, Any]]:
        """Fetch a single ticket record by its UUID."""
        client = self._get_client()
        res = client.table("tickets").select("*").eq("id", ticket_id).limit(1).execute()
        return res.data[0] if res.data else None

    def update_ticket(self, ticket_id: str, updates: dict[str, Any]) -> dict[str, Any]:
        """Update mutable columns on an existing ticket row and return the updated record."""
        client = self._get_client()
        res = (
            client.table("tickets")
            .update(updates)
            .eq("id", ticket_id)
            .execute()
        )
        return res.data[0]

    def delete_ticket(self, ticket_id: str) -> bool:
        """Delete a ticket by UUID and return True if a row was removed."""
        client = self._get_client()
        res = client.table("tickets").delete().eq("id", ticket_id).execute()
        return bool(res.data)

    def list_tickets(
        self,
        status: Optional[str] = None,
        risk_level: Optional[str] = None,
    ) -> list[dict[str, Any]]:
        """List tickets ordered newest-first with optional status and risk_level filters."""
        client = self._get_client()
        query = client.table("tickets").select("*").order("created_at", desc=True)
        if status and status != "ALL":
            query = query.eq("status", status)
        if risk_level and risk_level != "ALL":
            query = query.eq("risk_level", risk_level)
        res = query.execute()
        return res.data or []

    def add_chat_message(
        self,
        ticket_id: str,
        sender: str,
        message_type: str,
        content: dict[str, Any],
    ) -> dict[str, Any]:
        """Persist a vendor or agent chat message for a ticket."""
        client = self._get_client()
        res = (
            client.table("chat_messages")
            .insert(
                {
                    "ticket_id": ticket_id,
                    "sender": sender,
                    "message_type": message_type,
                    "content": content,
                }
            )
            .execute()
        )
        return res.data[0]

    def get_chat_messages(self, ticket_id: str) -> list[dict[str, Any]]:
        """Retrieve all chat messages for a ticket in chronological order."""
        client = self._get_client()
        res = (
            client.table("chat_messages")
            .select("*")
            .eq("ticket_id", ticket_id)
            .order("created_at", desc=False)
            .execute()
        )
        return res.data or []

    def add_audit_log(
        self,
        ticket_id: str,
        actor: str,
        action: str,
        details: dict[str, Any],
        override_reason: Optional[str] = None,
    ) -> dict[str, Any]:
        """Append an immutable audit trail entry (tool_call, status_change, override, or email_sent)."""
        client = self._get_client()
        res = (
            client.table("audit_logs")
            .insert(
                {
                    "ticket_id": ticket_id,
                    "actor": actor,
                    "action": action,
                    "details": details,
                    "override_reason": override_reason,
                }
            )
            .execute()
        )
        return res.data[0]

    def get_audit_logs(self, ticket_id: str) -> list[dict[str, Any]]:
        """Retrieve all audit log entries for a ticket in chronological order."""
        client = self._get_client()
        res = (
            client.table("audit_logs")
            .select("*")
            .eq("ticket_id", ticket_id)
            .order("created_at", desc=False)
            .execute()
        )
        return res.data or []

    def query_watchlist(
        self,
        entity_name: str,
        tax_id: str,
        bank_account: str,
    ) -> list[dict[str, Any]]:
        """Screen entity_name, tax_id, and bank_account against the sanctions/blacklist table."""
        client = self._get_client()
        res = client.table("watchlist").select("*").execute()
        rows = res.data or []

        norm_name = (entity_name or "").strip().lower()
        norm_tax = (tax_id or "").strip().upper()
        norm_bank = (bank_account or "").strip()

        hits: list[dict[str, Any]] = []
        for row in rows:
            matched_on: list[str] = []
            row_name = (row.get("entity_name") or "").strip().lower()
            row_tax = (row.get("tax_id") or "").strip().upper()
            row_bank = (row.get("bank_account") or "").strip()

            if norm_name and row_name and (norm_name == row_name or norm_name in row_name or row_name in norm_name):
                matched_on.append("entity_name")
            if norm_tax and row_tax and norm_tax == row_tax:
                matched_on.append("tax_id")
            if norm_bank and row_bank and norm_bank == row_bank:
                matched_on.append("bank_account")

            if matched_on:
                hits.append({**row, "matched_on": matched_on})
        return hits

    def get_cached_parsed_doc(self, file_hash: str) -> Optional[dict[str, Any]]:
        """Look up previously extracted document JSON by SHA-256 file hash to avoid re-calling Gemini."""
        try:
            client = self._get_client()
            res = (
                client.table("parsed_documents_cache")
                .select("*")
                .eq("file_hash", file_hash)
                .limit(1)
                .execute()
            )
            return res.data[0] if res.data else None
        except Exception:
            return None

    def save_cached_parsed_doc(
        self,
        file_hash: str,
        doc_type: str,
        extracted_data: dict[str, Any],
        model_used: str,
    ) -> None:
        """Upsert parsed document extraction JSON into parsed_documents_cache keyed by SHA-256 hash."""
        try:
            client = self._get_client()
            client.table("parsed_documents_cache").upsert(
                {
                    "file_hash": file_hash,
                    "doc_type": doc_type,
                    "extracted_data": extracted_data,
                    "model_used": model_used,
                }
            ).execute()
        except Exception:
            pass

    def get_mock_gst_record(self, tax_id: str) -> Optional[dict[str, Any]]:
        """Look up a GSTIN record in the sandbox gst_registry_mock table."""
        try:
            client = self._get_client()
            clean_tax = (tax_id or "").strip().upper()
            if not clean_tax:
                return None
            res = (
                client.table("gst_registry_mock")
                .select("*")
                .eq("tax_id", clean_tax)
                .limit(1)
                .execute()
            )
            return res.data[0] if res.data else None
        except Exception:
            return None

    def get_mock_bank_record(self, bank_code: str) -> Optional[dict[str, Any]]:
        """Look up an IFSC/routing code record in the sandbox bank_registry_mock table."""
        try:
            client = self._get_client()
            clean_code = (bank_code or "").strip().upper()
            if not clean_code:
                return None
            res = (
                client.table("bank_registry_mock")
                .select("*")
                .eq("bank_code", clean_code)
                .limit(1)
                .execute()
            )
            return res.data[0] if res.data else None
        except Exception:
            return None

    def add_sent_email(
        self,
        ticket_id: str,
        ticket_code: str,
        recipient_email: str,
        subject: str,
        body: str,
        email_type: str,
        delivery_status: str = "SIMULATED_SENT",
    ) -> dict[str, Any]:
        """Insert a simulated outgoing vendor email record into the sent_emails outbox table."""
        client = self._get_client()
        res = (
            client.table("sent_emails")
            .insert(
                {
                    "ticket_id": ticket_id,
                    "ticket_code": ticket_code,
                    "recipient_email": recipient_email,
                    "subject": subject,
                    "body": body,
                    "email_type": email_type,
                    "delivery_status": delivery_status,
                }
            )
            .execute()
        )
        return res.data[0]

    def list_sent_emails(self, ticket_id: Optional[str] = None) -> list[dict[str, Any]]:
        """Return simulated outbox emails ordered newest-first, optionally filtered by ticket_id."""
        client = self._get_client()
        query = client.table("sent_emails").select("*").order("sent_at", desc=True)
        if ticket_id:
            query = query.eq("ticket_id", ticket_id)
        res = query.execute()
        return res.data or []

    def query_duplicate_tickets(
        self,
        tax_id: str,
        bank_account: str,
        exclude_ticket_id: Optional[str] = None,
        exclude_vendor_id: Optional[str] = None,
    ) -> list[dict[str, Any]]:
        """Find non-rejected existing tickets sharing the same tax_id or bank_account."""
        client = self._get_client()
        res = (
            client.table("tickets")
            .select("id, ticket_code, vendor_id, status, submitted_data")
            .neq("status", "REJECTED")
            .execute()
        )
        rows = res.data or []
        norm_tax = (tax_id or "").strip().upper()
        norm_bank = (bank_account or "").strip()

        duplicates: list[dict[str, Any]] = []
        for row in rows:
            if exclude_ticket_id and row.get("id") == exclude_ticket_id:
                continue
            if exclude_vendor_id and row.get("vendor_id") == exclude_vendor_id:
                continue
            sub = row.get("submitted_data") or {}
            sub_tax = str(sub.get("tax_id") or "").strip().upper()
            sub_bank = str(sub.get("bank_account") or "").strip()

            matched_on: list[str] = []
            if norm_tax and sub_tax and norm_tax == sub_tax:
                matched_on.append("tax_id")
            if norm_bank and sub_bank and norm_bank == sub_bank:
                matched_on.append("bank_account")

            if matched_on:
                duplicates.append(
                    {
                        "ticket_id": row["id"],
                        "ticket_code": row["ticket_code"],
                        "vendor_id": row["vendor_id"],
                        "status": row["status"],
                        "legal_name": sub.get("legal_name"),
                        "matched_on": matched_on,
                    }
                )
        return duplicates

    def upload_document(
        self,
        vendor_id: str,
        ticket_id: str,
        doc_slot: str,
        filename: str,
        file_bytes: bytes,
        content_type: str,
    ) -> str:
        """Upload raw document bytes to Supabase Storage and return the bucket-prefixed path."""
        client = self._get_client()
        safe_vendor = re.sub(r"[^A-Za-z0-9_.-]+", "_", vendor_id)
        safe_name = re.sub(r"[^A-Za-z0-9_.-]+", "_", filename or f"{doc_slot}.pdf")
        storage_path = f"{safe_vendor}/{ticket_id}/{doc_slot}_{safe_name}"

        client.storage.from_(self.bucket).upload(
            path=storage_path,
            file=file_bytes,
            file_options={
                "content-type": content_type or "application/pdf",
                "upsert": "true",
            },
        )
        return f"{self.bucket}/{storage_path}"

    def download_document(self, storage_path: str) -> tuple[bytes, str, str]:
        """Download a stored document from Supabase Storage and return (bytes, mime_type, filename)."""
        client = self._get_client()
        clean_path = (storage_path or "").strip()
        prefix = f"{self.bucket}/"
        if clean_path.startswith(prefix):
            clean_path = clean_path[len(prefix):]

        file_bytes = client.storage.from_(self.bucket).download(clean_path)
        filename = clean_path.split("/")[-1] or "document.pdf"
        lower = filename.lower()
        if lower.endswith(".png"):
            mime = "image/png"
        elif lower.endswith((".jpg", ".jpeg")):
            mime = "image/jpeg"
        elif lower.endswith(".webp"):
            mime = "image/webp"
        else:
            mime = "application/pdf"
        return file_bytes, mime, filename


db_client = DatabaseClient()

# Lightweight in-memory onboarding session store (holds in-progress draft state
# until verification completes and the official ticket is persisted).
IN_MEMORY_SESSIONS: dict[str, dict[str, Any]] = {}


def save_onboarding_session(session_id: str, session_data: dict[str, Any]) -> None:
    """Save or update an in-progress onboarding session in memory before ticket finalization."""
    IN_MEMORY_SESSIONS[session_id] = session_data


def get_onboarding_session(session_id: str) -> Optional[dict[str, Any]]:
    """Retrieve an in-memory onboarding session by its temporary session_id."""
    return IN_MEMORY_SESSIONS.get(session_id)


def get_onboarding_session_by_vendor(vendor_id: str) -> Optional[dict[str, Any]]:
    """Find the most recent in-memory onboarding session matching a vendor_id."""
    for sess in reversed(list(IN_MEMORY_SESSIONS.values())):
        if sess.get("vendor_id") == vendor_id:
            return sess
    return None


def delete_onboarding_session(session_id: str) -> None:
    """Remove an in-memory onboarding session once the official ticket has been persisted."""
    IN_MEMORY_SESSIONS.pop(session_id, None)
