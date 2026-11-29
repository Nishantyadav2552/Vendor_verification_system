"""
Standalone script to generate realistic test PDFs into /mock_docs/
for all 5 Vendor Onboarding Verification demo scenarios.

Usage:
    python scripts/generate_mock_docs.py
"""

from datetime import date, timedelta
from pathlib import Path
from reportlab.lib import colors
from reportlab.lib.pagesizes import LETTER
from reportlab.lib.units import inch
from reportlab.pdfgen import canvas


ROOT_DIR = Path(__file__).resolve().parent.parent
MOCK_DOCS_DIR = ROOT_DIR / "mock_docs"


def _draw_header(
    c: canvas.Canvas,
    title: str,
    subtitle: str,
    accent: colors.Color = colors.HexColor("#1e3a8a"),
    badge: str = "OFFICIAL RECORD",
) -> float:
    width, height = LETTER
    c.setFillColor(accent)
    c.rect(0, height - 1.15 * inch, width, 1.15 * inch, fill=1, stroke=0)

    c.setFillColor(colors.white)
    c.setFont("Helvetica-Bold", 18)
    c.drawString(0.65 * inch, height - 0.58 * inch, title)
    c.setFont("Helvetica", 10)
    c.drawString(0.65 * inch, height - 0.85 * inch, subtitle)

    # Badge on top right
    c.setFillColor(colors.Color(1, 1, 1, alpha=0.18))
    c.roundRect(width - 2.3 * inch, height - 0.8 * inch, 1.7 * inch, 0.34 * inch, 4, fill=1, stroke=0)
    c.setFillColor(colors.white)
    c.setFont("Helvetica-Bold", 8.5)
    c.drawCentredString(width - 1.45 * inch, height - 0.67 * inch, badge)

    return height - 1.55 * inch


def _draw_kv_table(c: canvas.Canvas, start_y: float, rows: list[tuple[str, str]]) -> float:
    width, _ = LETTER
    y = start_y
    row_h = 0.36 * inch
    left_x = 0.65 * inch
    col_split = 2.9 * inch
    right_x = width - 0.65 * inch

    for idx, (label, value) in enumerate(rows):
        bg = colors.HexColor("#f8fafc") if idx % 2 == 0 else colors.white
        c.setFillColor(bg)
        c.setStrokeColor(colors.HexColor("#e2e8f0"))
        c.rect(left_x, y - row_h, right_x - left_x, row_h, fill=1, stroke=1)

        c.setFillColor(colors.HexColor("#475569"))
        c.setFont("Helvetica-Bold", 9.5)
        c.drawString(left_x + 10, y - 0.23 * inch, label)

        c.setFillColor(colors.HexColor("#0f172a"))
        c.setFont("Helvetica", 10)
        c.drawString(col_split, y - 0.23 * inch, value)
        y -= row_h

    return y - 0.25 * inch


def _draw_footer(c: canvas.Canvas, doc_ref: str) -> None:
    width, _ = LETTER
    c.setStrokeColor(colors.HexColor("#cbd5e1"))
    c.line(0.65 * inch, 0.85 * inch, width - 0.65 * inch, 0.85 * inch)
    c.setFillColor(colors.HexColor("#64748b"))
    c.setFont("Helvetica", 8)
    c.drawString(0.65 * inch, 0.62 * inch, f"Document Reference: {doc_ref}")
    c.drawRightString(width - 0.65 * inch, 0.62 * inch, "Electronically Generated Compliance Specimen")


