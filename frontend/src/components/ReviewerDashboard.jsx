import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  AlertCircle,
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  Eye,
  FileCheck,
  FileSearch,
  FileText,
  Filter,
  History,
  Loader2,
  Mail,
  Maximize2,
  RefreshCw,
  Search,
  Send,
  Trash2,
  UserCheck,
  X,
  XCircle,
} from 'lucide-react'
import {
  deleteTicket,
  downloadAuditCertificatePdf,
  getTicketDetail,
  getTicketDocumentUrl,
  listSentEmails,
  listTickets,
  overrideTicket,
  resendTicketEmail,
} from '../api'
import DocumentPreviewModal from './DocumentPreviewModal'
import { RiskBadge, StatusBadge } from './StatusBadges'

function splitEmailDraft(rawDraft, fallbackSubject = '') {
  const text = (rawDraft || '').trim()
  if (!text) return { subject: fallbackSubject, body: '' }
  const lines = text.split('\n')
  const first = (lines[0] || '').trim()
  if (first.toLowerCase().startsWith('subject:')) {
    return {
      subject: first.slice(8).trim() || fallbackSubject,
      body: lines.slice(1).join('\n').trimStart(),
    }
  }
  return { subject: fallbackSubject, body: text }
}

function EmailTypeBadge({ type }) {
  const styles = {
    ACTION_REQUIRED: 'border-amber-200 bg-amber-50 text-amber-700',
    REJECTION_NOTICE: 'border-rose-200 bg-rose-50 text-rose-700',
    APPROVAL_CONFIRMATION: 'border-emerald-200 bg-emerald-50 text-emerald-700',
  }
  const labels = {
    ACTION_REQUIRED: 'Action Required',
    REJECTION_NOTICE: 'Rejection Notice',
    APPROVAL_CONFIRMATION: 'Approval Confirmation',
  }
  return (
    <span
      className={`inline-flex items-center rounded-md border px-2 py-0.5 font-mono text-xs font-medium ${
        styles[type] || 'border-[#E5E7EB] bg-[#F8F9FA] text-[#6B7280]'
      }`}
    >
      {labels[type] || type || 'NOTICE'}
    </span>
  )
}

function formatDate(iso) {
  if (!iso) return '—'
  try {
    return new Date(iso).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    return iso
  }
}

function buildComparisonRows(ticket) {
  const sub = ticket?.submitted_data || {}
  const extRaw = ticket?.extracted_data || {}
  const tax = extRaw.tax_cert || {}
  const bank = extRaw.bank_proof || {}
  const comp = extRaw.compliance_doc || {}
  const toolResults = extRaw._tool_results || {}
  const cv = toolResults.cross_verify_fields || {}
  const cvMap = {}
  for (const item of cv.comparisons || []) {
    cvMap[item.field] = item
  }

  const expiryResult = toolResults.check_document_expiry || {}
  const jurResult = toolResults.validate_jurisdiction_format || {}

  const inferClassification = (fieldKey, subVal, extVal) => {
    if (cvMap[fieldKey]?.classification) {
      return cvMap[fieldKey].classification
    }
    if (!subVal && !extVal) return 'EXACT_MATCH'
    if (String(subVal || '').trim().toLowerCase() === String(extVal || '').trim().toLowerCase()) {
      return 'EXACT_MATCH'
    }
    return 'SOFT_VARIATION'
  }

  return [
    {
      label: 'Legal / Trade Name',
      submitted: sub.legal_name || '—',
      extracted:
        tax.entity_name && tax.trade_name && tax.entity_name !== tax.trade_name
          ? `${tax.entity_name} (DBA: ${tax.trade_name})`
          : tax.entity_name || comp.entity_name || '—',
      classification: inferClassification('legal_name', sub.legal_name, tax.entity_name),
      reason: cvMap.legal_name?.reason || '',
    },
    {
      label: 'Account Holder',
      submitted: sub.legal_name || '—',
      extracted: bank.account_holder_name || '—',
      classification: inferClassification(
        'account_holder_name',
        sub.legal_name,
        bank.account_holder_name
      ),
      reason: cvMap.account_holder_name?.reason || '',
    },
    {
      label: 'Tax ID',
      submitted: sub.tax_id || '—',
      extracted: tax.tax_id || '—',
      classification:
        jurResult.tax_id_valid === false
          ? 'SOFT_VARIATION'
          : inferClassification('tax_id', sub.tax_id, tax.tax_id),
      reason:
        cvMap.tax_id?.reason ||
        (jurResult.tax_id_valid === false ? 'Submitted Tax ID failed jurisdiction format regex.' : ''),
    },
    {
      label: 'Bank Account #',
      submitted: sub.bank_account || '—',
      extracted: bank.account_number || '—',
      classification: inferClassification('bank_account', sub.bank_account, bank.account_number),
      reason: cvMap.bank_account?.reason || '',
    },
    {
      label: 'Bank Code',
      submitted: sub.bank_code || '—',
      extracted: bank.bank_code || '—',
      classification:
        jurResult.bank_code_valid === false
          ? 'SOFT_VARIATION'
          : inferClassification('bank_code', sub.bank_code, bank.bank_code),
      reason:
        cvMap.bank_code?.reason ||
        (jurResult.bank_code_valid === false ? 'Submitted Bank Code failed jurisdiction format regex.' : ''),
    },
    {
      label: 'Compliance Cert',
      submitted: 'Valid & Unexpired',
      extracted:
        comp.matches_expected_type === false
          ? `Wrong doc (${comp.classified_type})`
          : comp.expiry_date
          ? `Expires ${comp.expiry_date}`
          : 'Missing expiry',
      classification:
        comp.matches_expected_type === false || expiryResult.passed === false
          ? 'HARD_CONFLICT'
          : 'EXACT_MATCH',
      reason: expiryResult.message || comp.notes || '',
    },
  ]
}

