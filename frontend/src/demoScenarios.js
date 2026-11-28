export const DEMO_SCENARIOS = [
  {
    id: 'happy_path',
    label: '1. Happy Path (NovaGrid Systems — India)',
    badge: 'Auto-Approve',
    badgeTone: 'emerald',
    vendorId: 'VND-NOVAGRID-01',
    formData: {
      legal_name: 'NovaGrid Systems Pvt Ltd',
      country: 'India',
      tax_id: '29AABCN4821K1Z9',
      bank_account: '50200048192034',
      bank_code: 'HDFC0001234',
      contact_email: 'finance@novagrid.in',
    },
    expectedOutcome: 'All 5 checks pass -> Auto-Approved (LOW risk).',
    mockFilesHint:
      'Upload from mock_docs/1_happy_path_novagrid/: tax_cert_novagrid.pdf, bank_proof_novagrid.pdf, compliance_iso_novagrid.pdf',
  },
  {
    id: 'beneficiary_fraud',
    label: '2. Beneficiary Fraud (Apex Tech vs Rohan Verma)',
    badge: 'Hard Reject',
    badgeTone: 'rose',
    vendorId: 'VND-APEXTECH-02',
    formData: {
      legal_name: 'Apex Tech Solutions Pvt Ltd',
      country: 'India',
      tax_id: '27AAACA7712M1Z4',
      bank_account: '309184756201',
      bank_code: 'SBIN0004512',
      contact_email: 'accounts@apextech.in',
    },
    expectedOutcome:
      'Bank proof belongs to personal savings account "Rohan Verma" -> Immediate REJECTED (HIGH risk), no clarification loop.',
    mockFilesHint:
      'Upload from mock_docs/2_beneficiary_fraud_apextech/: tax_cert_apextech.pdf, bank_proof_rohan_personal.pdf, compliance_iso_apextech.pdf',
  },
  {
    id: 'jurisdiction_conflict',
    label: '3. Jurisdiction / Format Conflict (Verve Industrial)',
    badge: 'Fixable Loop',
    badgeTone: 'amber',
    vendorId: 'VND-VERVE-03',
    formData: {
      legal_name: 'Verve Industrial Components Pvt Ltd',
      country: 'India',
      tax_id: '12-3456789',
      bank_account: '918020045128901',
      bank_code: 'ICIC000',
      contact_email: 'compliance@verveind.in',
    },
    expectedOutcome:
      'India selected with malformed US-style EIN & truncated IFSC -> Clarification fix_widget prompts for valid GSTIN (33AAACV9102D1Z7) & IFSC (ICIC0000842).',
    mockFilesHint:
      'Upload from mock_docs/3_jurisdiction_conflict_verve/: tax_cert_verve.pdf, bank_proof_verve.pdf, compliance_iso_verve.pdf',
  },
  {
    id: 'expired_wrong_doc',
    label: '4. Expired / Wrong Doc (Kinetix Freight)',
    badge: 'Re-upload Loop',
    badgeTone: 'amber',
    vendorId: 'VND-KINETIX-04',
    formData: {
      legal_name: 'Kinetix Freight Services Pvt Ltd',
      country: 'India',
      tax_id: '07AAACK6391P1Z3',
      bank_account: '604918273645',
      bank_code: 'UTIB0000391',
      contact_email: 'ops@kinetixfreight.in',
    },
    expectedOutcome:
      'Expired ISO cert (or unrelated brochure PDF) -> Clarification fix_widget asks for valid compliance cert; skipping routes to PENDING (MEDIUM risk).',
    mockFilesHint:
      'Upload from mock_docs/4_expired_wrong_doc_kinetix/: tax_cert_kinetix.pdf, bank_proof_kinetix.pdf, compliance_expired_kinetix.pdf (or unrelated_brochure_kinetix.pdf)',
  },
  {
    id: 'dba_nuance',
    label: '5. DBA / Legal Name Nuance (CloudSpark)',
    badge: 'Pending Low Risk',
    badgeTone: 'indigo',
    vendorId: 'VND-CLOUDSPARK-05',
    formData: {
      legal_name: 'CloudSpark',
      country: 'India',
      tax_id: '29AAACC5519R1Z8',
      bank_account: '771829304857',
      bank_code: 'KKBK0000421',
      contact_email: 'billing@cloudspark.io',
    },
    expectedOutcome:
      'Form & bank proof say "CloudSpark", Tax Cert says "CloudSpark Technologies Pvt Ltd" -> SOFT_VARIATION -> routes to PENDING (LOW risk) for Human Reviewer override.',
    mockFilesHint:
      'Upload from mock_docs/5_dba_nuance_cloudspark/: tax_cert_cloudspark.pdf, bank_proof_cloudspark.pdf, compliance_iso_cloudspark.pdf',
  },
]
