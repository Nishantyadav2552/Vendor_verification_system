import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertCircle,
  Bot,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  FileSearch,
  Filter,
  History,
  Loader2,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  UserCheck,
  X,
  XCircle,
} from 'lucide-react'
import { getTicketDetail, listTickets, overrideTicket } from '../api'
import { RiskBadge, StatusBadge } from './StatusBadges'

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
      label: 'Legal / Trade Entity Name',
      submitted: sub.legal_name || '—',
      extracted:
        tax.entity_name && tax.trade_name && tax.entity_name !== tax.trade_name
          ? `${tax.entity_name} (DBA: ${tax.trade_name})`
          : tax.entity_name || comp.entity_name || '—',
      classification: inferClassification('legal_name', sub.legal_name, tax.entity_name),
      reason: cvMap.legal_name?.reason || '',
    },
    {
      label: 'Bank Account Holder',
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
      label: 'Tax ID (GSTIN / EIN)',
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
      label: 'Bank Account Number',
      submitted: sub.bank_account || '—',
      extracted: bank.account_number || '—',
      classification: inferClassification('bank_account', sub.bank_account, bank.account_number),
      reason: cvMap.bank_account?.reason || '',
    },
    {
      label: 'Bank Code (IFSC / Routing)',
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
      label: 'Compliance Certificate',
      submitted: 'Valid & Unexpired Cert',
      extracted: comp.matches_expected_type === false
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

  // Drawer state
  const [selectedTicketId, setSelectedTicketId] = useState(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState('')
  const [detailData, setDetailData] = useState(null)
  const [overrideReason, setOverrideReason] = useState('')
  const [overrideError, setOverrideError] = useState('')
  const [overrideBusy, setOverrideBusy] = useState(false)
  const [copiedEmail, setCopiedEmail] = useState(false)
  const [showTranscript, setShowTranscript] = useState(false)

  const fetchTickets = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const res = await listTickets({ status: statusFilter, riskLevel: riskFilter })
      setTickets(res.tickets || [])
    } catch (err) {
      setError(err.message || 'Failed to load tickets.')
    } finally {
      setLoading(false)
    }
  }, [statusFilter, riskFilter])

  useEffect(() => {
    fetchTickets()
  }, [fetchTickets])

  const openTicketDrawer = async (ticketId) => {
    setSelectedTicketId(ticketId)
    setDetailLoading(true)
    setDetailError('')
    setOverrideReason('')
    setOverrideError('')
    setShowTranscript(false)
    try {
      const res = await getTicketDetail(ticketId)
      setDetailData(res)
    } catch (err) {
      setDetailError(err.message || 'Failed to load ticket inspection details.')
    } finally {
      setDetailLoading(false)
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

  return (
    <div className="mx-auto max-w-7xl px-4 py-6 sm:px-6 lg:px-8 space-y-6">
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-xl font-bold text-slate-900">Human Reviewer Compliance Dashboard</h1>
          <p className="text-sm text-slate-500">
            Inspect multimodal extraction comparisons, LangGraph reasoning traces, and perform audited overrides
          </p>
        </div>
        <button
          type="button"
          onClick={fetchTickets}
          className="inline-flex items-center gap-2 self-start rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 shadow-sm hover:bg-slate-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          Refresh Queue
        </button>
      </div>

      {/* KPI Summary Row */}
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-wider text-slate-500">
              Total Tickets
            </span>
            <FileSearch className="h-4 w-4 text-slate-400" />
          </div>
          <p className="mt-2 text-2xl font-bold text-slate-900">{kpis.total}</p>
        </div>

        <div className="rounded-2xl border border-emerald-200 bg-emerald-50/40 p-4 shadow-sm">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-wider text-emerald-700">
              Approved
            </span>
            <ShieldCheck className="h-4 w-4 text-emerald-600" />
          </div>
          <p className="mt-2 text-2xl font-bold text-emerald-900">{kpis.approved}</p>
        </div>

        <div className="rounded-2xl border border-amber-200 bg-amber-50/40 p-4 shadow-sm">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-wider text-amber-700">
              Pending Review
            </span>
            <Clock className="h-4 w-4 text-amber-600" />
          </div>
          <p className="mt-2 text-2xl font-bold text-amber-900">{kpis.pending}</p>
        </div>

        <div className="rounded-2xl border border-rose-200 bg-rose-50/40 p-4 shadow-sm">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-wider text-rose-700">
              Rejected
            </span>
            <ShieldAlert className="h-4 w-4 text-rose-600" />
          </div>
          <p className="mt-2 text-2xl font-bold text-rose-900">{kpis.rejected}</p>
        </div>
      </div>

      {/* Filters & Search */}
      <div className="flex flex-col gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:flex-row sm:items-center sm:justify-between">
        <div className="relative flex-1 max-w-md">
          <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Search by Ticket Code, Vendor ID, or Legal Name..."
            className="w-full rounded-xl border border-slate-300 pl-9 pr-3 py-2 text-sm focus:border-indigo-500 focus:outline-none"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <Filter className="h-4 w-4 text-slate-400" />
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 focus:border-indigo-500 focus:outline-none"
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
            className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 focus:border-indigo-500 focus:outline-none"
          >
            <option value="ALL">All Risk Levels</option>
            <option value="HIGH">High Risk</option>
            <option value="MEDIUM">Medium Risk</option>
            <option value="LOW">Low Risk</option>
          </select>
        </div>
      </div>

      {/* Error State */}
      {error && (
        <div className="flex items-start gap-2.5 rounded-2xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800">
          <AlertCircle className="h-5 w-5 shrink-0 text-rose-600" />
          <div>
            <p className="font-semibold">Unable to fetch tickets</p>
            <p className="text-xs mt-0.5">{error}</p>
          </div>
        </div>
      )}

      {/* Filterable Tickets Table */}
      <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
            <thead className="bg-slate-50 text-xs font-semibold uppercase tracking-wider text-slate-500">
              <tr>
                <th className="px-5 py-3.5">Ticket Code</th>
                <th className="px-5 py-3.5">Vendor ID</th>
                <th className="px-5 py-3.5">Legal Name</th>
                <th className="px-5 py-3.5">Country</th>
                <th className="px-5 py-3.5">Status</th>
                <th className="px-5 py-3.5">Risk Level</th>
                <th className="px-5 py-3.5">Created At</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 bg-white">
              {loading ? (
                <tr>
                  <td colSpan={7} className="px-5 py-12 text-center text-slate-500">
                    <Loader2 className="mx-auto h-5 w-5 animate-spin text-indigo-600 mb-2" />
                    Loading verification tickets...
                  </td>
                </tr>
              ) : filteredTickets.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-5 py-12 text-center text-slate-500">
                    No verification tickets match your current filters.
                  </td>
                </tr>
              ) : (
                filteredTickets.map((t) => (
                  <tr
                    key={t.id}
                    onClick={() => openTicketDrawer(t.id)}
                    className={`cursor-pointer transition hover:bg-indigo-50/40 ${
                      selectedTicketId === t.id ? 'bg-indigo-50/60' : ''
                    }`}
                  >
                    <td className="px-5 py-3.5 font-mono text-xs font-bold text-indigo-700">
                      {t.ticket_code}
                    </td>
                    <td className="px-5 py-3.5 font-mono text-xs text-slate-700">{t.vendor_id}</td>
                    <td className="px-5 py-3.5 font-semibold text-slate-900">
                      {t.submitted_data?.legal_name || '—'}
                    </td>
                    <td className="px-5 py-3.5 text-slate-600">{t.submitted_data?.country || '—'}</td>
                    <td className="px-5 py-3.5">
                      <StatusBadge status={t.status} />
                    </td>
                    <td className="px-5 py-3.5">
                      <RiskBadge riskLevel={t.risk_level} />
                    </td>
                    <td className="px-5 py-3.5 text-xs text-slate-500">{formatDate(t.created_at)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Ticket Inspection Drawer */}
      {selectedTicketId && (
        <div className="fixed inset-0 z-50 flex justify-end bg-slate-900/40 backdrop-blur-xs">
          <div className="relative flex h-full w-full max-w-3xl flex-col bg-white shadow-2xl">
            {/* Drawer Header */}
            <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4">
              <div>
                <div className="flex items-center gap-2.5">
                  <h2 className="text-lg font-bold text-slate-900">
                    {detailData?.ticket?.ticket_code || 'Ticket Inspection'}
                  </h2>
                  {detailData?.ticket && (
                    <>
                      <StatusBadge status={detailData.ticket.status} />
                      <RiskBadge riskLevel={detailData.ticket.risk_level} />
                    </>
                  )}
                </div>
                <p className="text-xs text-slate-500 mt-0.5">
                  Vendor: {detailData?.ticket?.vendor_id || '—'} • Created:{' '}
                  {formatDate(detailData?.ticket?.created_at)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedTicketId(null)}
                className="rounded-lg p-2 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {/* Drawer Body */}
            <div className="flex-1 overflow-y-auto p-6 space-y-6">
              {detailLoading ? (
                <div className="flex flex-col items-center justify-center py-20 text-slate-500">
                  <Loader2 className="h-6 w-6 animate-spin text-indigo-600 mb-2" />
                  Loading audit logs & extraction comparison...
                </div>
              ) : detailError ? (
                <div className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-700">
                  {detailError}
                </div>
              ) : detailData?.ticket ? (
                <>
                  {/* 1. Submitted vs Extracted Comparison Table */}
                  <section className="space-y-2.5">
                    <h3 className="text-sm font-bold text-slate-900">
                      Submitted vs. Extracted Document Comparison
                    </h3>
                    <div className="overflow-hidden rounded-xl border border-slate-200">
                      <table className="min-w-full divide-y divide-slate-200 text-xs">
                        <thead className="bg-slate-50 text-slate-500 font-semibold">
                          <tr>
                            <th className="px-3.5 py-2.5 text-left">Field</th>
                            <th className="px-3.5 py-2.5 text-left">Submitted Form</th>
                            <th className="px-3.5 py-2.5 text-left">Gemini Extracted</th>
                            <th className="px-3.5 py-2.5 text-left">Match Status</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {comparisonRows.map((row) => {
                            const rowBg =
                              row.classification === 'HARD_CONFLICT'
                                ? 'bg-rose-50/70'
                                : row.classification === 'SOFT_VARIATION'
                                ? 'bg-amber-50/70'
                                : 'bg-white'
                            const badgeCls =
                              row.classification === 'HARD_CONFLICT'
                                ? 'bg-rose-100 text-rose-800 border-rose-200'
                                : row.classification === 'SOFT_VARIATION'
                                ? 'bg-amber-100 text-amber-800 border-amber-200'
                                : 'bg-emerald-100 text-emerald-800 border-emerald-200'

                            return (
                              <tr key={row.label} className={rowBg}>
                                <td className="px-3.5 py-2.5 font-semibold text-slate-800">
                                  {row.label}
                                </td>
                                <td className="px-3.5 py-2.5 font-mono text-slate-700">
                                  {row.submitted}
                                </td>
                                <td className="px-3.5 py-2.5 font-mono text-slate-900">
                                  {row.extracted}
                                </td>
                                <td className="px-3.5 py-2.5">
                                  <span
                                    className={`inline-block rounded-full border px-2 py-0.5 text-[10px] font-bold ${badgeCls}`}
                                  >
                                    {row.classification}
                                  </span>
                                  {row.reason && (
                                    <p className="mt-1 text-[11px] text-slate-600">{row.reason}</p>
                                  )}
                                </td>
                              </tr>
                            )
                          })}
                        </tbody>
                      </table>
                    </div>
                  </section>

                  {/* 2. Agent Reasoning & Execution Trace */}
                  <section className="space-y-2.5">
                    <div className="flex items-center justify-between">
                      <h3 className="flex items-center gap-1.5 text-sm font-bold text-slate-900">
                        <Bot className="h-4 w-4 text-indigo-600" />
                        Agent Reasoning & Audit Execution Trace
                      </h3>
                      <button
                        type="button"
                        onClick={() => setShowTranscript((v) => !v)}
                        className="text-xs font-semibold text-indigo-600 hover:text-indigo-800"
                      >
                        {showTranscript ? 'Hide Chat Transcript' : `View Chat Transcript (${detailData.chat_messages?.length || 0})`}
                      </button>
                    </div>

                    {detailData.ticket.agent_reasoning && (
                      <pre className="whitespace-pre-wrap rounded-xl border border-slate-200 bg-slate-50 p-3.5 font-sans text-xs text-slate-700 leading-relaxed">
                        {detailData.ticket.agent_reasoning}
                      </pre>
                    )}

                    {showTranscript && (
                      <div className="rounded-xl border border-indigo-100 bg-indigo-50/40 p-3.5 space-y-2 max-h-60 overflow-y-auto">
                        {(detailData.chat_messages || []).map((m) => (
                          <div key={m.id} className="rounded-lg bg-white p-2.5 text-xs border border-slate-200">
                            <div className="flex items-center justify-between text-[10px] font-semibold uppercase text-slate-400 mb-1">
                              <span>
                                {m.sender} • {m.message_type}
                              </span>
                              <span>{formatDate(m.created_at)}</span>
                            </div>
                            <pre className="whitespace-pre-wrap font-sans text-slate-700">
                              {m.content?.text ||
                                m.content?.message ||
                                m.content?.summary ||
                                JSON.stringify(m.content, null, 2)}
                            </pre>
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Chronological Audit Logs */}
                    <div className="rounded-xl border border-slate-200 bg-white p-3.5 space-y-2">
                      <p className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-slate-500">
                        <History className="h-3.5 w-3.5" />
                        Chronological Audit Log ({detailData.audit_logs?.length || 0})
                      </p>
                      <div className="space-y-2 max-h-64 overflow-y-auto">
                        {(detailData.audit_logs || []).map((log) => (
                          <div
                            key={log.id}
                            className={`rounded-lg border p-2.5 text-xs ${
                              log.actor === 'human_reviewer'
                                ? 'border-indigo-200 bg-indigo-50/60'
                                : 'border-slate-100 bg-slate-50'
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-semibold text-slate-800">
                                [{log.actor}] {log.action}
                                {log.details?.tool ? ` — ${log.details.label || log.details.tool}` : ''}
                              </span>
                              <span className="text-[11px] text-slate-400">
                                {formatDate(log.created_at)}
                              </span>
                            </div>
                            {log.details?.summary && (
                              <p className="mt-1 text-slate-600">{log.details.summary}</p>
                            )}
                            {log.override_reason && (
                              <p className="mt-1 font-medium text-indigo-900">
                                Override ({log.details?.previous_status} → {log.details?.new_status}):{' '}
                                &ldquo;{log.override_reason}&rdquo;
                              </p>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  </section>

                  {/* 3. Vendor Action Notice / Email Draft */}
                  {detailData.ticket.vendor_email_draft && (
                    <section className="space-y-2">
                      <div className="flex items-center justify-between">
                        <h3 className="text-sm font-bold text-slate-900">
                          Vendor Action Notice / Email Draft
                        </h3>
                        <button
                          type="button"
                          onClick={() => {
                            navigator.clipboard?.writeText(detailData.ticket.vendor_email_draft)
                            setCopiedEmail(true)
                            setTimeout(() => setCopiedEmail(false), 2000)
                          }}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                        >
                          {copiedEmail ? (
                            <>
                              <Check className="h-3.5 w-3.5 text-emerald-600" />
                              Copied
                            </>
                          ) : (
                            <>
                              <Copy className="h-3.5 w-3.5" />
                              Copy Email
                            </>
                          )}
                        </button>
                      </div>
                      <pre className="whitespace-pre-wrap rounded-xl border border-slate-200 bg-slate-50 p-3.5 font-sans text-xs text-slate-700 leading-relaxed">
                        {detailData.ticket.vendor_email_draft}
                      </pre>
                    </section>
                  )}

                  {/* 4. Audited Human Override Panel */}
                  <section className="rounded-2xl border-2 border-slate-200 bg-slate-50/70 p-4 space-y-3">
                    <div className="flex items-center gap-2">
                      <UserCheck className="h-4 w-4 text-indigo-600" />
                      <h3 className="text-sm font-bold text-slate-900">
                        Audited Human Override Decision
                      </h3>
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Mandatory Audit Justification *
                      </label>
                      <textarea
                        rows={3}
                        value={overrideReason}
                        onChange={(e) => setOverrideReason(e.target.value)}
                        placeholder="Document verification evidence (e.g., Confirmed CloudSpark is a registered trade name on GST certificate)..."
                        className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none"
                      />
                    </div>

                    {overrideError && (
                      <p className="text-xs font-semibold text-rose-600">{overrideError}</p>
                    )}

                    <div className="flex flex-wrap gap-2.5">
                      <button
                        type="button"
                        disabled={overrideBusy}
                        onClick={() => handleOverride('APPROVED')}
                        className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2.5 text-xs font-semibold text-white shadow-sm hover:bg-emerald-700 disabled:opacity-60"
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
                        className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-rose-600 px-4 py-2.5 text-xs font-semibold text-white shadow-sm hover:bg-rose-700 disabled:opacity-60"
                      >
                        {overrideBusy ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <XCircle className="h-3.5 w-3.5" />
                        )}
                        Confirm Rejection
                      </button>
                    </div>
                  </section>
                </>
              ) : null}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
