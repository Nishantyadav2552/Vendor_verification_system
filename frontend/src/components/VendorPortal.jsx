import React, { useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Cpu,
  FileCheck2,
  FileText,
  FileUp,
  Info,
  Layers,
  Loader2,
  LogOut,
  RotateCcw,
  Send,
  ShieldCheck,
  Sparkles,
  UploadCloud,
  User,
  X,
  XCircle,
} from 'lucide-react'
import { startVendorSession, streamMultipartSSE } from '../api'
import { DEMO_SCENARIOS } from '../demoScenarios'
import { RiskBadge, StatusBadge } from './StatusBadges'

const ALLOWED_EXTS = ['.pdf', '.png', '.jpg', '.jpeg', '.webp']

const INITIAL_STEPS = [
  { id: 'parse_tax_cert', label: 'Parse Tax Certificate', group: 'AI Vision' },
  { id: 'parse_bank_proof', label: 'Parse Bank Proof', group: 'AI Vision' },
  { id: 'parse_compliance_doc', label: 'Parse Compliance Doc', group: 'AI Vision' },
  { id: 'validate_jurisdiction_format', label: 'Jurisdiction Format', group: 'Deterministic' },
  { id: 'check_document_expiry', label: 'Compliance Expiry', group: 'Deterministic' },
  { id: 'check_duplicates_watchlist', label: 'Watchlist & Duplicates', group: 'Deterministic' },
  { id: 'cross_verify_fields', label: 'AI Cross-Verification', group: 'AI Judgment' },
]

function makeInitialTracker() {
  const map = {}
  for (const s of INITIAL_STEPS) {
    map[s.id] = { status: 'pending', summary: 'Waiting for submission', round: 0 }
  }
  return map
}

const EMPTY_FORM = {
  legal_name: '',
  country: 'India',
  tax_id: '',
  bank_account: '',
  bank_code: '',
  contact_email: '',
}

function validateClientFile(file) {
  if (!file) return 'No file selected.'
  const name = file.name.toLowerCase()
  const okExt = ALLOWED_EXTS.some((ext) => name.endsWith(ext))
  if (!okExt) {
    return `Unsupported file "${file.name}". Please upload PDF, PNG, JPG, or WEBP.`
  }
  if (file.size > 15 * 1024 * 1024) {
    return `File "${file.name}" exceeds 15 MB.`
  }
  return null
}