def _draw_stamp_and_signature(
    c: canvas.Canvas,
    stamp_org: str,
    signatory_label: str = "Authorized Signatory",
    y_base: float = 1.45 * inch,
    unsigned: bool = False,
) -> None:
    width, _ = LETTER
    if unsigned:
        # Empty signature & stamp block for testing unsigned document detection
        c.saveState()
        c.setStrokeColor(colors.HexColor("#94a3b8"))
        c.setDash(3, 3)
        c.rect(width - 3.3 * inch, y_base - 0.25 * inch, 2.65 * inch, 0.95 * inch, fill=0, stroke=1)
        c.setDash()
        c.setFillColor(colors.HexColor("#64748b"))
        c.setFont("Helvetica", 8)
        c.drawCentredString(width - 1.97 * inch, y_base + 0.28 * inch, "[ SIGNATURE & STAMP BLOCK EMPTY ]")
        c.line(width - 3.05 * inch, y_base - 0.02 * inch, width - 0.9 * inch, y_base - 0.02 * inch)
        c.drawCentredString(width - 1.97 * inch, y_base - 0.17 * inch, signatory_label)
        c.restoreState()
        return

    # Vector Company / Bank Stamp (muted navy/blue ink)
    c.saveState()
    ink = colors.HexColor("#1e3a8a")
    c.setStrokeColor(ink)
    c.setFillColor(colors.Color(0.12, 0.23, 0.54, alpha=0.07))
    cx, cy = 1.85 * inch, y_base + 0.25 * inch
    c.setLineWidth(1.6)
    c.circle(cx, cy, 0.54 * inch, fill=1, stroke=1)
    c.setLineWidth(0.7)
    c.circle(cx, cy, 0.46 * inch, fill=0, stroke=1)
    c.setFillColor(ink)
    c.setFont("Helvetica-Bold", 6.5)
    c.drawCentredString(cx, cy + 0.16 * inch, "VERIFIED")
    c.setFont("Helvetica-Bold", 6)
    short_org = (stamp_org or "OFFICIAL")[:26].upper()
    c.drawCentredString(cx, cy - 0.02 * inch, short_org)
    c.setFont("Helvetica", 5.5)
    c.drawCentredString(cx, cy - 0.20 * inch, "OFFICIAL SEAL")
    c.restoreState()

    # Stylized handwritten-style vector signature above Authorized Signatory line
    c.saveState()
    sig_x = width - 2.95 * inch
    sig_y = y_base + 0.12 * inch
    c.setStrokeColor(colors.HexColor("#0f172a"))
    c.setLineWidth(1.4)
    p = c.beginPath()
    p.moveTo(sig_x, sig_y)
    p.curveTo(sig_x + 22, sig_y + 24, sig_x + 36, sig_y - 10, sig_x + 56, sig_y + 14)
    p.curveTo(sig_x + 74, sig_y + 28, sig_x + 88, sig_y - 4, sig_x + 114, sig_y + 10)
    p.curveTo(sig_x + 128, sig_y + 16, sig_x + 142, sig_y + 4, sig_x + 160, sig_y + 8)
    c.drawPath(p, stroke=1, fill=0)

    c.setLineWidth(0.8)
    c.setStrokeColor(colors.HexColor("#475569"))
    c.line(sig_x - 8, y_base - 0.02 * inch, sig_x + 170, y_base - 0.02 * inch)
    c.setFillColor(colors.HexColor("#334155"))
    c.setFont("Helvetica-Bold", 8.5)
    c.drawCentredString(sig_x + 81, y_base - 0.18 * inch, signatory_label)
    c.restoreState()


def create_gst_certificate(
    filepath: Path,
    legal_name: str,
    trade_name: str,
    gstin: str,
    address: str,
    reg_date: str,
) -> None:
    c = canvas.Canvas(str(filepath), pagesize=LETTER)
    y = _draw_header(
        c,
        "GOODS AND SERVICES TAX REGISTRATION CERTIFICATE",
        "Form GST REG-06 | Government of India",
        accent=colors.HexColor("#1e3a8a"),
        badge="TAX CERTIFICATE",
    )
    y = _draw_kv_table(
        c,
        y,
        [
            ("GSTIN / Registration Number", gstin),
            ("Legal Name of Business", legal_name),
            ("Trade Name / DBA", trade_name),
            ("Constitution of Business", "Private Limited Company"),
            ("Principal Place of Business", address),
            ("Date of Registration", reg_date),
            ("Taxpayer Status", "Active / Regular"),
        ],
    )
    c.setFillColor(colors.HexColor("#334155"))
    c.setFont("Helvetica", 9.5)
    c.drawString(
        0.65 * inch,
        y,
        "This certificate is issued under Section 25 of the Central Goods and Services Tax Act, 2017.",
    )
    _draw_stamp_and_signature(c, legal_name, "Tax Registrar / Authorized Signatory")
    _draw_footer(c, f"GST-{gstin}")
    c.save()


