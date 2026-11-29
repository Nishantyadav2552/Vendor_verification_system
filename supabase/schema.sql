-- Vendor Onboarding Verification System - Supabase Schema & Seed Data
-- Run this in the Supabase SQL Editor.

-- Enable pgcrypto for gen_random_uuid()
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- 1. Tickets table
CREATE TABLE IF NOT EXISTS public.tickets (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ticket_code TEXT UNIQUE NOT NULL,
    vendor_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'IN_PROGRESS'
        CHECK (status IN ('IN_PROGRESS', 'APPROVED', 'PENDING', 'REJECTED')),
    risk_level TEXT NOT NULL DEFAULT 'LOW'
        CHECK (risk_level IN ('LOW', 'MEDIUM', 'HIGH')),
    submitted_data JSONB NOT NULL DEFAULT '{}'::jsonb,
    extracted_data JSONB NOT NULL DEFAULT '{}'::jsonb,
    agent_reasoning TEXT DEFAULT '',
    vendor_email_draft TEXT DEFAULT '',
    clarification_round INT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_tickets_vendor_id ON public.tickets (vendor_id);
CREATE INDEX IF NOT EXISTS idx_tickets_status ON public.tickets (status);
CREATE INDEX IF NOT EXISTS idx_tickets_risk_level ON public.tickets (risk_level);
CREATE INDEX IF NOT EXISTS idx_tickets_created_at ON public.tickets (created_at DESC);

-- Auto-update updated_at trigger
CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_tickets_updated_at ON public.tickets;
CREATE TRIGGER trg_tickets_updated_at
    BEFORE UPDATE ON public.tickets
    FOR EACH ROW
    EXECUTE FUNCTION public.set_updated_at();

-- 2. Chat messages table
CREATE TABLE IF NOT EXISTS public.chat_messages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ticket_id UUID NOT NULL REFERENCES public.tickets(id) ON DELETE CASCADE,
    sender TEXT NOT NULL CHECK (sender IN ('vendor', 'agent')),
    message_type TEXT NOT NULL
        CHECK (message_type IN ('text', 'form_card', 'upload_card', 'fix_widget', 'ticket_card')),
    content JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_messages_ticket_id ON public.chat_messages (ticket_id, created_at ASC);

-- 3. Audit logs table
CREATE TABLE IF NOT EXISTS public.audit_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ticket_id UUID NOT NULL REFERENCES public.tickets(id) ON DELETE CASCADE,
    actor TEXT NOT NULL CHECK (actor IN ('agent', 'human_reviewer')),
    action TEXT NOT NULL CHECK (action IN ('tool_call', 'status_change', 'override', 'email_sent')),
    details JSONB NOT NULL DEFAULT '{}'::jsonb,
    override_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Ensure existing deployments allow 'email_sent' in audit_logs.action
ALTER TABLE public.audit_logs DROP CONSTRAINT IF EXISTS audit_logs_action_check;
ALTER TABLE public.audit_logs ADD CONSTRAINT audit_logs_action_check
    CHECK (action IN ('tool_call', 'status_change', 'override', 'email_sent'));

CREATE INDEX IF NOT EXISTS idx_audit_logs_ticket_id ON public.audit_logs (ticket_id, created_at ASC);

-- 4. Watchlist table
CREATE TABLE IF NOT EXISTS public.watchlist (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    entity_name TEXT NOT NULL,
    tax_id TEXT NOT NULL,
    bank_account TEXT NOT NULL,
    reason TEXT NOT NULL
);

-- Seed 3 mock blacklisted/sanctioned entities (idempotent)
DELETE FROM public.watchlist
WHERE tax_id IN ('29AAACB1234F1Z5', '94-3829104', '27AADCS9988K1Z2');

INSERT INTO public.watchlist (entity_name, tax_id, bank_account, reason) VALUES
    (
        'Blackstone Shell Trading Pvt Ltd',
        '29AAACB1234F1Z5',
        '998877665544',
        'OFAC / Sanctions List Match: Shell company flagged for wire-fraud diversion.'
    ),
    (
        'Meridian Offshore Holdings LLC',
        '94-3829104',
        '440019283746',
        'AML Enforcement Watchlist: Unverified offshore beneficial ownership.'
    ),
    (
        'Shadowline Logistics Corp',
        '27AADCS9988K1Z2',
        '112233445566',
        'Internal Fraud Blocklist: Repeated submission of forged tax certificates.'
    );

-- 5. Parsed Documents Cache (SHA-256 deduplication to avoid re-parsing identical files)
CREATE TABLE IF NOT EXISTS public.parsed_documents_cache (
    file_hash TEXT PRIMARY KEY,
    doc_type TEXT NOT NULL,
    extracted_data JSONB NOT NULL DEFAULT '{}'::jsonb,
    model_used TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 6. Mock Registry Tables (External KYC Sandbox Adapters)
CREATE TABLE IF NOT EXISTS public.gst_registry_mock (
    tax_id TEXT PRIMARY KEY,
    legal_name TEXT NOT NULL,
    trade_name TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'CANCELLED', 'SUSPENDED')),
    state TEXT NOT NULL
);

