# Vendor Onboarding Verification System (Hybrid Agentic Workflow)

A full-stack vendor onboarding and compliance verification platform built with **React + Vite + Tailwind CSS**, **FastAPI + Server-Sent Events (SSE)**, **LangGraph**, **Gemini 4 Hydrogen** (`google-genai` native multimodal vision), and **Supabase** (PostgreSQL + Storage).

## Architecture

- **Deterministic Python Tools (`/backend/tools.py`)**:
  - `validate_jurisdiction_format(country, tax_id, bank_code)` — India (15-char GSTIN + 11-char IFSC) and US (EIN `XX-XXXXXXX` + 9-digit ABA Routing Number).
  - `check_document_expiry(expiry_date_str)` — Date parsing and overdue calculation against today's date.
  - `check_duplicates_watchlist(entity_name, tax_id, bank_account)` — Queries Supabase `watchlist` and existing `tickets`.
- **AI / Multimodal Tools (`/backend/tools.py`)**:
  - `parse_and_classify_doc(file_bytes, mime_type, expected_doc_type)` — Native PDF/image vision via `gemini-4-hydrogen`.
  - `cross_verify_fields(submitted_data, extracted_data)` — Classifies discrepancies as `EXACT_MATCH`, `SOFT_VARIATION`, or `HARD_CONFLICT`.
  - `draft_vendor_email(vendor_name, status, failed_checks)` — Drafts tailored approval, clarification, or rejection notices.
- **LangGraph State Machine (`/backend/agent.py`)**:
  - Streams real-time SSE events (`tool_start`, `tool_result`, `status_update`, `clarification_needed`, `ticket_generated`).
  - Halts immediately (`REJECTED`, `HIGH` risk) on `HARD_CONFLICT` or `watchlist` hits.
  - Runs up to 2 targeted clarification rounds (`fix_widget`) for fixable issues/DBA variations, or routes to `PENDING` (`LOW`/`MEDIUM` risk) when unresolved or skipped.

## Setup

### 1. Supabase Database & Storage
1. Open the SQL Editor in your Supabase project and execute [`supabase/schema.sql`](supabase/schema.sql).
2. This creates `tickets`, `chat_messages`, `audit_logs`, `watchlist` (with 3 seeded sanctioned entities), and the `vendor-docs` storage bucket.

### 2. Backend (`/backend`)
```bash
cd backend
cp .env.example .env
# Fill in GEMINI_API_KEY, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
python -m venv .venv
.venv\Scripts\activate  # or source .venv/bin/activate
pip install -r requirements.txt
uvicorn main:app --reload --port 8000
```

### 3. Frontend (`/frontend`)
```bash
cd frontend
cp .env.example .env
npm install
npm run dev
```

### 4. Generate Mock Demo PDFs
```bash
python scripts/generate_mock_docs.py
```
This writes PDFs into `/mock_docs/` for all 5 demo scenarios:
1. Happy Path (`1_happy_path_novagrid`)
2. Beneficiary Fraud (`2_beneficiary_fraud_apextech`)
3. Jurisdiction Conflict (`3_jurisdiction_conflict_verve`)
4. Expired / Wrong Doc (`4_expired_wrong_doc_kinetix`)
5. DBA Name Nuance (`5_dba_nuance_cloudspark`)