def create_cancelled_cheque(
    filepath: Path,
    account_holder: str,
    account_number: str,
    ifsc_code: str,
    bank_name: str,
    branch: str,
    account_type: str = "Current Account",
    unsigned: bool = False,
) -> None:
    c = canvas.Canvas(str(filepath), pagesize=LETTER)
    width, _ = LETTER
    y = _draw_header(
        c,
        f"{bank_name.upper()} — CANCELLED CHEQUE / BANK PROOF",
        f"Branch: {branch} | Verification Copy",
        accent=colors.HexColor("#0f766e"),
        badge="BANK PROOF",
    )

    # Cheque frame
    box_top = y
    box_h = 3.1 * inch
    c.setFillColor(colors.HexColor("#f0fdfa"))
    c.setStrokeColor(colors.HexColor("#0d9488"))
    c.setLineWidth(1.5)
    c.roundRect(0.65 * inch, box_top - box_h, width - 1.3 * inch, box_h, 8, fill=1, stroke=1)
    c.setLineWidth(1)

    c.setFillColor(colors.HexColor("#115e59"))
    c.setFont("Helvetica-Bold", 13)
    c.drawString(0.9 * inch, box_top - 0.42 * inch, bank_name)
    c.setFont("Helvetica", 9.5)
    c.drawString(0.9 * inch, box_top - 0.62 * inch, f"Branch: {branch} | IFSC Code: {ifsc_code}")

    c.setFillColor(colors.HexColor("#0f172a"))
    c.setFont("Helvetica", 10.5)
    c.drawString(0.9 * inch, box_top - 1.15 * inch, "Pay:  _________________________________________________")
    c.drawString(0.9 * inch, box_top - 1.55 * inch, f"Account Number:  {account_number}   ({account_type})")
    c.drawString(0.9 * inch, box_top - 1.9 * inch, f"IFSC / Bank Code: {ifsc_code}")

    c.setFont("Helvetica-Bold", 11)
    c.drawRightString(width - 0.9 * inch, box_top - 2.55 * inch, f"For {account_holder}")
    c.setFont("Helvetica", 8.5)
    c.drawRightString(width - 0.9 * inch, box_top - 2.75 * inch, "Authorised Signatory")

    # Diagonal CANCELLED watermark
    c.saveState()
    c.translate(width / 2, box_top - box_h / 2)
    c.rotate(22)
    c.setFillColor(colors.Color(0.85, 0.1, 0.1, alpha=0.22))
    c.setFont("Helvetica-Bold", 48)
    c.drawCentredString(0, -15, "CANCELLED")
    c.restoreState()

    y = box_top - box_h - 0.4 * inch
    _draw_kv_table(
        c,
        y,
        [
            ("Account Holder Name", account_holder),
            ("Account Number", account_number),
            ("IFSC Code", ifsc_code),
            ("Account Type", account_type),
        ],
    )
    _draw_stamp_and_signature(
        c,
        account_holder if not unsigned else "",
        f"For {account_holder} — Authorised Signatory",
        y_base=1.35 * inch,
        unsigned=unsigned,
    )
    _draw_footer(c, f"CHQ-{account_number}")
    c.save()


def create_iso_compliance_cert(
    filepath: Path,
    company_name: str,
    cert_number: str,
    issue_date: date,
    expiry_date: date,
    standard: str = "ISO/IEC 27001:2022 Information Security Management",
) -> None:
    c = canvas.Canvas(str(filepath), pagesize=LETTER)
    is_expired = expiry_date < date.today()
    y = _draw_header(
        c,
        "COMPLIANCE & CERTIFICATION RECORD",
        standard,
        accent=colors.HexColor("#312e81"),
        badge="COMPLIANCE CERT",
    )
    y = _draw_kv_table(
        c,
        y,
        [
            ("Certified Organization", company_name),
            ("Certificate Number", cert_number),
            ("Standard", standard),
            ("Scope", "Enterprise Cloud Infrastructure & Software Delivery"),
            ("Issue Date", issue_date.isoformat()),
            ("Expiry Date", expiry_date.isoformat()),
            ("Current Validity Note", "Expired - Renewal Required" if is_expired else "Valid & Active"),
        ],
    )
    c.setFillColor(colors.HexColor("#334155"))
    c.setFont("Helvetica", 9.5)
    c.drawString(
        0.65 * inch,
        y,
        f"Issued to {company_name}. Valid through {expiry_date.isoformat()} subject to surveillance audits.",
    )
    _draw_stamp_and_signature(c, company_name, "Compliance Lead / Certifying Officer")
    _draw_footer(c, cert_number)
    c.save()