INSERT INTO public.gst_registry_mock (tax_id, legal_name, trade_name, status, state) VALUES
    ('29AABCN4821K1Z9', 'NovaGrid Systems Pvt Ltd', 'NovaGrid Systems Pvt Ltd', 'ACTIVE', 'Karnataka'),
    ('29AAACC5519R1Z8', 'CloudSpark Technologies Pvt Ltd', 'CloudSpark', 'ACTIVE', 'Karnataka'),
    ('27AAACC0000C1Z1', 'Defunct Shell Enterprises Pvt Ltd', 'Defunct Shell', 'CANCELLED', 'Maharashtra')
ON CONFLICT (tax_id) DO UPDATE SET
    legal_name = EXCLUDED.legal_name,
    trade_name = EXCLUDED.trade_name,
    status = EXCLUDED.status,
    state = EXCLUDED.state;

CREATE TABLE IF NOT EXISTS public.bank_registry_mock (
    bank_code TEXT PRIMARY KEY,
    bank_name TEXT NOT NULL,
    branch TEXT NOT NULL,
    account_number TEXT,
    verified_holder_name TEXT,
    status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'FROZEN'))
);

INSERT INTO public.bank_registry_mock (bank_code, bank_name, branch, account_number, verified_holder_name, status) VALUES
    ('HDFC0001234', 'HDFC Bank Ltd', 'Bellandur, Bengaluru', '50200048192034', 'NovaGrid Systems Pvt Ltd', 'ACTIVE'),
    ('KKBK0000421', 'Kotak Mahindra Bank', 'Indiranagar, Bengaluru', '771829304857', 'CloudSpark', 'ACTIVE'),
    ('SBIN0004512', 'State Bank of India', 'Kothrud, Pune', '309184756201', 'Rohan Verma', 'ACTIVE')
ON CONFLICT (bank_code) DO UPDATE SET
    bank_name = EXCLUDED.bank_name,
    branch = EXCLUDED.branch,
    account_number = EXCLUDED.account_number,
    verified_holder_name = EXCLUDED.verified_holder_name,
    status = EXCLUDED.status;

-- 7. Simulated Outbox: sent_emails
CREATE TABLE IF NOT EXISTS public.sent_emails (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ticket_id UUID REFERENCES public.tickets(id) ON DELETE CASCADE,
    ticket_code TEXT NOT NULL,
    recipient_email TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    email_type TEXT NOT NULL CHECK (email_type IN ('ACTION_REQUIRED', 'REJECTION_NOTICE', 'APPROVAL_CONFIRMATION')),
    delivery_status TEXT NOT NULL DEFAULT 'SIMULATED_SENT',
    sent_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_sent_emails_ticket_id ON public.sent_emails(ticket_id);
CREATE INDEX IF NOT EXISTS idx_sent_emails_sent_at ON public.sent_emails(sent_at DESC);

-- 8. Storage bucket: vendor-docs
INSERT INTO storage.buckets (id, name, public)
VALUES ('vendor-docs', 'vendor-docs', false)
ON CONFLICT (id) DO NOTHING;

-- Optional: Allow service_role full access (default in Supabase, explicit policy for clarity)
DROP POLICY IF EXISTS "Service role full access to vendor-docs" ON storage.objects;
CREATE POLICY "Service role full access to vendor-docs"
    ON storage.objects
    FOR ALL
    TO service_role
    USING (bucket_id = 'vendor-docs')
    WITH CHECK (bucket_id = 'vendor-docs');