export default function ReviewerDashboard() {
  const [tickets, setTickets] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [statusFilter, setStatusFilter] = useState('ALL')
  const [riskFilter, setRiskFilter] = useState('ALL')
  const [searchTerm, setSearchTerm] = useState('')

  const [selectedTicketId, setSelectedTicketId] = useState(null)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState('')
  const [detailData, setDetailData] = useState(null)
  const [overrideReason, setOverrideReason] = useState('')
  const [overrideError, setOverrideError] = useState('')
  const [overrideBusy, setOverrideBusy] = useState(false)
  const [copiedEmail, setCopiedEmail] = useState(false)
  const [inspectorTab, setInspectorTab] = useState('comparison')
  const [previewDoc, setPreviewDoc] = useState(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [certBusy, setCertBusy] = useState(false)

  const [activeView, setActiveView] = useState('tickets')
  const [emails, setEmails] = useState([])
  const [emailsLoading, setEmailsLoading] = useState(false)
  const [emailsError, setEmailsError] = useState('')
  const [selectedEmail, setSelectedEmail] = useState(null)
  const [resendSubject, setResendSubject] = useState('')
  const [resendBody, setResendBody] = useState('')
  const [resendBusy, setResendBusy] = useState(false)
  const [toastMessage, setToastMessage] = useState('')

  const showToast = useCallback((msg) => {
    setToastMessage(msg)
    setTimeout(() => {
      setToastMessage((prev) => (prev === msg ? '' : prev))
    }, 3500)
  }, [])

  const fetchEmails = useCallback(async () => {
    setEmailsLoading(true)
    setEmailsError('')
    try {
      const res = await listSentEmails()
      setEmails(res.emails || [])
    } catch (err) {
      setEmailsError(err.message || 'Failed to load sent emails.')
    } finally {
      setEmailsLoading(false)
    }
  }, [])

  const loadTicketDetail = useCallback(async (ticketId, openOverlay = false) => {
    setSelectedTicketId(ticketId)
    if (openOverlay) setDrawerOpen(true)
    setDetailLoading(true)
    setDetailError('')
    setOverrideReason('')
    setOverrideError('')
    try {
      const res = await getTicketDetail(ticketId)
      setDetailData(res)
      const latestSent = res?.sent_emails?.[0]
      if (latestSent) {
        setResendSubject(latestSent.subject || '')
        setResendBody(latestSent.body || '')
      } else {
        const parsed = splitEmailDraft(
          res?.ticket?.vendor_email_draft || '',
          `Vendor Onboarding Update — ${res?.ticket?.ticket_code || ''}`
        )
        setResendSubject(parsed.subject)
        setResendBody(parsed.body)
      }
    } catch (err) {
      setDetailError(err.message || 'Failed to load ticket inspection details.')
    } finally {
      setDetailLoading(false)
    }
  }, [])

  const fetchTickets = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const res = await listTickets({ status: statusFilter, riskLevel: riskFilter })
      const rows = res.tickets || []
      setTickets(rows)
      if (rows.length > 0) {
        const preferred = rows.find((r) => r.status === 'PENDING') || rows[0]
        setSelectedTicketId((prev) => {
          const stillExists = prev && rows.some((r) => r.id === prev)
          const targetId = stillExists ? prev : preferred.id
          loadTicketDetail(targetId, false)
          return targetId
        })
      } else {
        setSelectedTicketId(null)
        setDetailData(null)
      }
    } catch (err) {
      setError(err.message || 'Failed to load tickets.')
    } finally {
      setLoading(false)
    }
  }, [statusFilter, riskFilter, loadTicketDetail])

  useEffect(() => {
    fetchTickets()
  }, [fetchTickets])

  useEffect(() => {
    if (activeView === 'outbox') {
      fetchEmails()
    }
  }, [activeView, fetchEmails])

  const handleResendEmail = async () => {
    if (!detailData?.ticket?.id) return
    setResendBusy(true)
    try {
      const res = await resendTicketEmail(detailData.ticket.id, {
        subject: resendSubject.trim(),
        body: resendBody.trim(),
      })
      const refreshed = await getTicketDetail(detailData.ticket.id)
      setDetailData(refreshed)
      if (activeView === 'outbox') {
        await fetchEmails()
      }
      showToast(`Simulated email resent to ${res?.email?.recipient_email || 'vendor'}`)
    } catch (err) {
      setDetailError(err.message || 'Failed to resend email.')
    } finally {
      setResendBusy(false)
    }
  }

  const handleDeleteTicket = async (ticketId) => {
    if (!ticketId) return
    setDeleteBusy(true)
    setError('')
    try {
      await deleteTicket(ticketId)
      setConfirmDeleteId(null)
      if (selectedTicketId === ticketId) {
        setSelectedTicketId(null)
        setDetailData(null)
        setDrawerOpen(false)
      }
      await fetchTickets()
    } catch (err) {
      setError(err.message || 'Failed to delete ticket.')
    } finally {
      setDeleteBusy(false)
    }
  }

  const handleOverride = async (newStatus) => {
    if (!selectedTicketId) return
    const trimmed = overrideReason.trim()
    if (trimmed.length < 3) {
      setOverrideError('Please enter a mandatory audit reason (at least 3 characters) before overriding.')
      return
    }
    setOverrideError('')
    setOverrideBusy(true)
    try {
      await overrideTicket(selectedTicketId, {
        newStatus,
        overrideReason: trimmed,
      })
      setOverrideReason('')
      const refreshed = await getTicketDetail(selectedTicketId)
      setDetailData(refreshed)
      await fetchTickets()
    } catch (err) {
      setOverrideError(err.message || 'Failed to apply human override.')
    } finally {
      setOverrideBusy(false)
    }
  }

  const filteredTickets = useMemo(() => {
    const q = searchTerm.trim().toLowerCase()
    if (!q) return tickets
    return tickets.filter((t) => {
      const legal = (t.submitted_data?.legal_name || '').toLowerCase()
      return (
        (t.ticket_code || '').toLowerCase().includes(q) ||
        (t.vendor_id || '').toLowerCase().includes(q) ||
        legal.includes(q)
      )
    })
  }, [tickets, searchTerm])

  const kpis = useMemo(() => {
    const total = tickets.length
    const approved = tickets.filter((t) => t.status === 'APPROVED').length
    const pending = tickets.filter((t) => t.status === 'PENDING').length
    const rejected = tickets.filter((t) => t.status === 'REJECTED').length
    return { total, approved, pending, rejected }
  }, [tickets])

  const comparisonRows = useMemo(
    () => (detailData?.ticket ? buildComparisonRows(detailData.ticket) : []),
    [detailData]
  )

  const renderInspectorBody = (compact = false) => {
    if (detailLoading) {
      return (
        <div className="flex flex-1 flex-col items-center justify-center py-12 text-[#6B7280]">
          <Loader2 className="h-5 w-5 animate-spin text-[#111827] mb-2" />
          <p className="text-xs">Loading audit logs &amp; comparison...</p>
        </div>
      )
    }

    if (detailError) {
      return (
        <div className="m-4 rounded-md border border-rose-200 bg-rose-50 p-3 text-xs text-rose-700">
          {detailError}
        </div>
      )
    }

    if (!detailData?.ticket) {
      return (
        <div className="flex flex-1 flex-col items-center justify-center p-6 text-center space-y-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-md border border-[#E5E7EB] bg-[#F8F9FA] text-[#6B7280]">
            <FileSearch className="h-5 w-5" />
          </div>
          <div>
            <p className="text-sm font-semibold text-[#111827]">No Ticket Selected</p>
            <p className="text-xs text-[#6B7280] mt-1 max-w-xs">
              Select a ticket from the queue—or submit a test scenario in the Vendor Portal—to inspect comparisons and audit controls.
            </p>
          </div>
          <Link
            to="/vendor"
            className="inline-flex items-center gap-1.5 rounded-md bg-[#111827] px-3.5 py-2 text-xs font-medium text-white hover:bg-[#1F2937]"
          >
            Open Vendor Portal
            <ArrowRight className="h-3.5 w-3.5" />
          </Link>
        </div>
      )
    }

    const t = detailData.ticket
    const uploadedFiles = t.submitted_data?.uploaded_files || {}
    const docSlots = ['tax_cert', 'bank_proof', 'compliance_doc'].filter(
      (slot) => Boolean(uploadedFiles[slot])
    )

    return (
      <div className="flex flex-1 min-h-0 flex-col">
        {/* Clickable Uploaded Documents Strip */}
        {docSlots.length > 0 && (
          <div className="shrink-0 flex flex-wrap items-center gap-2 border-b border-[#D1D5DB] bg-[#F8FAFC] px-4 py-2">
            <span className="text-xs font-semibold uppercase tracking-wider text-[#6B7280]">
              Documents:
            </span>
            {docSlots.map((slot) => {
              const rawPath = uploadedFiles[slot]
              const filename = String(rawPath).split('/').pop() || `${slot}.pdf`
              return (
                <button
                  key={slot}
                  type="button"
                  onClick={() =>
                    setPreviewDoc({
                      slot,
                      filename,
                      subtitle: `${t.ticket_code} • ${t.vendor_id}`,
                      url: getTicketDocumentUrl(t.id, slot),
                    })
                  }
                  className="inline-flex items-center gap-1.5 rounded-md border border-[#D1D5DB] bg-white px-2.5 py-1 text-xs font-medium text-[#111827] shadow-[0_1px_2px_rgba(17,24,39,0.04)] hover:border-[#111827] hover:bg-gray-50"
                  title={`Review ${filename}`}
                >
                  <FileText className="h-3 w-3 text-[#6B7280]" />
                  <span className="font-mono text-xs">{slot}</span>
                  <Eye className="h-3 w-3 text-[#6B7280]" />
                </button>
              )
            })}
          </div>
        )}

        {/* Inspector Tabs */}
        <div className="shrink-0 flex items-center gap-1 border-b border-[#D1D5DB] bg-[#F8FAFC] px-4 py-2">
          {[
            { id: 'comparison', label: 'Submitted vs. Extracted' },
            { id: 'trace', label: `Audit Trace (${detailData.audit_logs?.length || 0})` },
            { id: 'email', label: 'Vendor Communication' },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setInspectorTab(tab.id)}
              className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                inspectorTab === tab.id
                  ? 'bg-white text-[#111827] shadow-xs border border-[#E5E7EB]'
                  : 'text-[#6B7280] hover:text-[#111827] border border-transparent'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* Scrollable Tab Content */}
        <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4">
          {inspectorTab === 'comparison' && (
            <div className="space-y-3">
              <div className="overflow-hidden rounded-md border border-[#E5E7EB]">
                <table className="min-w-full divide-y divide-[#E5E7EB] text-xs">
                  <thead className="bg-[#F8F9FA] text-[#6B7280] font-medium">
                    <tr>
                      <th className="px-3 py-2 text-left">Field</th>
                      <th className="px-3 py-2 text-left">Submitted</th>
                      <th className="px-3 py-2 text-left">Extracted</th>
                      <th className="px-3 py-2 text-left">Match</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E5E7EB] bg-white">
                    {comparisonRows.map((row) => {
                      const cellTint =
                        row.classification === 'HARD_CONFLICT'
                          ? 'bg-rose-50/60'
                          : row.classification === 'SOFT_VARIATION'
                          ? 'bg-amber-50/50'
                          : ''
                      const badgeCls =
                        row.classification === 'HARD_CONFLICT'
                          ? 'bg-rose-50 text-rose-700 border-rose-200'
                          : row.classification === 'SOFT_VARIATION'
                          ? 'bg-amber-50 text-amber-700 border-amber-200'
                          : 'bg-emerald-50 text-emerald-700 border-emerald-200'

                      return (
                        <tr key={row.label} className={cellTint}>
                          <td className="px-3 py-2 font-medium text-[#111827]">{row.label}</td>
                          <td className="px-3 py-2 font-mono text-xs text-[#6B7280] break-all">
                            {row.submitted}
                          </td>
                          <td className="px-3 py-2 font-mono text-xs text-[#111827] break-all">
                            {row.extracted}
                          </td>
                          <td className="px-3 py-2">
                            <span
                              className={`inline-block rounded-md border px-1.5 py-0.5 font-mono text-xs font-medium ${badgeCls}`}
                            >
                              {row.classification}
                            </span>
                            {!compact && row.reason && (
                              <p className="mt-1 text-xs text-[#6B7280]">{row.reason}</p>
                            )}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>

              {/* Document Authenticity (Stamp & Signature) */}
              {['tax_cert', 'bank_proof', 'compliance_doc'].some(
                (slot) => t.extracted_data?.[slot]?.visual_authenticity
              ) && (
                <div className="rounded-md border border-[#E5E7EB] bg-white overflow-hidden">
                  <div className="border-b border-[#E5E7EB] bg-[#F8F9FA] px-3 py-2">
                    <span className="text-xs font-semibold uppercase tracking-wider text-[#6B7280]">
                      Document Authenticity (Stamp &amp; Signature)
                    </span>
                  </div>
                  <div className="divide-y divide-[#E5E7EB]">
                    {['tax_cert', 'bank_proof', 'compliance_doc'].map((slot) => {
                      const va = t.extracted_data?.[slot]?.visual_authenticity
                      if (!va) return null
                      return (
                        <div
                          key={slot}
                          className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                        >
                          <span className="font-mono font-medium text-[#111827]">{slot}</span>
                          <div className="flex flex-wrap items-center gap-2">
                            <span
                              className={`rounded border px-1.5 py-0.5 font-mono text-xs ${
                                va.has_signature
                                  ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                                  : 'border-amber-200 bg-amber-50 text-amber-700'
                              }`}
                            >
                              Signature: {va.has_signature ? 'Detected' : 'Missing'}
                            </span>
                            <span
                              className={`rounded border px-1.5 py-0.5 font-mono text-xs ${
                                va.has_stamp_or_seal
                                  ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                                  : 'border-amber-200 bg-amber-50 text-amber-700'
                              }`}
                            >
                              Stamp: {va.has_stamp_or_seal ? 'Detected' : 'Missing'}
                            </span>
                            {va.stamp_text && (
                              <span className="rounded border border-[#E5E7EB] bg-[#F8F9FA] px-1.5 py-0.5 font-mono text-xs text-[#111827]">
                                {va.stamp_text}
                              </span>
                            )}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </div>
              )}

              {/* Government & Banking Diagnostics */}
              {(t.extracted_data?._tool_results?.verify_gst_registry ||
                t.extracted_data?._tool_results?.verify_bank_registry) && (
                <div className="rounded-md border border-[#E5E7EB] bg-white overflow-hidden">
                  <div className="border-b border-[#E5E7EB] bg-[#F8F9FA] px-3 py-2">
                    <span className="text-xs font-semibold uppercase tracking-wider text-[#6B7280]">
                      Government &amp; Banking Diagnostics
                    </span>
                  </div>
                  <div className="grid grid-cols-1 gap-2.5 p-3 sm:grid-cols-2 text-xs">
                    {(() => {
                      const gst = t.extracted_data?._tool_results?.verify_gst_registry
                      const gstMeta = gst?.metadata || {}
                      const bank = t.extracted_data?._tool_results?.verify_bank_registry
                      const bankMeta = bank?.metadata || {}
                      return (
                        <>
                          <div>
                            <span className="block text-[10px] uppercase tracking-wider text-[#6B7280]">
                              GSTIN Mod-36 Checksum
                            </span>
                            {gstMeta.checksum_valid === true ? (
                              <span className="mt-0.5 inline-block rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 font-mono text-xs font-medium text-emerald-700">
                                Valid
                              </span>
                            ) : gstMeta.checksum_valid === false ? (
                              <span className="mt-0.5 inline-block rounded border border-rose-200 bg-rose-50 px-1.5 py-0.5 font-mono text-xs font-medium text-rose-700">
                                Invalid
                              </span>
                            ) : (
                              <span className="mt-0.5 inline-block font-mono text-xs text-[#6B7280]">
                                N/A
                              </span>
                            )}
                          </div>

                          <div>
                            <span className="block text-[10px] uppercase tracking-wider text-[#6B7280]">
                              Decoded Jurisdiction
                            </span>
                            <span className="mt-0.5 block font-mono text-xs font-medium text-[#111827]">
                              {gstMeta.state_name && gstMeta.state_code
                                ? `${gstMeta.state_name} (${gstMeta.state_code})`
                                : '—'}
                            </span>
                          </div>

                          <div>
                            <span className="block text-[10px] uppercase tracking-wider text-[#6B7280]">
                              PAN Entity Category
                            </span>
                            <span className="mt-0.5 block font-mono text-xs font-medium text-[#111827]">
                              {gstMeta.pan_entity && gstMeta.pan_char
                                ? `${gstMeta.pan_entity} (${gstMeta.pan_char})`
                                : '—'}
                            </span>
                          </div>

                          <div>
                            <span className="block text-[10px] uppercase tracking-wider text-[#6B7280]">
                              Resolved Bank &amp; Branch
                            </span>
                            <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                              <span className="font-medium text-[#111827]">
                                {bankMeta.bank_name
                                  ? `${bankMeta.bank_name}${bankMeta.branch ? ` · ${bankMeta.branch}` : ''}`
                                  : bank?.message || '—'}
                              </span>
                              {bank && (
                                <span
                                  className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${
                                    bankMeta.live_verified
                                      ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                                      : 'border-slate-200 bg-slate-100 text-slate-600'
                                  }`}
                                >
                                  {bankMeta.live_verified ? 'Live Lookup' : 'Sandbox'}
                                </span>
                              )}
                            </div>
                          </div>
                        </>
                      )
                    })()}
                  </div>
                </div>
              )}
            </div>
          )}

          {inspectorTab === 'trace' && (
            <div className="space-y-3">
              {Array.isArray(t.extracted_data?._info_flags) &&
                t.extracted_data._info_flags.length > 0 && (
                  <div className="rounded-md border border-slate-200 bg-slate-100/80 p-3 space-y-1">
                    <p className="text-xs font-semibold uppercase tracking-wider text-slate-600">
                      Informational Flags
                    </p>
                    {t.extracted_data._info_flags.map((inf, idx) => (
                      <div key={idx} className="text-xs text-slate-700">
                        <span className="font-semibold">{inf.title}:</span> {inf.message}
                      </div>
                    ))}
                  </div>
                )}

              {t.agent_reasoning && (
                <div>
                  <p className="text-xs font-semibold uppercase tracking-wider text-[#6B7280] mb-1.5">
                    Decision &amp; Reasoning
                  </p>
                  <pre className="whitespace-pre-wrap rounded-md border border-[#E5E7EB] bg-[#F8F9FA] p-3 font-sans text-xs text-[#111827] leading-relaxed">
                    {t.agent_reasoning}
                  </pre>
                </div>
              )}

              <div>
                <p className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[#6B7280] mb-1.5">
                  <History className="h-3.5 w-3.5" />
                  Audit Log ({detailData.audit_logs?.length || 0})
                </p>
                <div className="divide-y divide-[#E5E7EB] rounded-md border border-[#E5E7EB] bg-white">
                  {(detailData.audit_logs || []).map((log) => (
                    <div
                      key={log.id}
                      className={`p-2.5 text-xs ${
                        log.actor === 'human_reviewer' ? 'bg-gray-50' : 'bg-white'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="font-mono text-xs font-semibold text-[#111827] truncate">
                            {log.actor}.{log.action}
                            {log.details?.tool ? `(${log.details.tool})` : ''}
                          </span>
                          {log.details?.status === 'skipped' && (
                            <span className="rounded-md border border-slate-200 bg-slate-100 px-1.5 py-0.5 font-mono text-xs font-medium text-slate-600 shrink-0">
                              Skipped · Info
                            </span>
                          )}
                        </div>
                        <span className="font-mono text-xs tabular-nums text-[#6B7280] shrink-0">
                          {formatDate(log.created_at)}
                        </span>
                      </div>
                      {log.details?.summary && (
                        <p className="mt-1 text-xs text-[#6B7280]">{log.details.summary}</p>
                      )}
                      {log.override_reason && (
                        <p className="mt-1 text-xs font-medium text-[#111827]">
                          Override ({log.details?.previous_status} → {log.details?.new_status}):{' '}
                          &ldquo;{log.override_reason}&rdquo;
                        </p>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {inspectorTab === 'email' && (
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <div>
                  <span className="text-xs font-semibold uppercase tracking-wider text-[#6B7280]">
                    Vendor Communication (Simulated Outbox)
                  </span>
                  <p className="font-mono text-xs text-[#6B7280] mt-0.5">
                    Recipient: {t.submitted_data?.contact_email || 'vendor-noreply@example.com'}
                  </p>
                </div>
                {t.vendor_email_draft && (
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard?.writeText(`Subject: ${resendSubject}\n\n${resendBody}`)
                      setCopiedEmail(true)
                      setTimeout(() => setCopiedEmail(false), 2000)
                    }}
                    className="inline-flex items-center gap-1 rounded-md border border-[#E5E7EB] bg-white px-2.5 py-1 text-xs font-medium text-[#111827] hover:bg-gray-50"
                  >
                    {copiedEmail ? (
                      <>
                        <Check className="h-3.5 w-3.5 text-emerald-700" />
                        Copied
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5 text-[#6B7280]" />
                        Copy
                      </>
                    )}
                  </button>
                )}
              </div>

              {Array.isArray(detailData.sent_emails) && detailData.sent_emails.length > 0 && (
                <div className="rounded-md border border-[#E5E7EB] bg-[#F8F9FA] p-2.5 space-y-1.5">
                  <p className="text-xs font-semibold uppercase tracking-wider text-[#6B7280]">
                    Dispatched Log ({detailData.sent_emails.length})
                  </p>
                  {detailData.sent_emails.slice(0, 3).map((em) => (
                    <div
                      key={em.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded border border-[#E5E7EB] bg-white px-2.5 py-1.5 text-xs"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <EmailTypeBadge type={em.email_type} />
                        <span className="truncate font-medium text-[#111827]">{em.subject}</span>
                      </div>
                      <span className="font-mono text-xs tabular-nums text-[#6B7280] shrink-0">
                        {formatDate(em.sent_at)} · {em.delivery_status}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              <div className="space-y-2 rounded-md border border-[#E5E7EB] bg-[#F8F9FA] p-3">
                <div>
                  <label className="block text-xs font-medium text-[#6B7280] mb-1">Subject</label>
                  <input
                    type="text"
                    value={resendSubject}
                    onChange={(e) => setResendSubject(e.target.value)}
                    placeholder="Email subject..."
                    className="w-full rounded-md border border-[#E5E7EB] bg-white px-2.5 py-1.5 text-xs text-[#111827] focus:border-[#111827] focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#6B7280] mb-1">Body</label>
                  <textarea
                    rows={6}
                    value={resendBody}
                    onChange={(e) => setResendBody(e.target.value)}
                    placeholder="No email notice drafted for this ticket yet."
                    className="w-full rounded-md border border-[#E5E7EB] bg-white px-2.5 py-1.5 font-sans text-xs text-[#111827] leading-relaxed focus:border-[#111827] focus:outline-none"
                  />
                </div>
                <div className="flex justify-end">
                  <button
                    type="button"
                    disabled={resendBusy || !resendBody.trim()}
                    onClick={handleResendEmail}
                    className="inline-flex items-center gap-1.5 rounded-md bg-[#111827] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#1F2937] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {resendBusy ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Send className="h-3.5 w-3.5" />
                    )}
                    Resend Email
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Anchored Human Override Panel */}
        <div className="shrink-0 border-t border-[#E5E7EB] bg-white p-3.5 space-y-2">
          <div className="flex items-center justify-between">
            <span className="flex items-center gap-1.5 text-xs font-semibold text-[#111827]">
              <UserCheck className="h-3.5 w-3.5 text-[#6B7280]" />
              Human Override
            </span>
            <span className="text-xs text-[#6B7280]">Written to audit_logs</span>
          </div>

          <textarea
            rows={2}
            value={overrideReason}
            onChange={(e) => setOverrideReason(e.target.value)}
            placeholder="Mandatory audit justification (e.g., Confirmed DBA name on GST certificate)..."
            className="w-full rounded-md border border-[#E5E7EB] bg-[#F8F9FA] px-3 py-1.5 text-xs text-[#111827] focus:border-[#111827] focus:bg-white focus:outline-none"
          />

          {overrideError && <p className="text-xs font-medium text-rose-600">{overrideError}</p>}

          <div className="flex gap-2">
            <button
              type="button"
              disabled={overrideBusy}
              onClick={() => handleOverride('APPROVED')}
              className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-md bg-[#111827] px-3 py-2 text-xs font-medium text-white hover:bg-[#1F2937] disabled:opacity-60"
            >
              {overrideBusy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <CheckCircle2 className="h-3.5 w-3.5" />
              )}
              Override to Approved
            </button>
            <button
              type="button"
              disabled={overrideBusy}
              onClick={() => handleOverride('REJECTED')}
              className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-60"
            >
              {overrideBusy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <XCircle className="h-3.5 w-3.5" />
              )}
              Confirm Rejection
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-full w-full flex-col gap-3 px-4 py-3 sm:px-6 lg:overflow-hidden">
      {/* Secondary Dashboard View Switcher */}
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex items-center rounded-md border border-[#D1D5DB] bg-white p-0.5 shadow-[0_1px_2px_rgba(17,24,39,0.04)]">
          <button
            type="button"
            onClick={() => setActiveView('tickets')}
            className={`rounded px-3 py-1 text-xs font-medium transition-colors ${
              activeView === 'tickets'
                ? 'bg-[#111827] text-white'
                : 'text-[#6B7280] hover:text-[#111827]'
            }`}
          >
            Tickets
          </button>
          <button
            type="button"
            onClick={() => setActiveView('outbox')}
            className={`inline-flex items-center gap-1.5 rounded px-3 py-1 text-xs font-medium transition-colors ${
              activeView === 'outbox'
                ? 'bg-[#111827] text-white'
                : 'text-[#6B7280] hover:text-[#111827]'
            }`}
          >
            <Mail className="h-3.5 w-3.5" />
            Sent Emails (Outbox)
          </button>
        </div>
        {activeView === 'outbox' && (
          <button
            type="button"
            onClick={fetchEmails}
            className="inline-flex items-center gap-1.5 rounded-md border border-[#D1D5DB] bg-white px-2.5 py-1.5 text-xs font-medium text-[#111827] hover:bg-gray-50"
          >
            <RefreshCw className={`h-3 w-3 text-[#6B7280] ${emailsLoading ? 'animate-spin' : ''}`} />
            Refresh Outbox
          </button>
        )}
      </div>

      {activeView === 'tickets' ? (
        <>
          {/* 4 Flat White KPI Metric Cards */}
          <div className="shrink-0 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="rounded-lg border border-[#D1D5DB] bg-white px-4 py-3 shadow-[0_1px_2px_rgba(17,24,39,0.06)]">
          <p className="text-xs uppercase tracking-wider text-[#6B7280]">Total Tickets</p>
          <p className="mt-1 text-2xl font-semibold tabular-nums text-[#111827]">{kpis.total}</p>
        </div>

        <div className="rounded-lg border border-[#D1D5DB] bg-white px-4 py-3 shadow-[0_1px_2px_rgba(17,24,39,0.06)]">
          <p className="text-xs uppercase tracking-wider text-[#6B7280]">Auto-Approved</p>
          <p className="mt-1 text-2xl font-semibold tabular-nums text-[#111827]">{kpis.approved}</p>
        </div>

        <div className="rounded-lg border border-[#D1D5DB] bg-white px-4 py-3 shadow-[0_1px_2px_rgba(17,24,39,0.06)]">
          <p className="text-xs uppercase tracking-wider text-[#6B7280]">Pending Review</p>
          <p className="mt-1 text-2xl font-semibold tabular-nums text-[#111827]">{kpis.pending}</p>
        </div>

        <div className="rounded-lg border border-[#D1D5DB] bg-white px-4 py-3 shadow-[0_1px_2px_rgba(17,24,39,0.06)]">
          <p className="text-xs uppercase tracking-wider text-[#6B7280]">Rejected</p>
          <p className="mt-1 text-2xl font-semibold tabular-nums text-[#111827]">{kpis.rejected}</p>
        </div>
      </div>

      {/* Filters & Search Bar */}
      <div className="shrink-0 flex flex-col gap-2.5 rounded-lg border border-[#D1D5DB] bg-white px-4 py-2.5 shadow-[0_1px_2px_rgba(17,24,39,0.06)] sm:flex-row sm:items-center sm:justify-between">
        <div className="relative flex-1 max-w-md">
          <Search className="pointer-events-none absolute left-3 top-2 h-3.5 w-3.5 text-[#6B7280]" />
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Filter by Ticket Code, Vendor ID, or Legal Name..."
            className="w-full rounded-md border border-[#E5E7EB] pl-8 pr-3 py-1.5 text-xs text-[#111827] focus:border-[#111827] focus:outline-none"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Filter className="h-3.5 w-3.5 text-[#6B7280]" />
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="rounded-md border border-[#E5E7EB] bg-white px-2.5 py-1.5 text-xs font-medium text-[#111827] focus:border-[#111827] focus:outline-none"
          >
            <option value="ALL">All Statuses</option>
            <option value="PENDING">Pending Review</option>
            <option value="APPROVED">Approved</option>
            <option value="REJECTED">Rejected</option>
            <option value="IN_PROGRESS">In Progress</option>
          </select>

          <select
            value={riskFilter}
            onChange={(e) => setRiskFilter(e.target.value)}
            className="rounded-md border border-[#E5E7EB] bg-white px-2.5 py-1.5 text-xs font-medium text-[#111827] focus:border-[#111827] focus:outline-none"
          >
            <option value="ALL">All Risk Levels</option>
            <option value="HIGH">High Risk</option>
            <option value="MEDIUM">Medium Risk</option>
            <option value="LOW">Low Risk</option>
          </select>

          <button
            type="button"
            onClick={fetchTickets}
            className="inline-flex items-center gap-1.5 rounded-md border border-[#E5E7EB] bg-white px-2.5 py-1.5 text-xs font-medium text-[#111827] hover:bg-gray-50"
          >
            <RefreshCw className={`h-3 w-3 text-[#6B7280] ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      {error && (
        <div className="shrink-0 flex items-start gap-2 rounded-md border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-800">
          <AlertCircle className="h-4 w-4 shrink-0 text-rose-600 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {/* Master-Detail Split Workspace */}
      <div className="flex-1 min-h-0 grid grid-cols-1 gap-4 xl:grid-cols-12">
        {/* Left: Scannable Enterprise Tickets Table */}
        <div className="xl:col-span-7 flex h-full min-h-0 flex-col overflow-hidden rounded-lg border border-[#D1D5DB] bg-white shadow-[0_1px_2px_rgba(17,24,39,0.06)]">
          <div className="flex-1 min-h-0 overflow-auto">
            <table className="min-w-full divide-y divide-[#E5E7EB] text-left text-sm">
              <thead className="sticky top-0 z-10 bg-[#F8FAFC] text-xs font-medium uppercase tracking-wider text-[#6B7280] border-b border-[#D1D5DB]">
                <tr>
                  <th className="px-4 py-2.5">Ticket</th>
                  <th className="px-4 py-2.5">Vendor ID</th>
                  <th className="px-4 py-2.5">Legal Name</th>
                  <th className="px-4 py-2.5">Country</th>
                  <th className="px-4 py-2.5">Status</th>
                  <th className="px-4 py-2.5">Risk</th>
                  <th className="px-4 py-2.5">Created</th>
                  <th className="px-3 py-2.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E5E7EB] bg-white">
                {loading ? (
                  <tr>
                    <td colSpan={8} className="px-4 py-12 text-center text-xs text-[#6B7280]">
                      <Loader2 className="mx-auto h-5 w-5 animate-spin text-[#111827] mb-2" />
                      Loading verification tickets...
                    </td>
                  </tr>
                ) : filteredTickets.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="px-4 py-12 text-center text-xs text-[#6B7280]">
                      <p className="font-semibold text-[#111827]">No verification tickets found</p>
                      <p className="mt-1">
                        Submit a demo scenario in the Vendor Portal to populate the queue.
                      </p>
                    </td>
                  </tr>
                ) : (
                  filteredTickets.map((t) => (
                    <tr
                      key={t.id}
                      onClick={() => loadTicketDetail(t.id, window.innerWidth < 1280)}
                      className={`cursor-pointer transition-colors hover:bg-gray-50 ${
                        selectedTicketId === t.id ? 'bg-[#F8FAFC]' : ''
                      }`}
                    >
                      <td className="px-4 py-2.5 font-mono text-xs font-semibold text-[#111827]">
                        {t.ticket_code}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-xs text-[#6B7280]">{t.vendor_id}</td>
                      <td className="px-4 py-2.5 text-sm font-medium text-[#111827]">
                        {t.submitted_data?.legal_name || '—'}
                      </td>
                      <td className="px-4 py-2.5 text-xs text-[#6B7280]">
                        {t.submitted_data?.country || '—'}
                      </td>
                      <td className="px-4 py-2.5">
                        <StatusBadge status={t.status} />
                      </td>
                      <td className="px-4 py-2.5">
                        <RiskBadge riskLevel={t.risk_level} />
                      </td>
                      <td className="px-4 py-2.5 font-mono text-xs tabular-nums text-[#6B7280]">
                        {formatDate(t.created_at)}
                      </td>
                      <td
                        className="px-3 py-2.5 text-right"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {confirmDeleteId === t.id ? (
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              disabled={deleteBusy}
                              onClick={() => handleDeleteTicket(t.id)}
                              className="rounded border border-rose-300 bg-rose-600 px-2 py-0.5 text-xs font-medium text-white hover:bg-rose-700 disabled:opacity-60"
                            >
                              {deleteBusy ? '...' : 'Confirm'}
                            </button>
                            <button
                              type="button"
                              disabled={deleteBusy}
                              onClick={() => setConfirmDeleteId(null)}
                              className="rounded border border-[#D1D5DB] bg-white px-1.5 py-0.5 text-xs font-medium text-[#6B7280] hover:bg-gray-50"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(t.id)}
                            className="rounded p-1 text-[#6B7280] hover:bg-rose-50 hover:text-rose-700"
                            title="Delete ticket"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* Right: Persistent Live Inspection Panel */}
        <aside className="hidden xl:flex xl:col-span-5 h-full min-h-0 flex-col overflow-hidden rounded-lg border border-[#D1D5DB] bg-white shadow-[0_1px_2px_rgba(17,24,39,0.06)]">
          <div className="shrink-0 flex items-center justify-between border-b border-[#D1D5DB] bg-[#F8FAFC] px-4 py-2.5">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="font-mono text-sm font-semibold text-[#111827] truncate">
                  {detailData?.ticket?.ticket_code || 'Ticket Inspector'}
                </h2>
                {detailData?.ticket && (
                  <>
                    <StatusBadge status={detailData.ticket.status} />
                    <RiskBadge riskLevel={detailData.ticket.risk_level} />
                  </>
                )}
              </div>
              <p className="text-xs text-[#6B7280] truncate">
                {detailData?.ticket ? (
                  <>
                    <span className="font-mono">{detailData.ticket.vendor_id}</span> •{' '}
                    {detailData.ticket.submitted_data?.legal_name || ''}
                  </>
                ) : (
                  'Select any ticket row to inspect'
                )}
              </p>
            </div>
            {detailData?.ticket && (
              <div className="flex items-center gap-1.5 shrink-0">
                {confirmDeleteId === detailData.ticket.id ? (
                  <div className="inline-flex items-center gap-1">
                    <button
                      type="button"
                      disabled={deleteBusy}
                      onClick={() => handleDeleteTicket(detailData.ticket.id)}
                      className="rounded-md border border-rose-300 bg-rose-600 px-2 py-1 text-xs font-medium text-white hover:bg-rose-700 disabled:opacity-60"
                    >
                      {deleteBusy ? 'Deleting...' : 'Confirm Delete'}
                    </button>
                    <button
                      type="button"
                      disabled={deleteBusy}
                      onClick={() => setConfirmDeleteId(null)}
                      className="rounded-md border border-[#D1D5DB] bg-white px-2 py-1 text-xs font-medium text-[#6B7280] hover:bg-gray-50"
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmDeleteId(detailData.ticket.id)}
                    className="rounded-md border border-[#D1D5DB] bg-white p-1.5 text-[#6B7280] hover:border-rose-300 hover:bg-rose-50 hover:text-rose-700"
                    title="Delete ticket"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setDrawerOpen(true)}
                  className="rounded-md border border-[#D1D5DB] bg-white p-1.5 text-[#6B7280] hover:bg-gray-50 hover:text-[#111827]"
                  title="Expand wide inspection drawer"
                >
                  <Maximize2 className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
          </div>
          {renderInspectorBody(true)}
        </aside>
      </div>
        </>
      ) : (
        /* Sent Emails (Simulated Outbox) Table */
        <div className="flex flex-1 min-h-0 flex-col overflow-hidden rounded-lg border border-[#D1D5DB] bg-white shadow-[0_1px_2px_rgba(17,24,39,0.06)]">
          <div className="shrink-0 flex items-center justify-between border-b border-[#D1D5DB] bg-[#F8FAFC] px-4 py-2.5">
            <div>
              <h2 className="text-sm font-semibold text-[#111827]">Simulated Outbox</h2>
              <p className="text-xs text-[#6B7280]">
                Automated vendor notifications and reviewer resends logged without external SMTP.
              </p>
            </div>
            <span className="rounded-md border border-[#E5E7EB] bg-white px-2 py-0.5 font-mono text-xs tabular-nums text-[#6B7280]">
              {emails.length} {emails.length === 1 ? 'email' : 'emails'}
            </span>
          </div>

          {emailsError && (
            <div className="m-3 flex items-start gap-2 rounded-md border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-800">
              <AlertCircle className="h-4 w-4 shrink-0 text-rose-600 mt-0.5" />
              <span>{emailsError}</span>
            </div>
          )}

          <div className="flex-1 min-h-0 overflow-auto">
            <table className="min-w-full divide-y divide-[#E5E7EB] text-left text-sm">
              <thead className="sticky top-0 z-10 bg-[#F8FAFC] text-xs font-medium uppercase tracking-wider text-[#6B7280] border-b border-[#D1D5DB]">
                <tr>
                  <th className="px-4 py-2.5">Timestamp</th>
                  <th className="px-4 py-2.5">Ticket Code</th>
                  <th className="px-4 py-2.5">Recipient Email</th>
                  <th className="px-4 py-2.5">Type</th>
                  <th className="px-4 py-2.5">Subject</th>
                  <th className="px-4 py-2.5 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E5E7EB] bg-white">
                {emailsLoading && emails.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-10 text-center text-xs text-[#6B7280]">
                      <Loader2 className="mx-auto h-5 w-5 animate-spin text-[#111827] mb-2" />
                      Loading simulated outbox...
                    </td>
                  </tr>
                ) : emails.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-10 text-center text-xs text-[#6B7280]">
                      No simulated emails dispatched yet. Submit a vendor application to generate notifications.
                    </td>
                  </tr>
                ) : (
                  emails.map((em) => (
                    <tr
                      key={em.id}
                      onClick={() => setSelectedEmail(em)}
                      className="cursor-pointer transition-colors hover:bg-[#F8FAFC]"
                    >
                      <td className="px-4 py-2.5 font-mono text-xs tabular-nums text-[#6B7280] whitespace-nowrap">
                        {formatDate(em.sent_at)}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-xs font-semibold text-[#111827] whitespace-nowrap">
                        {em.ticket_code}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-xs text-[#111827]">
                        {em.recipient_email}
                      </td>
                      <td className="px-4 py-2.5 whitespace-nowrap">
                        <EmailTypeBadge type={em.email_type} />
                      </td>
                      <td className="px-4 py-2.5 text-xs text-[#111827] max-w-md truncate">
                        {em.subject}
                      </td>
                      <td className="px-4 py-2.5 text-right whitespace-nowrap">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            setSelectedEmail(em)
                          }}
                          className="inline-flex items-center gap-1 rounded-md border border-[#D1D5DB] bg-white px-2.5 py-1 text-xs font-medium text-[#111827] hover:bg-gray-50"
                        >
                          <Eye className="h-3 w-3 text-[#6B7280]" />
                          Preview
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Slide-Over Inspection Drawer */}
      {drawerOpen && selectedTicketId && (
        <div className="fixed inset-0 z-40 flex justify-end bg-black/25">
          <div className="relative flex h-full w-full max-w-3xl flex-col border-l border-[#D1D5DB] bg-white">
            <div className="shrink-0 flex items-center justify-between border-b border-[#D1D5DB] bg-[#F8FAFC] px-6 py-4">
              <div>
                <div className="flex items-center gap-2.5">
                  <h2 className="font-mono text-base font-semibold text-[#111827]">
                    {detailData?.ticket?.ticket_code || 'Ticket Inspection'}
                  </h2>
                  {detailData?.ticket && (
                    <>
                      <StatusBadge status={detailData.ticket.status} />
                      <RiskBadge riskLevel={detailData.ticket.risk_level} />
                    </>
                  )}
                </div>
                <p className="text-xs text-[#6B7280] mt-0.5">
                  Vendor: <span className="font-mono">{detailData?.ticket?.vendor_id || '—'}</span> •
                  Created:{' '}
                  <span className="font-mono tabular-nums">
                    {formatDate(detailData?.ticket?.created_at)}
                  </span>
                </p>
              </div>
              <div className="flex items-center gap-2">
                {detailData?.ticket && (
                  <button
                    type="button"
                    disabled={certBusy}
                    onClick={async () => {
                      setCertBusy(true)
                      try {
                        await downloadAuditCertificatePdf(
                          detailData.ticket.id,
                          detailData.ticket.ticket_code
                        )
                      } catch (err) {
                        setError(err.message || 'Failed to export Audit PDF.')
                      } finally {
                        setCertBusy(false)
                      }
                    }}
                    className="inline-flex items-center gap-1.5 rounded-md border border-[#E5E7EB] bg-white px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-60"
                  >
                    {certBusy ? (
                      <>
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-gray-500" />
                        Generating...
                      </>
                    ) : (
                      <>
                        <FileCheck className="h-3.5 w-3.5 text-gray-500" />
                        Export Audit PDF
                      </>
                    )}
                  </button>
                )}
                {detailData?.ticket && (
                  confirmDeleteId === detailData.ticket.id ? (
                    <div className="inline-flex items-center gap-1">
                      <button
                        type="button"
                        disabled={deleteBusy}
                        onClick={() => handleDeleteTicket(detailData.ticket.id)}
                        className="rounded-md border border-rose-300 bg-rose-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-rose-700 disabled:opacity-60"
                      >
                        {deleteBusy ? 'Deleting...' : 'Confirm Delete'}
                      </button>
                      <button
                        type="button"
                        disabled={deleteBusy}
                        onClick={() => setConfirmDeleteId(null)}
                        className="rounded-md border border-[#D1D5DB] bg-white px-2.5 py-1 text-xs font-medium text-[#6B7280] hover:bg-gray-50"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteId(detailData.ticket.id)}
                      className="inline-flex items-center gap-1 rounded-md border border-[#D1D5DB] bg-white px-2.5 py-1.5 text-xs font-medium text-[#6B7280] hover:border-rose-300 hover:bg-rose-50 hover:text-rose-700"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      Delete
                    </button>
                  )
                )}
                <button
                  type="button"
                  onClick={() => setDrawerOpen(false)}
                  className="rounded-md p-2 text-[#6B7280] hover:bg-gray-100 hover:text-[#111827]"
                >
                  <X className="h-5 w-5" />
                </button>
              </div>
            </div>
            {renderInspectorBody(false)}
          </div>
        </div>
      )}

      {/* Uploaded Document Preview Modal */}
      <DocumentPreviewModal doc={previewDoc} onClose={() => setPreviewDoc(null)} />

      {/* Outbox Email Preview Modal */}
      {selectedEmail && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4">
          <div className="w-full max-w-2xl rounded-lg border border-[#D1D5DB] bg-white shadow-sm overflow-hidden">
            <div className="flex items-center justify-between border-b border-[#D1D5DB] bg-[#F8FAFC] px-5 py-3.5">
              <div className="flex items-center gap-2.5 min-w-0">
                <Mail className="h-4 w-4 text-[#111827] shrink-0" />
                <h3 className="text-sm font-semibold text-[#111827] truncate">
                  {selectedEmail.subject}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setSelectedEmail(null)}
                className="rounded-md p-1.5 text-[#6B7280] hover:bg-gray-200/70 hover:text-[#111827]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="p-5 space-y-4">
              <div className="grid grid-cols-2 gap-3 rounded-md border border-[#E5E7EB] bg-[#F8F9FA] p-3 text-xs">
                <div>
                  <span className="text-[#6B7280]">To:</span>{' '}
                  <span className="font-mono text-[#111827]">{selectedEmail.recipient_email}</span>
                </div>
                <div>
                  <span className="text-[#6B7280]">Ticket:</span>{' '}
                  <span className="font-mono font-semibold text-[#111827]">
                    {selectedEmail.ticket_code}
                  </span>
                </div>
                <div>
                  <span className="text-[#6B7280]">Type:</span>{' '}
                  <EmailTypeBadge type={selectedEmail.email_type} />
                </div>
                <div>
                  <span className="text-[#6B7280]">Sent:</span>{' '}
                  <span className="font-mono tabular-nums text-[#111827]">
                    {formatDate(selectedEmail.sent_at)}
                  </span>
                </div>
              </div>
              <pre className="max-h-96 overflow-auto whitespace-pre-wrap rounded-md border border-[#E5E7EB] bg-white p-4 font-sans text-xs text-[#111827] leading-relaxed">
                {selectedEmail.body}
              </pre>
            </div>
          </div>
        </div>
      )}

      {/* Subtle Toast Confirmation */}
      {toastMessage && (
        <div className="fixed bottom-4 right-4 z-50 flex items-center gap-2 rounded-md border border-emerald-200 bg-emerald-50 px-3.5 py-2 text-xs font-medium text-emerald-800 shadow-sm">
          <CheckCircle2 className="h-4 w-4 text-emerald-700 shrink-0" />
          <span>{toastMessage}</span>
        </div>
      )}
    </div>
  )
}