function FileDropSlot({ slotKey, title, subtitle, file, disabled, onFileSelect, onClear }) {
  const inputRef = useRef(null)
  const [dragging, setDragging] = useState(false)
  const [localError, setLocalError] = useState('')

  const handleFile = (chosen) => {
    const err = validateClientFile(chosen)
    if (err) {
      setLocalError(err)
      return
    }
    setLocalError('')
    onFileSelect(slotKey, chosen)
  }

  return (
    <div className="space-y-1">
      <div
        onDragOver={(e) => {
          e.preventDefault()
          if (!disabled) setDragging(true)
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault()
          setDragging(false)
          if (disabled) return
          const dropped = e.dataTransfer.files?.[0]
          if (dropped) handleFile(dropped)
        }}
        onClick={() => !disabled && inputRef.current?.click()}
        className={`relative flex cursor-pointer items-center justify-between rounded-xl border-2 border-dashed px-3 py-2 transition-all ${
          disabled
            ? 'cursor-not-allowed border-slate-200 bg-slate-50 opacity-70'
            : dragging
            ? 'border-indigo-500 bg-indigo-50/60'
            : file
            ? 'border-emerald-300 bg-emerald-50/40 hover:border-emerald-400'
            : 'border-slate-300 bg-white hover:border-indigo-400 hover:bg-slate-50'
        }`}
      >
        <input
          ref={inputRef}
          type="file"
          accept=".pdf,.png,.jpg,.jpeg,.webp"
          className="hidden"
          disabled={disabled}
          onChange={(e) => {
            const chosen = e.target.files?.[0]
            if (chosen) handleFile(chosen)
            e.target.value = ''
          }}
        />
        <div className="flex items-center gap-2.5 min-w-0">
          <div
            className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${
              file ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-600'
            }`}
          >
            {file ? <FileCheck2 className="h-4 w-4" /> : <UploadCloud className="h-4 w-4" />}
          </div>
          <div className="min-w-0">
            <p className="text-xs font-semibold text-slate-800 truncate">{title}</p>
            {file ? (
              <p className="text-[11px] text-emerald-700 truncate">
                {file.name} ({(file.size / 1024).toFixed(1)} KB)
              </p>
            ) : (
              <p className="text-[11px] text-slate-500 truncate">{subtitle}</p>
            )}
          </div>
        </div>
        {file && !disabled ? (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              onClear(slotKey)
            }}
            className="ml-2 rounded-lg p-1 text-slate-400 hover:bg-white hover:text-rose-600"
            title="Remove file"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        ) : (
          <span className="ml-2 shrink-0 rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-600">
            {file ? 'Selected' : 'Browse'}
          </span>
        )}
      </div>
      {localError && <p className="text-[11px] font-medium text-rose-600">{localError}</p>}
    </div>
  )
}

export default function VendorPortal() {
  const [vendorIdInput, setVendorIdInput] = useState('VND-ACME-01')
  const [activeVendorId, setActiveVendorId] = useState('')
  const [sessionLoading, setSessionLoading] = useState(false)
  const [loginError, setLoginError] = useState('')

  const [selectedScenarioId, setSelectedScenarioId] = useState('')
  const [formData, setFormData] = useState({ ...EMPTY_FORM })
  const [files, setFiles] = useState({
    tax_cert: null,
    bank_proof: null,
    compliance_doc: null,
  })
  const [isSubmitted, setIsSubmitted] = useState(false)
  const [isStreaming, setIsStreaming] = useState(false)
  const [streamError, setStreamError] = useState('')
  const [ticket, setTicket] = useState(null)
  const [tracker, setTracker] = useState(makeInitialTracker)
  const [extractedData, setExtractedData] = useState({})
  const [extractedExpanded, setExtractedExpanded] = useState(true)
  const [chatHistory, setChatHistory] = useState([])
  const [liveStatusMsg, setLiveStatusMsg] = useState('')

  const [activeFixWidget, setActiveFixWidget] = useState(null)
  const [fixFields, setFixFields] = useState({})
  const [fixExplanation, setFixExplanation] = useState('')
  const [fixFile, setFixFile] = useState(null)
  const [copiedTicketId, setCopiedTicketId] = useState(false)

  const selectedScenario = useMemo(
    () => DEMO_SCENARIOS.find((s) => s.id === selectedScenarioId) || null,
    [selectedScenarioId]
  )

  const completedStepsCount = useMemo(
    () =>
      Object.values(tracker).filter((t) => ['pass', 'warn', 'flag'].includes(t.status)).length,
    [tracker]
  )

  const resetForNewApplication = (keepVendor = true) => {
    setFormData({ ...EMPTY_FORM })
    setFiles({ tax_cert: null, bank_proof: null, compliance_doc: null })
    setIsSubmitted(false)
    setIsStreaming(false)
    setStreamError('')
    setTicket(null)
    setTracker(makeInitialTracker())
    setExtractedData({})
    setActiveFixWidget(null)
    setFixFields({})
    setFixExplanation('')
    setFixFile(null)
    setLiveStatusMsg('')
    setChatHistory([
      {
        id: 'welcome',
        sender: 'agent',
        message_type: 'text',
        content: {
          text:
            'Welcome to VeriFlow Vendor Onboarding! Complete this 3-step verification flow:\n' +
            '1. Enter your legal entity, tax ID, and payout banking details.\n' +
            '2. Upload your Tax Certificate, Bank Proof, and Compliance Certificate.\n' +
            '3. Watch our Hybrid LangGraph Agent verify your submission in real time.',
        },
      },
    ])
    if (!keepVendor) {
      setActiveVendorId('')
      setSelectedScenarioId('')
    }
  }

  const hydrateFromResumedSession = (res) => {
    const t = res.ticket
    setTicket(t)
    setIsSubmitted(true)
    setStreamError('')

    const sub = t.submitted_data || {}
    setFormData({
      legal_name: sub.legal_name || '',
      country: sub.country || 'India',
      tax_id: sub.tax_id || '',
      bank_account: sub.bank_account || '',
      bank_code: sub.bank_code || '',
      contact_email: sub.contact_email || '',
    })

    const ext = { ...(t.extracted_data || {}) }
    const savedTools = ext._tool_results || {}
    delete ext._tool_results
    setExtractedData(ext)

    const nextTracker = makeInitialTracker()
    for (const log of res.audit_logs || []) {
      if (log.action === 'tool_call' && log.details?.tool && nextTracker[log.details.tool]) {
        nextTracker[log.details.tool] = {
          status: log.details.status || 'pass',
          summary: log.details.summary || '',
          round: log.details.round || 0,
        }
      }
    }
    if (Object.keys(savedTools).length > 0) {
      for (const [k, v] of Object.entries(savedTools)) {
        if (nextTracker[k] && nextTracker[k].status === 'pending') {
          nextTracker[k] = {
            status: v.passed === false || v.flagged ? 'flag' : 'pass',
            summary: v.message || v.summary || 'Completed',
            round: t.clarification_round || 0,
          }
        }
      }
    }
    setTracker(nextTracker)

    const msgs = res.messages || []
    setChatHistory([
      {
        id: 'resumed-banner',
        sender: 'agent',
        message_type: 'text',
        content: {
          text: `Resumed existing onboarding session for ticket ${t.ticket_code} (Status: ${t.status}).`,
        },
      },
      ...msgs,
    ])

    if (t.status === 'PENDING') {
      const lastFix = [...msgs].reverse().find((m) => m.message_type === 'fix_widget')
      if (lastFix?.content?.fix_widget) {
        prepareFixWidget(lastFix.content.fix_widget)
      }
    }
  }

  const loginWithVendorId = async (targetVendorId, prefillScenario = null) => {
    const trimmed = targetVendorId.trim()
    if (!trimmed) {
      setLoginError('Please enter a Vendor ID (e.g., VND-ACME-01).')
      return
    }
    setSessionLoading(true)
    setLoginError('')
    try {
      const res = await startVendorSession(trimmed)
      setActiveVendorId(res.vendor_id)
      if (res.resumed && res.ticket && !prefillScenario) {
        hydrateFromResumedSession(res)
      } else {
        resetForNewApplication(true)
        if (prefillScenario) {
          setSelectedScenarioId(prefillScenario.id)
          setFormData({ ...prefillScenario.formData })
        }
      }
    } catch (err) {
      setLoginError(err.message || 'Unable to connect to verification API.')
    } finally {
      setSessionLoading(false)
    }
  }

  const handleLogin = async (e) => {
    e.preventDefault()
    await loginWithVendorId(vendorIdInput)
  }

  const handleScenarioChange = (scenarioId) => {
    setSelectedScenarioId(scenarioId)
    if (!scenarioId) return
    const sc = DEMO_SCENARIOS.find((s) => s.id === scenarioId)
    if (!sc) return
    resetForNewApplication(true)
    setFormData({ ...sc.formData })
  }

  const prepareFixWidget = (widget) => {
    setActiveFixWidget(widget)
    setFixExplanation('')
    setFixFile(null)
    if (widget.widget_type === 'edit_fields' && Array.isArray(widget.fields)) {
      const init = {}
      for (const f of widget.fields) {
        init[f.name] = f.value || ''
      }
      setFixFields(init)
    } else {
      setFixFields({})
    }
  }

  const handleSSEEvent = (eventName, data) => {
    if (eventName === 'session_info') {
      setTicket((prev) => ({
        ...(prev || {}),
        id: data.ticket_id,
        ticket_code: data.ticket_code,
        clarification_round: data.clarification_round,
      }))
      return
    }

    if (eventName === 'status_update') {
      setLiveStatusMsg(data.message || '')
      if (data.extracted_data) {
        setExtractedData(data.extracted_data)
      }
      return
    }

    if (eventName === 'tool_start') {
      setTracker((prev) => ({
        ...prev,
        [data.tool]: {
          status: 'checking',
          summary: 'Running verification check...',
          round: data.round || 0,
        },
      }))
      return
    }

    if (eventName === 'tool_result') {
      setTracker((prev) => ({
        ...prev,
        [data.tool]: {
          status: data.status || 'pass',
          summary: data.summary || '',
          round: data.round || 0,
        },
      }))
      if (data.tool?.startsWith('parse_') && data.data) {
        const slot = data.tool.replace('parse_', '')
        setExtractedData((prev) => ({ ...prev, [slot]: data.data }))
      }
      return
    }

    if (eventName === 'clarification_needed') {
      setLiveStatusMsg('')
      setTicket((prev) => ({
        ...(prev || {}),
        id: data.ticket_id,
        ticket_code: data.ticket_code,
        status: 'PENDING',
        clarification_round: data.round,
      }))
      prepareFixWidget(data.fix_widget)
      setChatHistory((prev) => [
        ...prev,
        {
          id: `fix-${Date.now()}`,
          sender: 'agent',
          message_type: 'fix_widget',
          content: {
            message: data.message,
            fix_widget: data.fix_widget,
          },
        },
      ])
      return
    }

    if (eventName === 'ticket_generated') {
      setLiveStatusMsg('')
      setActiveFixWidget(null)
      const finalTicket = data.ticket
      setTicket(finalTicket)
      if (finalTicket?.extracted_data) {
        const cleanExt = { ...finalTicket.extracted_data }
        delete cleanExt._tool_results
        setExtractedData(cleanExt)
      }
      setChatHistory((prev) => [
        ...prev,
        {
          id: `ticket-${Date.now()}`,
          sender: 'agent',
          message_type: 'ticket_card',
          content: {
            ticket_id: finalTicket.id,
            ticket_code: finalTicket.ticket_code,
            status: finalTicket.status,
            risk_level: finalTicket.risk_level,
            summary: data.summary,
            vendor_email_draft: finalTicket.vendor_email_draft,
            failed_checks: data.failed_checks || [],
          },
        },
      ])
      return
    }

    if (eventName === 'error') {
      setLiveStatusMsg('')
      setStreamError(data.message || 'Verification failed due to a server error.')
    }
  }

  const handleSubmitOnboarding = async (e) => {
    e.preventDefault()
    setStreamError('')

    if (
      !formData.legal_name.trim() ||
      !formData.tax_id.trim() ||
      !formData.bank_account.trim() ||
      !formData.bank_code.trim()
    ) {
      setStreamError('Please fill in Legal Name, Tax ID, Bank Account Number, and Bank Code.')
      return
    }
    if (!files.tax_cert || !files.bank_proof || !files.compliance_doc) {
      setStreamError('Please attach all 3 required documents (Tax Certificate, Bank Proof, and Compliance Certificate).')
      return
    }

    const fd = new FormData()
    fd.append('vendor_id', activeVendorId)
    fd.append('legal_name', formData.legal_name.trim())
    fd.append('country', formData.country)
    fd.append('tax_id', formData.tax_id.trim())
    fd.append('bank_account', formData.bank_account.trim())
    fd.append('bank_code', formData.bank_code.trim())
    fd.append('contact_email', formData.contact_email.trim())
    fd.append('tax_cert', files.tax_cert)
    fd.append('bank_proof', files.bank_proof)
    fd.append('compliance_doc', files.compliance_doc)

    setIsSubmitted(true)
    setIsStreaming(true)
    setTracker(makeInitialTracker())
    setExtractedData({})
    setChatHistory((prev) => [
      ...prev,
      {
        id: `vendor-sub-${Date.now()}`,
        sender: 'vendor',
        message_type: 'form_card',
        content: {
          submitted_data: { ...formData },
          files: {
            tax_cert: files.tax_cert.name,
            bank_proof: files.bank_proof.name,
            compliance_doc: files.compliance_doc.name,
          },
        },
      },
    ])

    try {
      await streamMultipartSSE('/api/vendor/submit', fd, {
        onEvent: handleSSEEvent,
      })
    } catch (err) {
      setStreamError(err.message || 'Connection interrupted while streaming verification updates.')
      setIsSubmitted((prev) => Boolean(ticket) || prev)
    } finally {
      setIsStreaming(false)
    }
  }

  const handleSubmitClarification = async ({ skip = false } = {}) => {
    if (!ticket?.id || !activeFixWidget) return
    setStreamError('')

    const fd = new FormData()
    fd.append('ticket_id', ticket.id)
    fd.append('vendor_id', activeVendorId)
    fd.append('skip', skip ? 'true' : 'false')

    let summaryText = "I don't have this right now — please route for compliance review."

    if (!skip) {
      if (activeFixWidget.widget_type === 'reupload') {
        if (!fixFile) {
          setStreamError('Please select a file to re-upload, or click "I don\'t have this right now".')
          return
        }
        fd.append(activeFixWidget.target_slot, fixFile)
        summaryText = `Re-uploaded ${activeFixWidget.target_slot}: ${fixFile.name}`
      } else if (activeFixWidget.widget_type === 'edit_fields') {
        const cleaned = {}
        for (const [k, v] of Object.entries(fixFields)) {
          if (!String(v).trim()) {
            setStreamError(`Please enter a value for ${k}.`)
            return
          }
          cleaned[k] = String(v).trim()
        }
        setFormData((prev) => ({ ...prev, ...cleaned }))
        fd.append('field_updates', JSON.stringify(cleaned))
        summaryText = `Updated fields: ${Object.entries(cleaned)
          .map(([k, v]) => `${k}=${v}`)
          .join(', ')}`
      } else if (activeFixWidget.widget_type === 'explain_dba') {
        if (!fixExplanation.trim()) {
          setStreamError('Please provide a brief DBA / trade-name explanation or click "I don\'t have this right now".')
          return
        }
        fd.append('explanation', fixExplanation.trim())
        summaryText = `DBA Explanation: "${fixExplanation.trim()}"`
      }
    }

    setActiveFixWidget(null)
    setIsStreaming(true)
    setChatHistory((prev) => [
      ...prev,
      {
        id: `clarify-msg-${Date.now()}`,
        sender: 'vendor',
        message_type: 'text',
        content: { text: summaryText },
      },
    ])

    try {
      await streamMultipartSSE('/api/vendor/clarify', fd, {
        onEvent: handleSSEEvent,
      })
    } catch (err) {
      setStreamError(err.message || 'Connection interrupted during clarification verification.')
    } finally {
      setIsStreaming(false)
    }
  }

  const copyEmailNotice = (text) => {
    navigator.clipboard?.writeText(text || '')
    setCopiedTicketId(true)
    setTimeout(() => setCopiedTicketId(false), 2000)
  }

  // ---------------------------------------------------------------------------
  // Executive Full-Page Split Login Screen (No outer scroll, zero dead space)
  // ---------------------------------------------------------------------------
  if (!activeVendorId) {
    return (
      <div className="h-full w-full p-4 sm:p-5 lg:overflow-hidden">
        <div className="grid h-full w-full grid-cols-1 gap-5 lg:grid-cols-12">
          {/* Left Sign-In & Onboarding Guide Card */}
          <div className="lg:col-span-5 flex h-full flex-col justify-between rounded-2xl border border-slate-200 bg-white p-6 shadow-sm overflow-y-auto">
            <div className="space-y-5">
              <div className="flex items-center gap-3">
                <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-indigo-600 text-white shadow-sm">
                  <Sparkles className="h-5 w-5" />
                </div>
                <div>
                  <h1 className="text-xl font-bold text-slate-900">Vendor Onboarding Portal</h1>
                  <p className="text-xs text-slate-500">
                    Sign in with a Vendor ID to start a new application or resume a pending review
                  </p>
                </div>
              </div>

              <form onSubmit={handleLogin} className="space-y-4">
                <div>
                  <label className="block text-xs font-semibold uppercase tracking-wider text-slate-600 mb-1.5">
                    Vendor ID
                  </label>
                  <input
                    type="text"
                    value={vendorIdInput}
                    onChange={(e) => setVendorIdInput(e.target.value)}
                    placeholder="e.g., VND-ACME-01"
                    className="w-full rounded-xl border border-slate-300 px-3.5 py-2.5 text-sm font-medium text-slate-900 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
                  />
                </div>

                <div>
                  <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-2">
                    Quick Fill Vendor IDs
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {['VND-ACME-01', 'VND-NOVAGRID-01', 'VND-VERVE-03', 'VND-CLOUDSPARK-05'].map((id) => (
                      <button
                        key={id}
                        type="button"
                        onClick={() => setVendorIdInput(id)}
                        className={`rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
                          vendorIdInput === id
                            ? 'border-indigo-400 bg-indigo-50 text-indigo-700'
                            : 'border-slate-200 bg-slate-50 text-slate-700 hover:border-indigo-300 hover:bg-indigo-50/50'
                        }`}
                      >
                        {id}
                      </button>
                    ))}
                  </div>
                </div>

                {loginError && (
                  <div className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-700">
                    <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                    <span>{loginError}</span>
                  </div>
                )}

                <button
                  type="submit"
                  disabled={sessionLoading}
                  className="flex w-full items-center justify-center gap-2 rounded-xl bg-slate-900 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-slate-800 disabled:opacity-60"
                >
                  {sessionLoading ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      Checking Session...
                    </>
                  ) : (
                    <>
                      Continue to Onboarding
                      <ChevronRight className="h-4 w-4" />
                    </>
                  )}
                </button>
              </form>

              {/* Supported Jurisdictions & 3-Step Summary */}
              <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-3.5 space-y-2">
                <p className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                  3-Step Automated Verification
                </p>
                <div className="space-y-1.5 text-xs text-slate-600">
                  <div className="flex items-center gap-2">
                    <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-indigo-100 text-[10px] font-bold text-indigo-700">1</span>
                    <span>Submit legal entity, tax ID, and payout bank details</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-indigo-100 text-[10px] font-bold text-indigo-700">2</span>
                    <span>Upload Tax Certificate, Bank Proof &amp; Compliance Cert</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-indigo-100 text-[10px] font-bold text-indigo-700">3</span>
                    <span>Real-time validation for India (GSTIN/IFSC) &amp; US (EIN/ABA)</span>
                  </div>
                </div>
              </div>
            </div>

            <div className="mt-4 border-t border-slate-100 pt-4">
              <div className="grid grid-cols-3 gap-2.5 text-center">
                <div className="rounded-xl bg-slate-50 p-2.5 border border-slate-100">
                  <p className="text-base font-bold text-slate-900">7</p>
                  <p className="text-[11px] text-slate-500">Live Checks</p>
                </div>
                <div className="rounded-xl bg-slate-50 p-2.5 border border-slate-100">
                  <p className="text-base font-bold text-indigo-600">Vision</p>
                  <p className="text-[11px] text-slate-500">Batch Multimodal</p>
                </div>
                <div className="rounded-xl bg-slate-50 p-2.5 border border-slate-100">
                  <p className="text-base font-bold text-emerald-600">SSE</p>
                  <p className="text-[11px] text-slate-500">Real-Time Trace</p>
                </div>
              </div>
            </div>
          </div>

          {/* Right Architecture & 1-Click Scenario Launcher */}
          <div className="lg:col-span-7 flex h-full flex-col justify-between rounded-2xl border border-slate-200 bg-white p-6 shadow-sm overflow-y-auto gap-4">
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Layers className="h-4 w-4 text-indigo-600" />
                  <h2 className="text-sm font-bold text-slate-900">
                    Hybrid Agentic Compliance Architecture
                  </h2>
                </div>
                <span className="rounded-full bg-indigo-50 px-2.5 py-0.5 text-[11px] font-semibold text-indigo-700">
                  Deterministic + LangGraph AI
                </span>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-3.5">
                  <div className="flex items-center gap-1.5 text-xs font-bold text-slate-800">
                    <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" />
                    1. Hard Rules (Python)
                  </div>
                  <p className="mt-1.5 text-[11px] text-slate-600 leading-relaxed">
                    India GSTIN/IFSC &amp; US EIN/Routing regex, document expiry, and sanctions watchlist checks.
                  </p>
                </div>
                <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-3.5">
                  <div className="flex items-center gap-1.5 text-xs font-bold text-slate-800">
                    <Cpu className="h-3.5 w-3.5 text-indigo-600" />
                    2. Gemini Vision
                  </div>
                  <p className="mt-1.5 text-[11px] text-slate-600 leading-relaxed">
                    Native PDF/image extraction and cross-document conflict vs. DBA variation classification.
                  </p>
                </div>
                <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-3.5">
                  <div className="flex items-center gap-1.5 text-xs font-bold text-slate-800">
                    <Bot className="h-3.5 w-3.5 text-amber-600" />
                    3. Clarification Loop
                  </div>
                  <p className="mt-1.5 text-[11px] text-slate-600 leading-relaxed">
                    Auto-approves clean vendors, halts hard fraud immediately, and guides fixable issues.
                  </p>
                </div>
              </div>
            </div>

            <div className="flex flex-1 flex-col justify-between space-y-2.5">
              <div className="flex items-center justify-between">
                <p className="text-xs font-bold uppercase tracking-wider text-slate-500">
                  1-Click Demo Scenarios (Pre-fills Form &amp; Vendor ID)
                </p>
                <span className="text-[11px] text-slate-400">PDFs in /mock_docs/</span>
              </div>
              <div className="flex flex-1 flex-col divide-y divide-slate-100 rounded-xl border border-slate-200 overflow-hidden">
                {DEMO_SCENARIOS.map((sc) => {
                  const toneMap = {
                    emerald: 'bg-emerald-50 text-emerald-700 border-emerald-200',
                    rose: 'bg-rose-50 text-rose-700 border-rose-200',
                    amber: 'bg-amber-50 text-amber-700 border-amber-200',
                    indigo: 'bg-indigo-50 text-indigo-700 border-indigo-200',
                  }
                  return (
                    <button
                      key={sc.id}
                      type="button"
                      disabled={sessionLoading}
                      onClick={() => loginWithVendorId(sc.vendorId, sc)}
                      className="flex flex-1 w-full items-center justify-between gap-3 bg-white px-4 py-3 text-left transition hover:bg-indigo-50/40 disabled:opacity-60"
                    >
                      <div className="min-w-0">
                        <p className="text-xs font-bold text-slate-900 truncate">{sc.label}</p>
                        <p className="text-[11px] text-slate-500 truncate mt-0.5">{sc.expectedOutcome}</p>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <span
                          className={`rounded-full border px-2.5 py-0.5 text-[10px] font-semibold ${
                            toneMap[sc.badgeTone] || toneMap.indigo
                          }`}
                        >
                          {sc.badge}
                        </span>
                        <ChevronRight className="h-3.5 w-3.5 text-slate-400" />
                      </div>
                    </button>
                  )
                })}
              </div>
            </div>
          </div>
        </div>
      </div>
    )
  }

  // ---------------------------------------------------------------------------
  // Viewport-Locked Split-Screen Logged-In Portal
  // ---------------------------------------------------------------------------
  return (
    <div className="flex h-full w-full flex-col gap-3 px-4 py-3 sm:px-6 lg:overflow-hidden">
      {/* Compact Top Demo Bar */}
      <div className="shrink-0 rounded-2xl border border-slate-200 bg-white px-4 py-2.5 shadow-sm">
        <div className="flex flex-col gap-2 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="inline-flex items-center gap-1.5 rounded-lg bg-slate-100 px-2.5 py-1 text-xs font-semibold text-slate-700">
              <User className="h-3.5 w-3.5 text-indigo-600" />
              {activeVendorId}
            </span>
            {ticket?.ticket_code && (
              <span className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-50 px-2.5 py-1 text-xs font-semibold text-indigo-700">
                Ticket: {ticket.ticket_code}
              </span>
            )}
            {ticket?.status && <StatusBadge status={ticket.status} />}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              Demo Scenario:
            </label>
            <select
              value={selectedScenarioId}
              onChange={(e) => handleScenarioChange(e.target.value)}
              disabled={isStreaming}
              className="rounded-xl border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-800 focus:border-indigo-500 focus:outline-none disabled:opacity-60"
            >
              <option value="">-- Select a test scenario --</option>
              {DEMO_SCENARIOS.map((sc) => (
                <option key={sc.id} value={sc.id}>
                  {sc.label}
                </option>
              ))}
            </select>

            <button
              type="button"
              disabled={isStreaming}
              onClick={() => resetForNewApplication(true)}
              className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              title="Start a fresh submission"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              New Application
            </button>

            <button
              type="button"
              disabled={isStreaming}
              onClick={() => resetForNewApplication(false)}
              className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-2.5 py-1 text-xs font-semibold text-slate-600 hover:bg-slate-50 hover:text-rose-600 disabled:opacity-50"
            >
              <LogOut className="h-3.5 w-3.5" />
              Switch Vendor
            </button>
          </div>
        </div>

        {selectedScenario && (
          <div className="mt-2 flex items-center gap-2 rounded-xl border border-indigo-100 bg-indigo-50/70 px-3 py-1.5 text-xs text-indigo-950">
            <Info className="h-3.5 w-3.5 shrink-0 text-indigo-600" />
            <span className="font-semibold truncate">{selectedScenario.expectedOutcome}</span>
            <span className="hidden xl:inline text-indigo-700 font-mono text-[11px] truncate">
              — {selectedScenario.mockFilesHint}
            </span>
          </div>
        )}
      </div>

      {/* Split-Screen Grid locked to remaining viewport height */}
      <div className="flex-1 min-h-0 grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* LEFT PANEL: Live Conversational Agent */}
        <section className="lg:col-span-7 flex h-full min-h-0 flex-col rounded-2xl border border-slate-200 bg-white shadow-sm overflow-hidden">
          <div className="shrink-0 flex items-center justify-between border-b border-slate-100 bg-slate-50/70 px-4 py-2.5">
            <div className="flex items-center gap-2.5">
              <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-indigo-600 text-white">
                <Bot className="h-4 w-4" />
              </div>
              <div>
                <h2 className="text-sm font-bold text-slate-900">Onboarding Verification Agent</h2>
                <p className="text-[11px] text-slate-500">
                  {isStreaming
                    ? liveStatusMsg || 'Analyzing documents & compliance rules...'
                    : 'Interactive intake, real-time clarification & decisioning'}
                </p>
              </div>
            </div>
            {isStreaming && (
              <span className="inline-flex items-center gap-1.5 rounded-full bg-indigo-50 px-2.5 py-0.5 text-xs font-semibold text-indigo-700">
                <Loader2 className="h-3 w-3 animate-spin" />
                Live SSE
              </span>
            )}
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-3">
            {chatHistory.map((msg) => {
              const isVendor = msg.sender === 'vendor'

              if (msg.message_type === 'text') {
                return (
                  <div
                    key={msg.id}
                    className={`flex gap-2.5 ${isVendor ? 'justify-end' : 'justify-start'}`}
                  >
                    {!isVendor && (
                      <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-indigo-100 text-indigo-700 mt-0.5">
                        <Bot className="h-3.5 w-3.5" />
                      </div>
                    )}
                    <div
                      className={`max-w-[88%] rounded-2xl px-3.5 py-2 text-xs leading-relaxed whitespace-pre-line ${
                        isVendor
                          ? 'bg-slate-900 text-white rounded-br-sm'
                          : 'border border-slate-200 bg-slate-50 text-slate-800 rounded-bl-sm'
                      }`}
                    >
                      {msg.content?.text}
                    </div>
                  </div>
                )
              }

              if (msg.message_type === 'form_card') {
                const sub = msg.content?.submitted_data || {}
                const fileNames = msg.content?.files || {}
                return (
                  <div key={msg.id} className="flex justify-end">
                    <div className="w-full max-w-lg rounded-2xl border border-slate-200 bg-slate-900 p-3.5 text-white shadow-sm">
                      <div className="flex items-center justify-between border-b border-slate-700 pb-1.5 mb-2.5">
                        <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-300">
                          Submitted Application Snapshot
                        </span>
                        <span className="text-[11px] text-emerald-400 font-medium">Sent</span>
                      </div>
                      <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs">
                        <div>
                          <span className="text-slate-400">Legal Name:</span>{' '}
                          <span className="font-medium">{sub.legal_name}</span>
                        </div>
                        <div>
                          <span className="text-slate-400">Country:</span>{' '}
                          <span className="font-medium">{sub.country}</span>
                        </div>
                        <div>
                          <span className="text-slate-400">Tax ID:</span>{' '}
                          <span className="font-mono">{sub.tax_id}</span>
                        </div>
                        <div>
                          <span className="text-slate-400">Bank Code:</span>{' '}
                          <span className="font-mono">{sub.bank_code}</span>
                        </div>
                        <div className="col-span-2">
                          <span className="text-slate-400">Account #:</span>{' '}
                          <span className="font-mono">{sub.bank_account}</span>
                        </div>
                      </div>
                      <div className="mt-2.5 flex flex-wrap gap-1.5 border-t border-slate-700 pt-2">
                        {Object.entries(fileNames).map(([slot, fname]) => (
                          <span
                            key={slot}
                            className="inline-flex items-center gap-1 rounded-md bg-slate-800 px-2 py-0.5 text-[11px] text-slate-200"
                          >
                            <FileText className="h-3 w-3 text-indigo-400" />
                            {fname}
                          </span>
                        ))}
                      </div>
                    </div>
                  </div>
                )
              }

              if (msg.message_type === 'fix_widget') {
                return (
                  <div key={msg.id} className="flex gap-2.5 justify-start">
                    <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-amber-100 text-amber-700 mt-0.5">
                      <AlertTriangle className="h-3.5 w-3.5" />
                    </div>
                    <div className="max-w-[90%] rounded-2xl border border-amber-200 bg-amber-50/70 p-3 text-xs text-amber-950">
                      <p className="font-semibold">{msg.content?.message}</p>
                      <p className="mt-1 text-amber-800">{msg.content?.fix_widget?.description}</p>
                    </div>
                  </div>
                )
              }

              if (msg.message_type === 'ticket_card') {
                const tc = msg.content || {}
                return (
                  <div key={msg.id} className="flex gap-2.5 justify-start">
                    <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-indigo-100 text-indigo-700 mt-0.5">
                      <Bot className="h-3.5 w-3.5" />
                    </div>
                    <div className="w-full max-w-xl rounded-2xl border border-slate-200 bg-white p-3.5 shadow-sm space-y-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-2.5">
                        <div>
                          <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                            Verification Ticket
                          </p>
                          <p className="text-sm font-bold text-slate-900">{tc.ticket_code}</p>
                        </div>
                        <div className="flex items-center gap-2">
                          <StatusBadge status={tc.status} />
                          <RiskBadge riskLevel={tc.risk_level} />
                        </div>
                      </div>

                      <p className="text-xs text-slate-700">{tc.summary}</p>

                      {Array.isArray(tc.failed_checks) && tc.failed_checks.length > 0 && (
                        <div className="rounded-xl border border-slate-200 bg-slate-50 p-2.5 space-y-1">
                          <p className="text-[11px] font-semibold text-slate-700">Flagged Findings:</p>
                          {tc.failed_checks.map((fc, idx) => (
                            <div key={idx} className="text-[11px] text-slate-600">
                              <span className="font-semibold text-slate-800">{fc.title}:</span>{' '}
                              {fc.detail}
                            </div>
                          ))}
                        </div>
                      )}

                      {tc.vendor_email_draft && (
                        <div className="rounded-xl border border-slate-200 bg-slate-50 p-2.5">
                          <div className="flex items-center justify-between mb-1">
                            <span className="text-[11px] font-semibold text-slate-700">
                              Vendor Action Notice / Email Draft
                            </span>
                            <button
                              type="button"
                              onClick={() => copyEmailNotice(tc.vendor_email_draft)}
                              className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[10px] font-medium text-slate-600 hover:text-slate-900"
                            >
                              {copiedTicketId ? (
                                <>
                                  <Check className="h-3 w-3 text-emerald-600" />
                                  Copied
                                </>
                              ) : (
                                <>
                                  <Copy className="h-3 w-3" />
                                  Copy
                                </>
                              )}
                            </button>
                          </div>
                          <pre className="whitespace-pre-wrap font-sans text-[11px] text-slate-700 leading-relaxed">
                            {tc.vendor_email_draft}
                          </pre>
                        </div>
                      )}
                    </div>
                  </div>
                )
              }

              return null
            })}

            {/* Interactive Initial Form + Upload Cards */}
            {!isSubmitted && (
              <form onSubmit={handleSubmitOnboarding} className="space-y-3">
                <div className="rounded-2xl border border-slate-200 bg-slate-50/70 p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <h3 className="text-xs font-bold uppercase tracking-wider text-slate-800">
                      Step 1: Company, Tax & Banking Details
                    </h3>
                    <span className="rounded bg-white px-1.5 py-0.5 text-[10px] font-semibold text-slate-500 border border-slate-200">
                      form_card
                    </span>
                  </div>

                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                        Legal Business Name *
                      </label>
                      <input
                        type="text"
                        required
                        value={formData.legal_name}
                        onChange={(e) => setFormData({ ...formData, legal_name: e.target.value })}
                        placeholder="e.g., NovaGrid Systems Pvt Ltd"
                        className="w-full rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs focus:border-indigo-500 focus:outline-none"
                      />
                    </div>

                    <div>
                      <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                        Country / Jurisdiction *
                      </label>
                      <select
                        value={formData.country}
                        onChange={(e) => setFormData({ ...formData, country: e.target.value })}
                        className="w-full rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs focus:border-indigo-500 focus:outline-none"
                      >
                        <option value="India">India (GSTIN + IFSC)</option>
                        <option value="US">United States (EIN + Routing #)</option>
                      </select>
                    </div>

                    <div>
                      <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                        {formData.country === 'India' ? 'GSTIN (15 chars) *' : 'US EIN (XX-XXXXXXX) *'}
                      </label>
                      <input
                        type="text"
                        required
                        value={formData.tax_id}
                        onChange={(e) => setFormData({ ...formData, tax_id: e.target.value })}
                        placeholder={formData.country === 'India' ? '29AABCN4821K1Z9' : '12-3456789'}
                        className="w-full rounded-xl border border-slate-300 bg-white px-3 py-1.5 font-mono text-xs focus:border-indigo-500 focus:outline-none"
                      />
                    </div>

                    <div>
                      <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                        Bank Account Number *
                      </label>
                      <input
                        type="text"
                        required
                        value={formData.bank_account}
                        onChange={(e) => setFormData({ ...formData, bank_account: e.target.value })}
                        placeholder="50200048192034"
                        className="w-full rounded-xl border border-slate-300 bg-white px-3 py-1.5 font-mono text-xs focus:border-indigo-500 focus:outline-none"
                      />
                    </div>

                    <div>
                      <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                        {formData.country === 'India' ? 'IFSC Code (11 chars) *' : 'ABA Routing # (9 digits) *'}
                      </label>
                      <input
                        type="text"
                        required
                        value={formData.bank_code}
                        onChange={(e) => setFormData({ ...formData, bank_code: e.target.value })}
                        placeholder={formData.country === 'India' ? 'HDFC0001234' : '021000021'}
                        className="w-full rounded-xl border border-slate-300 bg-white px-3 py-1.5 font-mono text-xs focus:border-indigo-500 focus:outline-none"
                      />
                    </div>

                    <div>
                      <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                        Finance Contact Email
                      </label>
                      <input
                        type="email"
                        value={formData.contact_email}
                        onChange={(e) => setFormData({ ...formData, contact_email: e.target.value })}
                        placeholder="accounts@company.com"
                        className="w-full rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs focus:border-indigo-500 focus:outline-none"
                      />
                    </div>
                  </div>
                </div>

                <div className="rounded-2xl border border-slate-200 bg-slate-50/70 p-3.5 space-y-2">
                  <div className="flex items-center justify-between">
                    <h3 className="text-xs font-bold uppercase tracking-wider text-slate-800">
                      Step 2: Upload Compliance Documents (PDF / Image)
                    </h3>
                    <span className="rounded bg-white px-1.5 py-0.5 text-[10px] font-semibold text-slate-500 border border-slate-200">
                      upload_card
                    </span>
                  </div>

                  <FileDropSlot
                    slotKey="tax_cert"
                    title="1. Tax Registration Certificate *"
                    subtitle="GST Certificate or IRS EIN / W-9 (PDF, PNG, JPG)"
                    file={files.tax_cert}
                    disabled={isStreaming}
                    onFileSelect={(k, f) => setFiles((prev) => ({ ...prev, [k]: f }))}
                    onClear={(k) => setFiles((prev) => ({ ...prev, [k]: null }))}
                  />
                  <FileDropSlot
                    slotKey="bank_proof"
                    title="2. Bank Proof / Cancelled Cheque *"
                    subtitle="Cancelled Cheque or Bank Verification Letter"
                    file={files.bank_proof}
                    disabled={isStreaming}
                    onFileSelect={(k, f) => setFiles((prev) => ({ ...prev, [k]: f }))}
                    onClear={(k) => setFiles((prev) => ({ ...prev, [k]: null }))}
                  />
                  <FileDropSlot
                    slotKey="compliance_doc"
                    title="3. Security / Compliance Certificate *"
                    subtitle="Unexpired ISO 27001, SOC 2, or Business License"
                    file={files.compliance_doc}
                    disabled={isStreaming}
                    onFileSelect={(k, f) => setFiles((prev) => ({ ...prev, [k]: f }))}
                    onClear={(k) => setFiles((prev) => ({ ...prev, [k]: null }))}
                  />
                </div>

                <button
                  type="submit"
                  disabled={isStreaming}
                  className="flex w-full items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-indigo-700 disabled:opacity-60"
                >
                  <Send className="h-4 w-4" />
                  Submit & Run Live Agent Verification
                </button>
              </form>
            )}

            {/* Active Clarification fix_widget */}
            {activeFixWidget && !isStreaming && (
              <div className="rounded-2xl border-2 border-amber-300 bg-white p-3.5 shadow-md space-y-2.5">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <AlertTriangle className="h-4 w-4 text-amber-600" />
                    <h4 className="text-xs font-bold text-slate-900">{activeFixWidget.title}</h4>
                  </div>
                  <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-[10px] font-semibold text-amber-800">
                    Attempt {activeFixWidget.round} of 2
                  </span>
                </div>

                <p className="text-xs text-slate-600">{activeFixWidget.description}</p>

                {activeFixWidget.widget_type === 'reupload' && (
                  <FileDropSlot
                    slotKey={activeFixWidget.target_slot}
                    title={`Upload Corrected ${activeFixWidget.target_slot.replace('_', ' ')}`}
                    subtitle="Drop a valid, unexpired PDF or image"
                    file={fixFile}
                    disabled={isStreaming}
                    onFileSelect={(_, f) => setFixFile(f)}
                    onClear={() => setFixFile(null)}
                  />
                )}

                {activeFixWidget.widget_type === 'edit_fields' && (
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {(activeFixWidget.fields || []).map((field) => (
                      <div key={field.name}>
                        <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                          {field.label}
                        </label>
                        <input
                          type="text"
                          value={fixFields[field.name] ?? ''}
                          onChange={(e) =>
                            setFixFields((prev) => ({ ...prev, [field.name]: e.target.value }))
                          }
                          placeholder={field.placeholder}
                          className="w-full rounded-xl border border-slate-300 px-3 py-1.5 font-mono text-xs focus:border-indigo-500 focus:outline-none"
                        />
                      </div>
                    ))}
                  </div>
                )}

                {activeFixWidget.widget_type === 'explain_dba' && (
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                      Trade Name / DBA Explanation
                    </label>
                    <textarea
                      rows={2}
                      value={fixExplanation}
                      onChange={(e) => setFixExplanation(e.target.value)}
                      placeholder={activeFixWidget.placeholder}
                      className="w-full rounded-xl border border-slate-300 px-3 py-1.5 text-xs focus:border-indigo-500 focus:outline-none"
                    />
                  </div>
                )}

                <div className="flex flex-col gap-2 sm:flex-row sm:items-center pt-1">
                  <button
                    type="button"
                    onClick={() => handleSubmitClarification({ skip: false })}
                    className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-slate-900 px-3 py-2 text-xs font-semibold text-white hover:bg-slate-800"
                  >
                    <FileUp className="h-3.5 w-3.5" />
                    Submit Fix & Re-verify
                  </button>
                  <button
                    type="button"
                    onClick={() => handleSubmitClarification({ skip: true })}
                    className="inline-flex items-center justify-center rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                  >
                    I don&apos;t have this right now
                  </button>
                </div>
              </div>
            )}

            {/* Error Banner */}
            {streamError && (
              <div className="flex items-start justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800">
                <div className="flex items-start gap-2">
                  <AlertCircle className="h-4 w-4 shrink-0 mt-0.5 text-rose-600" />
                  <div>
                    <p className="font-semibold">Verification Error</p>
                    <p className="mt-0.5">{streamError}</p>
                  </div>
                </div>
                {!ticket?.status && (
                  <button
                    type="button"
                    onClick={() => {
                      setIsSubmitted(false)
                      setStreamError('')
                    }}
                    className="shrink-0 rounded-lg border border-rose-300 bg-white px-2.5 py-1 font-semibold text-rose-700 hover:bg-rose-100"
                  >
                    Edit & Retry
                  </button>
                )}
              </div>
            )}
          </div>
        </section>

        {/* RIGHT PANEL: Live Verification Tracker + Extracted Preview */}
        <aside className="lg:col-span-5 flex h-full min-h-0 flex-col gap-3 overflow-hidden">
          {/* Live Stepper */}
          <div className="shrink-0 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
            <div className="flex items-center justify-between border-b border-slate-100 pb-2.5 mb-2.5">
              <div>
                <h2 className="text-sm font-bold text-slate-900">Live Verification Tracker</h2>
                <p className="text-[11px] text-slate-500">
                  Real-time SSE trace • {completedStepsCount}/{INITIAL_STEPS.length} completed
                </p>
              </div>
              <div className="flex items-center gap-1.5">
                {ticket?.clarification_round > 0 && (
                  <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-700">
                    Round {ticket.clarification_round}
                  </span>
                )}
                <span className="rounded-full bg-indigo-50 px-2 py-0.5 text-[10px] font-semibold text-indigo-700">
                  {Math.round((completedStepsCount / INITIAL_STEPS.length) * 100)}%
                </span>
              </div>
            </div>

            <div className="h-1.5 w-full rounded-full bg-slate-100 mb-3 overflow-hidden">
              <div
                className="h-full rounded-full bg-indigo-600 transition-all duration-300"
                style={{ width: `${(completedStepsCount / INITIAL_STEPS.length) * 100}%` }}
              />
            </div>

            <div className="space-y-1.5">
              {INITIAL_STEPS.map((step, idx) => {
                const state = tracker[step.id] || { status: 'pending', summary: 'Waiting' }
                const st = state.status

                let icon = <Clock className="h-3.5 w-3.5 text-slate-400 shrink-0" />
                let badge = (
                  <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-500">
                    Pending
                  </span>
                )
                let rowBorder = 'border-slate-200 bg-white'

                if (st === 'checking') {
                  icon = <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-600 shrink-0" />
                  badge = (
                    <span className="rounded-full bg-indigo-50 px-2 py-0.5 text-[10px] font-semibold text-indigo-700">
                      Checking
                    </span>
                  )
                  rowBorder = 'border-indigo-300 bg-indigo-50/40'
                } else if (st === 'pass') {
                  icon = <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600 shrink-0" />
                  badge = (
                    <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-700">
                      Pass
                    </span>
                  )
                  rowBorder = 'border-emerald-200 bg-emerald-50/30'
                } else if (st === 'warn') {
                  icon = <AlertTriangle className="h-3.5 w-3.5 text-amber-600 shrink-0" />
                  badge = (
                    <span className="rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-700">
                      Soft Flag
                    </span>
                  )
                  rowBorder = 'border-amber-200 bg-amber-50/40'
                } else if (st === 'flag') {
                  icon = <XCircle className="h-3.5 w-3.5 text-rose-600 shrink-0" />
                  badge = (
                    <span className="rounded-full bg-rose-50 px-2 py-0.5 text-[10px] font-semibold text-rose-700">
                      Flagged
                    </span>
                  )
                  rowBorder = 'border-rose-200 bg-rose-50/40'
                }

                return (
                  <div
                    key={step.id}
                    className={`rounded-xl border px-3 py-1.5 transition-all ${rowBorder}`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        {icon}
                        <p className="text-xs font-semibold text-slate-900 truncate">
                          {idx + 1}. {step.label}
                        </p>
                        <span className="hidden sm:inline text-[10px] text-slate-400">
                          • {step.group}
                        </span>
                      </div>
                      {badge}
                    </div>
                    {state.summary && st !== 'pending' && (
                      <p className="mt-1 pl-5 text-[11px] text-slate-600 leading-snug line-clamp-2">
                        {state.summary}
                      </p>
                    )}
                  </div>
                )
              })}
            </div>
          </div>

          {/* Scrollable Extracted Document Fields Preview */}
          <div className="flex-1 min-h-0 flex flex-col rounded-2xl border border-slate-200 bg-white shadow-sm overflow-hidden">
            <button
              type="button"
              onClick={() => setExtractedExpanded((v) => !v)}
              className="shrink-0 flex w-full items-center justify-between border-b border-slate-100 px-4 py-2.5 text-left hover:bg-slate-50"
            >
              <div>
                <h3 className="text-xs font-bold uppercase tracking-wider text-slate-900">
                  Extracted Document Fields
                </h3>
                <p className="text-[11px] text-slate-500">
                  Native Gemini multimodal structured output
                </p>
              </div>
              {extractedExpanded ? (
                <ChevronDown className="h-4 w-4 text-slate-500" />
              ) : (
                <ChevronRight className="h-4 w-4 text-slate-500" />
              )}
            </button>

            {extractedExpanded && (
              <div className="flex-1 min-h-0 overflow-y-auto p-3 space-y-2">
                {[
                  {
                    slot: 'tax_cert',
                    title: 'Tax Certificate',
                    expect: 'Entity Name, Trade/DBA, GSTIN / EIN',
                  },
                  {
                    slot: 'bank_proof',
                    title: 'Bank Proof',
                    expect: 'Account Holder, Account #, IFSC / Routing',
                  },
                  {
                    slot: 'compliance_doc',
                    title: 'Compliance Cert',
                    expect: 'Certified Entity, Standard, Expiry Date',
                  },
                ].map(({ slot, title, expect }) => {
                  const doc = extractedData[slot]
                  if (!doc) {
                    const attached = files[slot]
                    return (
                      <div
                        key={slot}
                        className="rounded-xl border border-dashed border-slate-200 bg-slate-50/60 px-3 py-2 text-xs"
                      >
                        <div className="flex items-center justify-between">
                          <span className="font-semibold text-slate-700">{title}</span>
                          <span className="text-[10px] font-medium text-slate-400">
                            {attached ? `Attached: ${attached.name}` : 'Awaiting upload'}
                          </span>
                        </div>
                        <p className="mt-0.5 text-[11px] text-slate-400">Extracts: {expect}</p>
                      </div>
                    )
                  }
                  return (
                    <div
                      key={slot}
                      className="rounded-xl border border-slate-200 bg-slate-50 p-2.5 text-xs space-y-1"
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-bold uppercase tracking-wide text-slate-700 text-[11px]">
                          {title}
                        </span>
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                            doc.matches_expected_type
                              ? 'bg-emerald-100 text-emerald-800'
                              : 'bg-rose-100 text-rose-800'
                          }`}
                        >
                          {doc.classified_type} ({Math.round((doc.confidence || 0) * 100)}%)
                        </span>
                      </div>
                      <div className="grid grid-cols-2 gap-x-2 gap-y-0.5 pt-0.5 text-[11px] text-slate-600">
                        {doc.entity_name && (
                          <div className="col-span-2 truncate">
                            <span className="font-semibold text-slate-700">Entity:</span> {doc.entity_name}
                          </div>
                        )}
                        {doc.trade_name && (
                          <div className="col-span-2 truncate">
                            <span className="font-semibold text-slate-700">Trade/DBA:</span> {doc.trade_name}
                          </div>
                        )}
                        {doc.tax_id && (
                          <div className="truncate">
                            <span className="font-semibold text-slate-700">Tax ID:</span>{' '}
                            <span className="font-mono">{doc.tax_id}</span>
                          </div>
                        )}
                        {doc.account_holder_name && (
                          <div className="col-span-2 truncate">
                            <span className="font-semibold text-slate-700">Holder:</span>{' '}
                            {doc.account_holder_name}
                          </div>
                        )}
                        {doc.account_number && (
                          <div className="truncate">
                            <span className="font-semibold text-slate-700">Acct #:</span>{' '}
                            <span className="font-mono">{doc.account_number}</span>
                          </div>
                        )}
                        {doc.bank_code && (
                          <div className="truncate">
                            <span className="font-semibold text-slate-700">Code:</span>{' '}
                            <span className="font-mono">{doc.bank_code}</span>
                          </div>
                        )}
                        {doc.expiry_date && (
                          <div className="truncate">
                            <span className="font-semibold text-slate-700">Expiry:</span>{' '}
                            <span className="font-mono">{doc.expiry_date}</span>
                          </div>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </aside>
      </div>
    </div>
  )
}
