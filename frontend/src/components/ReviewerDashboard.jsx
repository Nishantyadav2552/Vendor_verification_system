import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  AlertCircle,
  ArrowRight,
  Bot,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  FileSearch,
  Filter,
  History,
  Loader2,
  Maximize2,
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
  const [inspectorTab, setInspectorTab] = useState('comparison') // comparison | trace | email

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
        <div className="flex flex-1 flex-col items-center justify-center py-12 text-slate-500">
          <Loader2 className="h-5 w-5 animate-spin text-indigo-600 mb-2" />
          <p className="text-xs">Loading audit logs & extraction comparison...</p>
        </div>
      )
    }

    if (detailError) {
      return (
        <div className="m-4 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-700">
          {detailError}
        </div>
      )
    }

    if (!detailData?.ticket) {
      return (
        <div className="flex flex-1 flex-col items-center justify-center p-6 text-center space-y-3">
          <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-slate-100 text-slate-400">
            <FileSearch className="h-5 w-5" />
          </div>
          <div>
            <p className="text-sm font-bold text-slate-800">No Ticket Selected</p>
            <p className="text-xs text-slate-500 mt-1 max-w-xs">
              Select a ticket from the queue on the left—or submit a demo scenario in the Vendor Portal—to inspect comparisons, reasoning, and override controls.
            </p>
          </div>
          <Link
            to="/vendor"
            className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
          >
            Go to Vendor Portal
            <ArrowRight className="h-3.5 w-3.5" />
          </Link>
        </div>
      )
    }

    const t = detailData.ticket

    return (
      <div className="flex flex-1 min-h-0 flex-col">
        {/* Inspector Tabs */}
        <div className="shrink-0 flex items-center gap-1 border-b border-slate-100 bg-slate-50/70 px-4 py-2">
          {[
            { id: 'comparison', label: 'Field Comparison' },
            { id: 'trace', label: `Reasoning & Audit (${detailData.audit_logs?.length || 0})` },
            { id: 'email', label: 'Email Draft' },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setInspectorTab(tab.id)}
              className={`rounded-lg px-2.5 py-1 text-xs font-semibold transition ${
                inspectorTab === tab.id
                  ? 'bg-white text-slate-900 shadow-sm border border-slate-200'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* Scrollable Tab Content */}
        <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4">
          {inspectorTab === 'comparison' && (
            <div className="overflow-hidden rounded-xl border border-slate-200">
              <table className="min-w-full divide-y divide-slate-200 text-xs">
                <thead className="bg-slate-50 text-slate-500 font-semibold">
                  <tr>
                    <th className="px-3 py-2 text-left">Field</th>
                    <th className="px-3 py-2 text-left">Submitted</th>
                    <th className="px-3 py-2 text-left">Extracted</th>
                    <th className="px-3 py-2 text-left">Status</th>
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
                        <td className="px-3 py-2 font-semibold text-slate-800">{row.label}</td>
                        <td className="px-3 py-2 font-mono text-[11px] text-slate-700 break-all">
                          {row.submitted}
                        </td>
                        <td className="px-3 py-2 font-mono text-[11px] text-slate-900 break-all">
                          {row.extracted}
                        </td>
                        <td className="px-3 py-2">
                          <span
                            className={`inline-block rounded-full border px-2 py-0.5 text-[10px] font-bold ${badgeCls}`}
                          >
                            {row.classification}
                          </span>
                          {!compact && row.reason && (
                            <p className="mt-1 text-[11px] text-slate-600">{row.reason}</p>
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}

          {inspectorTab === 'trace' && (
            <div className="space-y-3">
              {t.agent_reasoning && (
                <div>
                  <p className="flex items-center gap-1.5 text-xs font-bold text-slate-800 mb-1.5">
                    <Bot className="h-3.5 w-3.5 text-indigo-600" />
                    Agent Reasoning Summary
                  </p>
                  <pre className="whitespace-pre-wrap rounded-xl border border-slate-200 bg-slate-50 p-3 font-sans text-xs text-slate-700 leading-relaxed">
                    {t.agent_reasoning}
                  </pre>
                </div>
              )}

              <div>
                <p className="flex items-center gap-1.5 text-xs font-bold text-slate-800 mb-1.5">
                  <History className="h-3.5 w-3.5 text-slate-500" />
                  Audit Log History ({detailData.audit_logs?.length || 0})
                </p>
                <div className="space-y-1.5">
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
                        <span className="text-[10px] text-slate-400">
                          {formatDate(log.created_at)}
                        </span>
                      </div>
                      {log.details?.summary && (
                        <p className="mt-1 text-[11px] text-slate-600">{log.details.summary}</p>
                      )}
                      {log.override_reason && (
                        <p className="mt-1 text-[11px] font-medium text-indigo-900">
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
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-slate-800">
                  Vendor Action Notice / Email Draft
                </span>
                {t.vendor_email_draft && (
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard?.writeText(t.vendor_email_draft)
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
                        Copy
                      </>
                    )}
                  </button>
                )}
              </div>
              <pre className="whitespace-pre-wrap rounded-xl border border-slate-200 bg-slate-50 p-3 font-sans text-xs text-slate-700 leading-relaxed">
                {t.vendor_email_draft || 'No email notice drafted for this ticket yet.'}
              </pre>
            </div>
          )}
        </div>

        {/* Pinned Audited Human Override Footer */}
        <div className="shrink-0 border-t border-slate-200 bg-slate-50/80 p-3.5 space-y-2">
          <div className="flex items-center justify-between">
            <span className="flex items-center gap-1.5 text-xs font-bold text-slate-900">
              <UserCheck className="h-3.5 w-3.5 text-indigo-600" />
              Audited Human Override
            </span>
            <span className="text-[11px] text-slate-500">Mandatory reason logged</span>
          </div>

          <textarea
            rows={2}
            value={overrideReason}
            onChange={(e) => setOverrideReason(e.target.value)}
            placeholder="Mandatory audit justification (e.g., Confirmed CloudSpark DBA on GST REG-06)..."
            className="w-full rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none"
          />

          {overrideError && <p className="text-[11px] font-semibold text-rose-600">{overrideError}</p>}

          <div className="flex gap-2">
            <button
              type="button"
              disabled={overrideBusy}
              onClick={() => handleOverride('APPROVED')}
              className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-emerald-600 px-3 py-2 text-xs font-semibold text-white shadow-sm hover:bg-emerald-700 disabled:opacity-60"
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
              className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-rose-600 px-3 py-2 text-xs font-semibold text-white shadow-sm hover:bg-rose-700 disabled:opacity-60"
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
    <div className="mx-auto flex h-full max-w-[1440px] flex-col gap-3 px-4 py-3 sm:px-6 lg:overflow-hidden">
      {/* Compact Header + KPI Summary Strip */}
      <div className="shrink-0 grid grid-cols-2 gap-3 lg:grid-cols-5">
        <div className="col-span-2 lg:col-span-1 flex flex-col justify-between rounded-2xl border border-slate-200 bg-white px-4 py-3 shadow-sm">
          <div>
            <h1 className="text-sm font-bold text-slate-900">Compliance Queue</h1>
            <p className="text-[11px] text-slate-500">Review & audited overrides</p>
          </div>
          <button
            type="button"
            onClick={fetchTickets}
            className="mt-2 inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-100"
          >
            <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>

        <div className="rounded-2xl border border-slate-200 bg-white px-4 py-3 shadow-sm">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
              Total Tickets
            </span>
            <FileSearch className="h-4 w-4 text-slate-400" />
          </div>
          <p className="mt-1 text-2xl font-bold text-slate-900">{kpis.total}</p>
          <p className="text-[11px] text-slate-400">All onboardings</p>
        </div>

        <div className="rounded-2xl border border-emerald-200 bg-emerald-50/40 px-4 py-3 shadow-sm">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-emerald-700">
              Approved
            </span>
            <ShieldCheck className="h-4 w-4 text-emerald-600" />
          </div>
          <p className="mt-1 text-2xl font-bold text-emerald-900">{kpis.approved}</p>
          <p className="text-[11px] text-emerald-700">Auto or reviewer cleared</p>
        </div>

        <div className="rounded-2xl border border-amber-200 bg-amber-50/40 px-4 py-3 shadow-sm">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-amber-700">
              Pending Review
            </span>
            <Clock className="h-4 w-4 text-amber-600" />
          </div>
          <p className="mt-1 text-2xl font-bold text-amber-900">{kpis.pending}</p>
          <p className="text-[11px] text-amber-700">Requires human sign-off</p>
        </div>

        <div className="rounded-2xl border border-rose-200 bg-rose-50/40 px-4 py-3 shadow-sm">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-rose-700">
              Rejected
            </span>
            <ShieldAlert className="h-4 w-4 text-rose-600" />
          </div>
          <p className="mt-1 text-2xl font-bold text-rose-900">{kpis.rejected}</p>
          <p className="text-[11px] text-rose-700">Hard fraud / watchlist</p>
        </div>
      </div>

      {/* Filters & Search */}
      <div className="shrink-0 flex flex-col gap-2.5 rounded-2xl border border-slate-200 bg-white px-4 py-2.5 shadow-sm sm:flex-row sm:items-center sm:justify-between">
        <div className="relative flex-1 max-w-md">
          <Search className="pointer-events-none absolute left-3 top-2 h-3.5 w-3.5 text-slate-400" />
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Search Ticket Code, Vendor ID, or Legal Name..."
            className="w-full rounded-xl border border-slate-300 pl-8 pr-3 py-1.5 text-xs focus:border-indigo-500 focus:outline-none"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Filter className="h-3.5 w-3.5 text-slate-400" />
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="rounded-xl border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 focus:border-indigo-500 focus:outline-none"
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
            className="rounded-xl border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 focus:border-indigo-500 focus:outline-none"
          >
            <option value="ALL">All Risk Levels</option>
            <option value="HIGH">High Risk</option>
            <option value="MEDIUM">Medium Risk</option>
            <option value="LOW">Low Risk</option>
          </select>
        </div>
      </div>

      {error && (
        <div className="shrink-0 flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-800">
          <AlertCircle className="h-4 w-4 shrink-0 text-rose-600 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {/* Master-Detail Split Workspace */}
      <div className="flex-1 min-h-0 grid grid-cols-1 gap-4 xl:grid-cols-12">
        {/* Left: Scrollable Tickets Table */}
        <div className="xl:col-span-7 flex h-full min-h-0 flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
          <div className="flex-1 min-h-0 overflow-auto">
            <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
              <thead className="sticky top-0 z-10 bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-500 shadow-xs">
                <tr>
                  <th className="px-4 py-3">Ticket Code</th>
                  <th className="px-4 py-3">Vendor ID</th>
                  <th className="px-4 py-3">Legal Name</th>
                  <th className="px-4 py-3">Country</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">Risk</th>
                  <th className="px-4 py-3">Created</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 bg-white">
                {loading ? (
                  <tr>
                    <td colSpan={7} className="px-4 py-12 text-center text-slate-500">
                      <Loader2 className="mx-auto h-5 w-5 animate-spin text-indigo-600 mb-2" />
                      Loading verification tickets...
                    </td>
                  </tr>
                ) : filteredTickets.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="px-4 py-12 text-center text-slate-500">
                      <p className="font-semibold text-slate-700">No verification tickets found</p>
                      <p className="mt-1 text-xs text-slate-400">
                        Submit a demo scenario in the Vendor Portal to populate the queue.
                      </p>
                    </td>
                  </tr>
                ) : (
                  filteredTickets.map((t) => (
                    <tr
                      key={t.id}
                      onClick={() => loadTicketDetail(t.id, window.innerWidth < 1280)}
                      className={`cursor-pointer transition hover:bg-indigo-50/40 ${
                        selectedTicketId === t.id ? 'bg-indigo-50/70' : ''
                      }`}
                    >
                      <td className="px-4 py-2.5 font-mono font-bold text-indigo-700">
                        {t.ticket_code}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-slate-700">{t.vendor_id}</td>
                      <td className="px-4 py-2.5 font-semibold text-slate-900">
                        {t.submitted_data?.legal_name || '—'}
                      </td>
                      <td className="px-4 py-2.5 text-slate-600">{t.submitted_data?.country || '—'}</td>
                      <td className="px-4 py-2.5">
                        <StatusBadge status={t.status} />
                      </td>
                      <td className="px-4 py-2.5">
                        <RiskBadge riskLevel={t.risk_level} />
                      </td>
                      <td className="px-4 py-2.5 text-slate-500">{formatDate(t.created_at)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* Right: Persistent Live Inspection Panel (xl+) */}
        <aside className="hidden xl:flex xl:col-span-5 h-full min-h-0 flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
          <div className="shrink-0 flex items-center justify-between border-b border-slate-200 px-4 py-2.5">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-bold text-slate-900 truncate">
                  {detailData?.ticket?.ticket_code || 'Ticket Inspector'}
                </h2>
                {detailData?.ticket && (
                  <>
                    <StatusBadge status={detailData.ticket.status} />
                    <RiskBadge riskLevel={detailData.ticket.risk_level} />
                  </>
                )}
              </div>
              <p className="text-[11px] text-slate-500 truncate">
                {detailData?.ticket
                  ? `${detailData.ticket.vendor_id} • ${detailData.ticket.submitted_data?.legal_name || ''}`
                  : 'Click any ticket row to inspect'}
              </p>
            </div>
            {detailData?.ticket && (
              <button
                type="button"
                onClick={() => setDrawerOpen(true)}
                className="rounded-lg border border-slate-200 p-1.5 text-slate-500 hover:bg-slate-50 hover:text-slate-900"
                title="Expand wide inspection drawer"
              >
                <Maximize2 className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
          {renderInspectorBody(true)}
        </aside>
      </div>

      {/* Expandable Slide-Over Inspection Drawer (for mobile/tablet or expanded view) */}
      {drawerOpen && selectedTicketId && (
        <div className="fixed inset-0 z-50 flex justify-end bg-slate-900/40 backdrop-blur-xs">
          <div className="relative flex h-full w-full max-w-3xl flex-col bg-white shadow-2xl">
            <div className="shrink-0 flex items-center justify-between border-b border-slate-200 px-6 py-4">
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
                onClick={() => setDrawerOpen(false)}
                className="rounded-lg p-2 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            {renderInspectorBody(false)}
          </div>
        </div>
      )}
    </div>
  )
}