def create_unrelated_brochure(filepath: Path, company_name: str) -> None:
    c = canvas.Canvas(str(filepath), pagesize=LETTER)
    y = _draw_header(
        c,
        f"{company_name.upper()} — 2026 PRODUCT BROCHURE",
        "Annual Marketing Catalog & Solutions Overview",
        accent=colors.HexColor("#be123c"),
        badge="MARKETING",
    )
    c.setFillColor(colors.HexColor("#0f172a"))
    c.setFont("Helvetica-Bold", 14)
    c.drawString(0.65 * inch, y, "Accelerate Your Enterprise Workflow")
    c.setFont("Helvetica", 10.5)
    lines = [
        f"Welcome to {company_name}'s 2026 Solutions Showcase!",
        "We offer modular logistics, fleet analytics, and 24/7 customer support.",
        "Contact sales@example.com for pricing tiers, volume discounts, and demos.",
        "",
        "Note: This document is a promotional brochure and does not contain",
        "regulatory compliance, tax registration, or banking verification details.",
    ]
    y -= 0.35 * inch
    for line in lines:
        c.drawString(0.65 * inch, y, line)
        y -= 0.25 * inch
    _draw_footer(c, "MKT-BROCHURE-2026")
    c.save()


def generate_all() -> None:
    today = date.today()
    valid_expiry = today + timedelta(days=540)
    expired_date = today - timedelta(days=185)  # ~6 months ago

    # 1. Happy Path (India) - NovaGrid Systems Pvt Ltd
    s1 = MOCK_DOCS_DIR / "1_happy_path_novagrid"
    s1.mkdir(parents=True, exist_ok=True)
    create_gst_certificate(
        s1 / "tax_cert_novagrid.pdf",
        legal_name="NovaGrid Systems Pvt Ltd",
        trade_name="NovaGrid Systems Pvt Ltd",
        gstin="29AABCN4821K1Z9",
        address="42 Outer Ring Road, Bellandur, Bengaluru, Karnataka 560103",
        reg_date="2021-04-12",
    )
    create_cancelled_cheque(
        s1 / "bank_proof_novagrid.pdf",
        account_holder="NovaGrid Systems Pvt Ltd",
        account_number="50200048192034",
        ifsc_code="HDFC0001234",
        bank_name="HDFC Bank Ltd",
        branch="Bellandur, Bengaluru",
    )
    create_iso_compliance_cert(
        s1 / "compliance_iso_novagrid.pdf",
        company_name="NovaGrid Systems Pvt Ltd",
        cert_number="ISO-27001-NG-8842",
        issue_date=today - timedelta(days=180),
        expiry_date=valid_expiry,
    )

    # 2. Edge Case 1 - Beneficiary Fraud (Apex Tech Solutions vs Rohan Verma Personal Account)
    s2 = MOCK_DOCS_DIR / "2_beneficiary_fraud_apextech"
    s2.mkdir(parents=True, exist_ok=True)
    create_gst_certificate(
        s2 / "tax_cert_apextech.pdf",
        legal_name="Apex Tech Solutions Pvt Ltd",
        trade_name="Apex Tech Solutions Pvt Ltd",
        gstin="27AAACA7712M1Z4",
        address="Plot 18, Hinjawadi Phase II, Pune, Maharashtra 411057",
        reg_date="2020-08-03",
    )
    create_cancelled_cheque(
        s2 / "bank_proof_rohan_personal.pdf",
        account_holder="Rohan Verma",
        account_number="309184756201",
        ifsc_code="SBIN0004512",
        bank_name="State Bank of India",
        branch="Kothrud, Pune",
        account_type="Personal Savings Account",
    )
    create_iso_compliance_cert(
        s2 / "compliance_iso_apextech.pdf",
        company_name="Apex Tech Solutions Pvt Ltd",
        cert_number="ISO-27001-AX-3109",
        issue_date=today - timedelta(days=120),
        expiry_date=valid_expiry,
    )

    # 3. Edge Case 2 - Jurisdiction Conflict (Valid India docs, vendor enters US Tax ID & bad IFSC)
    s3 = MOCK_DOCS_DIR / "3_jurisdiction_conflict_verve"
    s3.mkdir(parents=True, exist_ok=True)
    create_gst_certificate(
        s3 / "tax_cert_verve.pdf",
        legal_name="Verve Industrial Components Pvt Ltd",
        trade_name="Verve Industrial Components Pvt Ltd",
        gstin="33AAACV9102D1Z7",
        address="19 Guindy Industrial Estate, Chennai, Tamil Nadu 600032",
        reg_date="2019-11-19",
    )
    create_cancelled_cheque(
        s3 / "bank_proof_verve.pdf",
        account_holder="Verve Industrial Components Pvt Ltd",
        account_number="918020045128901",
        ifsc_code="ICIC0000842",
        bank_name="ICICI Bank Ltd",
        branch="Guindy, Chennai",
    )
    create_iso_compliance_cert(
        s3 / "compliance_iso_verve.pdf",
        company_name="Verve Industrial Components Pvt Ltd",
        cert_number="ISO-9001-VV-5521",
        issue_date=today - timedelta(days=90),
        expiry_date=valid_expiry,
    )

    # 4. Edge Case 3 - Expired / Wrong Doc (Valid Tax & Bank, Expired Compliance + Unrelated Brochure)
    s4 = MOCK_DOCS_DIR / "4_expired_wrong_doc_kinetix"
    s4.mkdir(parents=True, exist_ok=True)
    create_gst_certificate(
        s4 / "tax_cert_kinetix.pdf",
        legal_name="Kinetix Freight Services Pvt Ltd",
        trade_name="Kinetix Freight Services Pvt Ltd",
        gstin="07AAACK6391P1Z3",
        address="88 Okhla Industrial Area Phase III, New Delhi 110020",
        reg_date="2022-01-15",
    )
    create_cancelled_cheque(
        s4 / "bank_proof_kinetix.pdf",
        account_holder="Kinetix Freight Services Pvt Ltd",
        account_number="604918273645",
        ifsc_code="UTIB0000391",
        bank_name="Axis Bank Ltd",
        branch="Okhla, New Delhi",
    )
    create_iso_compliance_cert(
        s4 / "compliance_expired_kinetix.pdf",
        company_name="Kinetix Freight Services Pvt Ltd",
        cert_number="ISO-27001-KX-1120",
        issue_date=expired_date - timedelta(days=365),
        expiry_date=expired_date,
    )
    create_unrelated_brochure(
        s4 / "unrelated_brochure_kinetix.pdf",
        company_name="Kinetix Freight Services Pvt Ltd",
    )

    # 5. Edge Case 4 - DBA / Legal Name Nuance (CloudSpark vs CloudSpark Technologies Pvt Ltd)
    s5 = MOCK_DOCS_DIR / "5_dba_nuance_cloudspark"
    s5.mkdir(parents=True, exist_ok=True)
    create_gst_certificate(
        s5 / "tax_cert_cloudspark.pdf",
        legal_name="CloudSpark Technologies Pvt Ltd",
        trade_name="CloudSpark",
        gstin="29AAACC5519R1Z8",
        address="101 Indiranagar 100 Feet Rd, Bengaluru, Karnataka 560038",
        reg_date="2023-03-22",
    )
    create_cancelled_cheque(
        s5 / "bank_proof_cloudspark.pdf",
        account_holder="CloudSpark",
        account_number="771829304857",
        ifsc_code="KKBK0000421",
        bank_name="Kotak Mahindra Bank",
        branch="Indiranagar, Bengaluru",
    )
    create_iso_compliance_cert(
        s5 / "compliance_iso_cloudspark.pdf",
        company_name="CloudSpark Technologies Pvt Ltd",
        cert_number="ISO-27001-CS-7740",
        issue_date=today - timedelta(days=60),
        expiry_date=valid_expiry,
    )

    # 6. Unsigned Bank Proof specimen for testing MISSING_STAMP_SIGNATURE detection
    create_cancelled_cheque(
        MOCK_DOCS_DIR / "unsigned_bank_proof.pdf",
        account_holder="NovaGrid Systems Pvt Ltd",
        account_number="50200048192034",
        ifsc_code="HDFC0001234",
        bank_name="HDFC Bank Ltd",
        branch="Bellandur, Bengaluru",
        unsigned=True,
    )

    print(f"Generated mock PDFs in: {MOCK_DOCS_DIR}")


if __name__ == "__main__":
    generate_all()
