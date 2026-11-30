import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Download,
  Eye,
  FileCheck,
  FileCheck2,
  FileText,
  FileUp,
  Info,
  Layers,
  Loader2,
  LogOut,
  Mail,
  MessageSquare,
  Send,
  ShieldCheck,
  Terminal,
  UploadCloud,
  User,
  X,
  XCircle,
} from 'lucide-react'
import {
  askTicketQuestion,
  downloadAuditCertificatePdf,
  getTicketDocumentUrl,
  startVendorSession,
  streamMultipartSSE,
} from '../api'
import { DEMO_SCENARIOS } from '../demoScenarios'
import DocumentPreviewModal from './DocumentPreviewModal'
import DocumentScanCard from './DocumentScanCard'
import { RiskBadge, StatusBadge } from './StatusBadges'
import { downloadTicketDataUrl, generateTicketImageDataUrl } from '../utils/ticketImage'

const ALLOWED_EXTS = ['.pdf', '.png', '.jpg', '.jpeg', '.webp']

const INITIAL_STEPS = [
  { id: 'parse_tax_cert', label: 'parse_tax_cert', group: 'multimodal' },
  { id: 'parse_bank_proof', label: 'parse_bank_proof', group: 'multimodal' },
  { id: 'parse_compliance_doc', label: 'parse_compliance_doc', group: 'multimodal' },
  { id: 'validate_jurisdiction_format', label: 'validate_jurisdiction_format', group: 'deterministic' },
  { id: 'check_document_expiry', label: 'check_document_expiry', group: 'deterministic' },
  { id: 'verify_stamp_signature', label: 'verify_stamp_signature', group: 'authenticity' },
  { id: 'verify_gst_registry', label: 'verify_gst_registry', group: 'registry' },
  { id: 'verify_bank_registry', label: 'verify_bank_registry', group: 'registry' },
  { id: 'check_duplicates_watchlist', label: 'check_duplicates_watchlist', group: 'deterministic' },
  { id: 'cross_verify_fields', label: 'cross_verify_fields', group: 'judgment' },
]

const STEP_DESCRIPTIONS = {
  parse_tax_cert: 'Classifies the tax certificate and extracts legal name, trade name, and tax ID.',
  parse_bank_proof: 'Extracts account holder, account number, bank code, and visual stamp/signature.',
  parse_compliance_doc: 'Extracts certified entity, expiry date, and visual stamp/signature.',
  validate_jurisdiction_format: 'Checks GSTIN/IFSC (India) or EIN/Routing (US) against jurisdiction regex.',
  check_document_expiry: 'Verifies compliance certificate expiry date against today.',
  verify_stamp_signature: 'Evaluates extracted visual_authenticity (signature, seal, and stamp text).',
  verify_gst_registry: 'Queries mock GST registry for registration status (3-state: PASS / FAIL / SKIPPED).',
  verify_bank_registry: 'Queries mock Bank/IFSC registry for active status and holder alignment.',
  check_duplicates_watchlist: 'Screens OFAC/sanctions watchlist and existing finalized tickets.',
  cross_verify_fields: 'Compares submitted form fields against all parsed documents for conflicts or DBA.',
}

function getStepDetailPairs(stepId, state) {
  const d = state?.details
  if (!d || typeof d !== 'object') return []
  const pairs = []

  if (stepId.startsWith('parse_')) {
    if (d.classified_type) pairs.push(['Classified As', d.classified_type])
    if (d.confidence != null) pairs.push(['Confidence', `${Math.round(d.confidence * 100)}%`])
    if (d.entity_name) pairs.push(['Entity', d.entity_name])
    if (d.account_holder_name) pairs.push(['Holder', d.account_holder_name])
    if (d.tax_id) pairs.push(['Tax ID', d.tax_id])
    if (d.bank_code) pairs.push(['Bank Code', d.bank_code])
    if (d.expiry_date) pairs.push(['Expiry', d.expiry_date])
    if (d.visual_authenticity) {
      pairs.push([
        'Stamp / Sig',
        `Sig: ${d.visual_authenticity.has_signature ? 'Yes' : 'No'} · Stamp: ${
          d.visual_authenticity.has_stamp_or_seal ? 'Yes' : 'No'
        }`,
      ])
    }
  } else if (stepId === 'validate_jurisdiction_format') {
    if (d.tax_id_valid != null) pairs.push(['Tax ID Format', d.tax_id_valid ? 'Valid' : 'Invalid'])
    if (d.bank_code_valid != null)
      pairs.push(['Bank Code Format', d.bank_code_valid ? 'Valid' : 'Invalid'])
  } else if (stepId === 'check_document_expiry') {
    if (d.expiry_date) pairs.push(['Expiry Date', d.expiry_date])
    if (d.status) pairs.push(['Validity', d.status])
  } else if (stepId === 'verify_stamp_signature') {
    if (d.issue_type && d.issue_type !== 'NONE') pairs.push(['Issue', d.issue_type])
    if (Array.isArray(d.missing_slots) && d.missing_slots.length > 0) {
      pairs.push(['Missing In', d.missing_slots.join(', ')])
    }
    const docsInfo = d.documents || {}
    for (const [slot, label] of [
      ['bank_proof', 'Bank'],
      ['compliance_doc', 'Compliance'],
      ['tax_cert', 'Tax'],
    ]) {
      const info = docsInfo[slot]
      if (!info) continue
      pairs.push([
        `${label} Auth`,
        `Sig: ${info.has_signature ? 'Yes' : 'No'} · Stamp: ${info.has_stamp_or_seal ? 'Yes' : 'No'}`,
      ])
      if (info.stamp_text) pairs.push([`${label} Stamp`, info.stamp_text])
      if (info.signatory_name) pairs.push([`${label} Signatory`, info.signatory_name])
      if (info.authenticity_notes) pairs.push([`${label} Notes`, info.authenticity_notes])
    }
  } else if (stepId === 'verify_gst_registry') {
    const meta = d.metadata || {}
    if (meta.checksum_valid != null) {
      pairs.push(['Mod-36 Checksum', meta.checksum_valid ? 'Valid' : 'Invalid'])
    }
    if (meta.state_name && meta.state_code) {
      pairs.push(['Decoded State', `${meta.state_name} (${meta.state_code})`])
    }
    if (meta.pan_entity && meta.pan_char) {
      pairs.push(['PAN Entity', `${meta.pan_entity} (${meta.pan_char})`])
    }
    if (meta.registry_status) pairs.push(['Registry', meta.registry_status])
    if (d.record?.legal_name) pairs.push(['Registered Name', d.record.legal_name])
  } else if (stepId === 'verify_bank_registry') {
    const meta = d.metadata || {}
    if (meta.live_verified != null) {
      pairs.push(['Source', meta.live_verified ? 'Live Razorpay IFSC' : 'Sandbox Registry'])
    }
    if (meta.bank_name || d.record?.bank_name) {
      pairs.push(['Bank', meta.bank_name || d.record?.bank_name])
    }
    if (meta.branch || d.record?.branch) {
      pairs.push(['Branch', meta.branch || d.record?.branch])
    }
    if (meta.city || meta.state) {
      pairs.push(['Location', [meta.city, meta.state].filter(Boolean).join(', ')])
    }
    if (d.record?.verified_holder_name) pairs.push(['Holder', d.record.verified_holder_name])
  } else if (stepId === 'check_duplicates_watchlist') {
    pairs.push(['Watchlist Hit', d.watchlist_hit ? 'Yes' : 'No'])
    pairs.push(['Duplicate Hit', d.duplicate_hit ? 'Yes' : 'No'])
  } else if (stepId === 'cross_verify_fields') {
    if (d.overall_classification) pairs.push(['Classification', d.overall_classification])
    if (Array.isArray(d.comparisons)) pairs.push(['Fields Compared', String(d.comparisons.length)])
  }

  return pairs.slice(0, 8)
}

function makeInitialTracker() {
  const map = {}
  for (const s of INITIAL_STEPS) {
    map[s.id] = {
      status: 'pending',
      summary: 'Queued',
      round: 0,
      startedAt: null,
      durationMs: null,
      timestamp: null,
    }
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

function formatDuration(ms) {
  if (ms == null) return null
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(2)}s`
}

function ConfettiBurst() {
  const canvasRef = useRef(null)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    let rafId = 0

    const resize = () => {
      canvas.width = window.innerWidth
      canvas.height = window.innerHeight
    }
    resize()
    window.addEventListener('resize', resize)

    const palette = ['#059669', '#10B981', '#111827', '#F59E0B', '#3B82F6', '#6366F1']
    const cx = canvas.width / 2
    const cy = canvas.height * 0.36
    const particles = Array.from({ length: 85 }, () => {
      const angle = Math.random() * Math.PI * 2
      const speed = 2.2 + Math.random() * 4.5
      return {
        x: cx + (Math.random() - 0.5) * 140,
        y: cy + (Math.random() - 0.5) * 40,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - 2.5,
        w: 5 + Math.random() * 5,
        h: 3 + Math.random() * 4,
        rot: Math.random() * Math.PI * 2,
        vRot: (Math.random() - 0.5) * 0.1,
        color: palette[Math.floor(Math.random() * palette.length)],
        life: 1,
      }
    })

    const tick = () => {
      ctx.clearRect(0, 0, canvas.width, canvas.height)
      let alive = false
      for (const p of particles) {
        p.vy += 0.09 // gentle gravity
        p.vx *= 0.992
        p.x += p.vx
        p.y += p.vy
        p.rot += p.vRot
        p.life -= 0.0055
        if (p.life > 0 && p.y < canvas.height + 20) {
          alive = true
          ctx.save()
          ctx.globalAlpha = Math.max(0, Math.min(1, p.life))
          ctx.translate(p.x, p.y)
          ctx.rotate(p.rot)
          ctx.fillStyle = p.color
          ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h)
          ctx.restore()
        }
      }
      if (alive) {
        rafId = requestAnimationFrame(tick)
      }
    }

    rafId = requestAnimationFrame(tick)
    return () => {
      cancelAnimationFrame(rafId)
      window.removeEventListener('resize', resize)
    }
  }, [])

  return (
    <canvas
      ref={canvasRef}
      className="pointer-events-none fixed inset-0 z-[60]"
      aria-hidden="true"
    />
  )
}

const TOOL_STATUS_MESSAGES = {
  parse_tax_cert: 'Parsing uploaded documents...',
  parse_bank_proof: 'Parsing uploaded documents...',
  parse_compliance_doc: 'Parsing uploaded documents...',
  validate_jurisdiction_format: 'Validating GSTIN & IFSC format...',
  check_document_expiry: 'Checking compliance document expiry...',
  verify_stamp_signature: 'Checking stamp & signature authenticity...',
  verify_gst_registry: 'Querying GST registry...',
  verify_bank_registry: 'Verifying bank & IFSC registry...',
  check_duplicates_watchlist: 'Screening watchlist & duplicate records...',
  cross_verify_fields: 'Cross-verifying entity details...',
}

function parseReasoningLines(rawText) {
  if (!rawText) return []
  return String(rawText)
    .split(/\r?\n+/)
    .map((line) =>
      line
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/\*([^*]+)\*/g, '$1')
        .replace(/__([^_]+)__/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/^\s*[-*•]\s+/, '')
        .trim()
    )
    .filter(Boolean)
}

function updateLatestScanCard(history, updater) {
  const idx = [...history].reverse().findIndex((m) => m.message_type === 'scan_card')
  if (idx === -1) return history
  const realIdx = history.length - 1 - idx
  const target = history[realIdx]
  const nextSlots = updater(target.content?.slots || {})
  const copy = [...history]
  copy[realIdx] = {
    ...target,
    content: {
      ...(target.content || {}),
      slots: nextSlots,
    },
  }
  return copy
}

function finalizeScanCardSlots(history, fallbackStatus = 'verified', fallbackNote = 'Parsed') {
  return updateLatestScanCard(history, (slots) => {
    const next = { ...slots }
    for (const k of Object.keys(next)) {
      if (next[k]?.status === 'scanning') {
        next[k] = { ...next[k], status: fallbackStatus, note: fallbackNote }
      }
    }
    return next
  })
}

function FileDropSlot({ slotKey, title, subtitle, file, disabled, onFileSelect, onClear, onPreview }) {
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
        className={`relative flex cursor-pointer items-center justify-between rounded-md border border-dashed px-3 py-2 transition-colors ${
          disabled
            ? 'cursor-not-allowed border-gray-200 bg-gray-50 opacity-70'
            : dragging
            ? 'border-[#111827] bg-gray-50'
            : file
            ? 'border-emerald-300 bg-emerald-50/40 hover:border-emerald-400'
            : 'border-gray-300 bg-white hover:border-gray-400 hover:bg-gray-50/60'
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
            className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-md border ${
              file
                ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                : 'border-[#E5E7EB] bg-[#F8F9FA] text-[#6B7280]'
            }`}
          >
            {file ? <FileCheck2 className="h-3.5 w-3.5" /> : <UploadCloud className="h-3.5 w-3.5" />}
          </div>
          <div className="min-w-0">
            <p className="text-xs font-medium text-[#111827] truncate">{title}</p>
            {file ? (
              <p className="font-mono text-xs text-emerald-700 truncate">
                {file.name} ({(file.size / 1024).toFixed(1)} KB)
              </p>
            ) : (
              <p className="text-xs text-[#6B7280] truncate">{subtitle}</p>
            )}
          </div>
        </div>
        {file ? (
          <div className="ml-2 flex items-center gap-1 shrink-0">
            {onPreview && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  onPreview(slotKey, file)
                }}
                className="inline-flex items-center gap-1 rounded border border-[#D1D5DB] bg-white px-2 py-0.5 text-xs font-medium text-[#111827] hover:bg-gray-50"
                title="Review uploaded file"
              >
                <Eye className="h-3 w-3 text-[#6B7280]" />
                Review
              </button>
            )}
            {!disabled && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  onClear(slotKey)
                }}
                className="rounded p-1 text-gray-400 hover:bg-white hover:text-rose-600"
                title="Remove file"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        ) : (
          <span className="ml-2 shrink-0 rounded-md border border-[#D1D5DB] bg-white px-2 py-0.5 text-xs font-medium text-[#111827]">
            Browse
          </span>
        )}
      </div>
      {localError && <p className="text-xs font-medium text-rose-600">{localError}</p>}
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
  const [alreadyVerified, setAlreadyVerified] = useState(false)
  const [isStreaming, setIsStreaming] = useState(false)
  const [streamError, setStreamError] = useState('')
  const [ticket, setTicket] = useState(null)
  const [tracker, setTracker] = useState(makeInitialTracker)
  const [extractedData, setExtractedData] = useState({})
  const [extractedModalOpen, setExtractedModalOpen] = useState(false)
  const [chatHistory, setChatHistory] = useState([])
  const [liveStatusMsg, setLiveStatusMsg] = useState('')

  const [activeFixWidget, setActiveFixWidget] = useState(null)
  const [fixFields, setFixFields] = useState({})
  const [fixExplanation, setFixExplanation] = useState('')
  const [fixFile, setFixFile] = useState(null)
  const [copiedTicketId, setCopiedTicketId] = useState(false)
  const [copiedTicketCode, setCopiedTicketCode] = useState(false)
  const [expandedEmailIds, setExpandedEmailIds] = useState({})
  const [qaInput, setQaInput] = useState('')
  const [qaBusy, setQaBusy] = useState(false)
  const [hasAskedQuestion, setHasAskedQuestion] = useState(false)
  const [previewDoc, setPreviewDoc] = useState(null)
  const [ticketModal, setTicketModal] = useState(null)
  const [ticketDownloaded, setTicketDownloaded] = useState(false)
  const [certBusyId, setCertBusyId] = useState(null)
  const [hoveredStepId, setHoveredStepId] = useState(null)
  const chatBottomRef = useRef(null)

  useEffect(() => {
    chatBottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [chatHistory, isStreaming, qaBusy, liveStatusMsg, activeFixWidget, streamError])

  const closePreviewDoc = () => {
    if (previewDoc?.isObjectUrl && previewDoc?.url) {
      URL.revokeObjectURL(previewDoc.url)
    }
    setPreviewDoc(null)
  }

  const openDocumentPreview = (slot, explicitFile = null, fallbackName = null) => {
    const localFile = explicitFile || files[slot]
    if (localFile) {
      const objUrl = URL.createObjectURL(localFile)
      setPreviewDoc({
        slot,
        filename: localFile.name,
        mimeType: localFile.type,
        subtitle: `${activeVendorId}${ticket?.ticket_code ? ` • ${ticket.ticket_code}` : ''}`,
        url: objUrl,
        isObjectUrl: true,
      })
      return
    }
    if (ticket?.id) {
      const uploadedPath = ticket?.submitted_data?.uploaded_files?.[slot]
      const fname = fallbackName || (uploadedPath ? String(uploadedPath).split('/').pop() : `${slot}.pdf`)
      setPreviewDoc({
        slot,
        filename: fname,
        subtitle: `${activeVendorId}${ticket?.ticket_code ? ` • ${ticket.ticket_code}` : ''}`,
        url: getTicketDocumentUrl(ticket.id, slot),
        isObjectUrl: false,
      })
    }
  }

  const selectedScenario = useMemo(
    () => DEMO_SCENARIOS.find((s) => s.id === selectedScenarioId) || null,
    [selectedScenarioId]
  )

  const completedStepsCount = useMemo(
    () =>
      Object.values(tracker).filter((t) => ['pass', 'warn', 'flag', 'skipped'].includes(t.status))
        .length,
    [tracker]
  )

  const resetForNewApplication = (keepVendor = true) => {
    setFormData({ ...EMPTY_FORM })
    setFiles({ tax_cert: null, bank_proof: null, compliance_doc: null })
    setIsSubmitted(false)
    setAlreadyVerified(false)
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
    setQaInput('')
    setQaBusy(false)
    setHasAskedQuestion(false)
    setChatHistory([
      {
        id: 'welcome',
        sender: 'agent',
        message_type: 'text',
        content: {
          text:
            'Onboarding intake initialized. Complete the three steps below to run automated compliance verification:\n' +
            '1. Provide legal entity, tax ID, and payout banking details.\n' +
            '2. Attach Tax Certificate, Bank Proof, and Compliance Certificate.\n' +
            '3. Review real-time deterministic and document checks.',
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
          startedAt: null,
          durationMs: null,
          timestamp: log.created_at
            ? new Date(log.created_at).toLocaleTimeString([], { hour12: false })
            : null,
          cacheHit: Boolean(log.details.cache_hit),
          details: log.details.result || null,
        }
      }
    }
    if (Object.keys(savedTools).length > 0) {
      for (const [k, v] of Object.entries(savedTools)) {
        if (nextTracker[k] && nextTracker[k].status === 'pending') {
          nextTracker[k] = {
            status: v.passed === false || v.flagged ? 'flag' : v.status === 'SKIPPED' ? 'skipped' : 'pass',
            summary: v.message || v.summary || 'Completed',
            round: t.clarification_round || 0,
            startedAt: null,
            durationMs: null,
            timestamp: null,
            details: v,
          }
        }
      }
    }
    setTracker(nextTracker)

    const msgs = res.messages || res.chat_messages || []
    const isFinalized = Boolean(res.already_verified)
    setAlreadyVerified(isFinalized)

    const hasTicketCard = msgs.some((m) => m.message_type === 'ticket_card')
    const fallbackCard =
      isFinalized && !hasTicketCard
        ? [
            {
              id: `finalized-${t.id}`,
              sender: 'agent',
              message_type: 'ticket_card',
              content: {
                ticket_id: t.id,
                ticket_code: t.ticket_code,
                status: t.status,
                risk_level: t.risk_level,
                summary: t.agent_reasoning || `Final verification status: ${t.status}`,
                vendor_email_draft: t.vendor_email_draft,
                failed_checks: [],
              },
            },
          ]
        : []

    setChatHistory([
      {
        id: isFinalized ? 'already-verified-banner' : 'resumed-banner',
        sender: 'agent',
        message_type: 'text',
        content: {
          text: isFinalized
            ? `Verification already completed for this Vendor ID (${t.ticket_code} • ${t.status}). Displaying existing ticket in read-only mode.`
            : `Resumed existing onboarding session${t.ticket_code ? ` for ticket ${t.ticket_code}` : ''} (Status: ${t.status}).`,
        },
      },
      ...msgs,
      ...fallbackCard,
    ])

    if (!isFinalized && t.status === 'PENDING') {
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
      if (res.already_verified && res.ticket) {
        hydrateFromResumedSession(res)
      } else if (res.resumed && res.ticket) {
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
      const now = performance.now()
      const ts = new Date().toLocaleTimeString([], { hour12: false })
      const friendlyMsg =
        TOOL_STATUS_MESSAGES[data.tool] ||
        (data.label ? `${data.label}...` : 'Running verification check...')
      setLiveStatusMsg(friendlyMsg)
      setTracker((prev) => ({
        ...prev,
        [data.tool]: {
          status: 'checking',
          summary: 'Running verification check...',
          round: data.round || 0,
          startedAt: now,
          durationMs: null,
          timestamp: ts,
        },
      }))
      return
    }

    if (eventName === 'tool_result') {
      const now = performance.now()
      const ts = new Date().toLocaleTimeString([], { hour12: false })
      setTracker((prev) => {
        const prevEntry = prev[data.tool]
        const durationMs =
          prevEntry?.startedAt != null ? Math.max(1, now - prevEntry.startedAt) : null
        return {
          ...prev,
          [data.tool]: {
            status: data.status || 'pass',
            summary: data.summary || '',
            round: data.round || 0,
            startedAt: prevEntry?.startedAt || null,
            durationMs,
            timestamp: ts,
            cacheHit: Boolean(data.cache_hit),
            details: data.data || null,
          },
        }
      })
      if (data.tool?.startsWith('parse_') && data.data) {
        const slot = data.tool.replace('parse_', '')
        setExtractedData((prev) => ({ ...prev, [slot]: data.data }))
        setChatHistory((prev) =>
          updateLatestScanCard(prev, (slots) => ({
            ...slots,
            [slot]: {
              ...(slots[slot] || { filename: `${slot}.pdf` }),
              status:
                data.status === 'flag'
                  ? 'flagged'
                  : data.cache_hit
                  ? 'cached'
                  : 'verified',
              note:
                data.status === 'flag'
                  ? 'Mismatch'
                  : data.cache_hit
                  ? 'Cached'
                  : 'Parsed',
            },
          }))
        )
      } else if (data.tool === 'check_document_expiry' && data.status === 'flag') {
        setChatHistory((prev) =>
          updateLatestScanCard(prev, (slots) => ({
            ...slots,
            compliance_doc: {
              ...(slots.compliance_doc || { filename: 'compliance_doc.pdf' }),
              status: 'flagged',
              note: 'Expired',
            },
          }))
        )
      } else if (data.tool === 'verify_stamp_signature' && data.status === 'flag') {
        const issueType = data.data?.issue_type
        const note = issueType === 'STAMP_MISMATCH' ? 'Stamp Mismatch' : 'Unsigned'
        const flaggedSlots = Array.isArray(data.data?.missing_slots) && data.data.missing_slots.length > 0
          ? data.data.missing_slots
          : [
              ...(String(data.summary || '').includes('Bank Proof') ? ['bank_proof'] : []),
              ...(String(data.summary || '').includes('Compliance') ? ['compliance_doc'] : []),
            ]
        if (flaggedSlots.length > 0) {
          setChatHistory((prev) =>
            updateLatestScanCard(prev, (slots) => {
              const next = { ...slots }
              for (const s of flaggedSlots) {
                if (next[s]) {
                  next[s] = { ...next[s], status: 'flagged', note }
                }
              }
              return next
            })
          )
        }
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
        ...finalizeScanCardSlots(prev, 'verified', 'Parsed'),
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
        ...finalizeScanCardSlots(prev, 'verified', 'Parsed'),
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
            agent_reasoning: finalTicket.agent_reasoning || '',
            vendor_email_draft: finalTicket.vendor_email_draft,
            contact_email: finalTicket?.submitted_data?.contact_email || formData.contact_email || '',
            email_dispatch: data.dispatched_email || null,
            failed_checks: data.failed_checks || [],
            info_flags: data.info_flags || [],
          },
        },
      ])
      return
    }

    if (eventName === 'already_verified') {
      setLiveStatusMsg('')
      setIsStreaming(false)
      hydrateFromResumedSession(data)
      return
    }

    if (eventName === 'error') {
      setLiveStatusMsg('')
      setChatHistory((prev) => finalizeScanCardSlots(prev, 'flagged', 'Error'))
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
      {
        id: `scan-${Date.now()}`,
        sender: 'agent',
        message_type: 'scan_card',
        content: {
          slots: {
            tax_cert: {
              filename: files.tax_cert.name,
              status: 'scanning',
              note: 'Extracting fields...',
            },
            bank_proof: {
              filename: files.bank_proof.name,
              status: 'scanning',
              note: 'Extracting fields...',
            },
            compliance_doc: {
              filename: files.compliance_doc.name,
              status: 'scanning',
              note: 'Extracting fields...',
            },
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
    const reuploadSlot =
      !skip && activeFixWidget.widget_type === 'reupload' && fixFile
        ? activeFixWidget.target_slot
        : null
    setChatHistory((prev) => [
      ...prev,
      {
        id: `clarify-msg-${Date.now()}`,
        sender: 'vendor',
        message_type: 'text',
        content: { text: summaryText },
      },
      ...(reuploadSlot
        ? [
            {
              id: `scan-clarify-${Date.now()}`,
              sender: 'agent',
              message_type: 'scan_card',
              content: {
                slots: {
                  tax_cert:
                    reuploadSlot === 'tax_cert'
                      ? { filename: fixFile.name, status: 'scanning', note: 'Extracting fields...' }
                      : { filename: files.tax_cert?.name || 'tax_cert.pdf', status: 'unchanged', note: 'Retained' },
                  bank_proof:
                    reuploadSlot === 'bank_proof'
                      ? { filename: fixFile.name, status: 'scanning', note: 'Extracting fields...' }
                      : { filename: files.bank_proof?.name || 'bank_proof.pdf', status: 'unchanged', note: 'Retained' },
                  compliance_doc:
                    reuploadSlot === 'compliance_doc'
                      ? { filename: fixFile.name, status: 'scanning', note: 'Extracting fields...' }
                      : { filename: files.compliance_doc?.name || 'compliance_doc.pdf', status: 'unchanged', note: 'Retained' },
                },
              },
            },
          ]
        : []),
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

  const handleAskQuestion = async (explicitQuestion = null) => {
    const cleanQ = (typeof explicitQuestion === 'string' ? explicitQuestion : qaInput).trim()
    if (!cleanQ || !ticket?.id || qaBusy) return

    setHasAskedQuestion(true)
    if (typeof explicitQuestion !== 'string') {
      setQaInput('')
    }
    setStreamError('')
    setQaBusy(true)
    setLiveStatusMsg('Checking your ticket details...')

    setChatHistory((prev) => [
      ...prev,
      {
        id: `qa-vendor-${Date.now()}`,
        sender: 'vendor',
        message_type: 'text',
        content: { text: cleanQ },
      },
    ])

    try {
      const res = await askTicketQuestion(ticket.id, cleanQ)
      setChatHistory((prev) => [
        ...prev,
        {
          id: `qa-agent-${Date.now()}`,
          sender: 'agent',
          message_type: 'text',
          content: { text: res.reply || '' },
        },
      ])
    } catch (err) {
      setStreamError(err.message || 'Failed to answer your follow-up question.')
    } finally {
      setQaBusy(false)
      setLiveStatusMsg('')
    }
  }

  // ---------------------------------------------------------------------------
  // Enterprise Full-Page Split Login Screen
  // ---------------------------------------------------------------------------
  if (!activeVendorId) {
    return (
      <div className="h-full w-full p-4 sm:p-5 lg:overflow-hidden">
        <div className="grid h-full w-full grid-cols-1 gap-4 lg:grid-cols-12">
          {/* Left Sign-In Card */}
          <div className="lg:col-span-5 flex h-full flex-col justify-between rounded-lg border border-[#D1D5DB] bg-white p-6 shadow-[0_1px_2px_rgba(17,24,39,0.06)] overflow-y-auto">
            <div className="space-y-5">
              <div className="border-b border-[#E5E7EB] pb-4">
                <p className="text-xs font-semibold uppercase tracking-wider text-[#6B7280]">
                  Vendor Onboarding
                </p>
                <h1 className="mt-1 text-lg font-semibold text-[#111827]">
                  Sign in to Compliance Portal
                </h1>
                <p className="mt-0.5 text-xs text-[#6B7280]">
                  Enter a Vendor ID to initiate onboarding or resume a pending verification ticket.
                </p>
              </div>

              <form onSubmit={handleLogin} className="space-y-4">
                <div>
                  <label className="block text-xs font-medium text-[#111827] mb-1.5">
                    Vendor Identifier
                  </label>
                  <input
                    type="text"
                    value={vendorIdInput}
                    onChange={(e) => setVendorIdInput(e.target.value)}
                    placeholder="VND-ACME-01"
                    className="w-full rounded-md border border-[#E5E7EB] px-3 py-2 font-mono text-sm text-[#111827] focus:border-[#111827] focus:outline-none"
                  />
                </div>

                <div>
                  <p className="text-xs font-medium uppercase tracking-wider text-[#6B7280] mb-2">
                    Sample Vendor IDs
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {['VND-ACME-01', 'VND-NOVAGRID-01', 'VND-VERVE-03', 'VND-CLOUDSPARK-05'].map((id) => (
                      <button
                        key={id}
                        type="button"
                        onClick={() => setVendorIdInput(id)}
                        className={`rounded-md border px-2.5 py-1 font-mono text-xs transition-colors ${
                          vendorIdInput === id
                            ? 'border-[#111827] bg-[#111827] text-white'
                            : 'border-[#E5E7EB] bg-[#F8F9FA] text-[#111827] hover:bg-gray-100'
                        }`}
                      >
                        {id}
                      </button>
                    ))}
                  </div>
                </div>

                {loginError && (
                  <div className="flex items-start gap-2 rounded-md border border-rose-200 bg-rose-50 p-3 text-xs text-rose-700">
                    <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                    <span>{loginError}</span>
                  </div>
                )}

                <button
                  type="submit"
                  disabled={sessionLoading}
                  className="flex w-full items-center justify-center gap-2 rounded-md bg-[#111827] px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-[#1F2937] disabled:opacity-60"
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

              {/* 3-Step Workflow Summary */}
              <div className="rounded-md border border-[#E5E7EB] bg-[#F8F9FA] p-3.5 space-y-2">
                <p className="text-xs font-semibold uppercase tracking-wider text-[#6B7280]">
                  Verification Pipeline
                </p>
                <div className="space-y-1.5 text-xs text-[#111827]">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-xs font-semibold text-[#6B7280]">01</span>
                    <span>Submit entity legal name, tax ID, and payout banking details</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-xs font-semibold text-[#6B7280]">02</span>
                    <span>Upload Tax Certificate, Bank Proof &amp; Compliance Cert</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-xs font-semibold text-[#6B7280]">03</span>
                    <span>Automated format, expiry, watchlist &amp; cross-doc checks</span>
                  </div>
                </div>
              </div>
            </div>

            <div className="mt-4 border-t border-[#E5E7EB] pt-4">
              <div className="grid grid-cols-3 gap-2.5">
                <div className="rounded-md border border-[#E5E7EB] bg-[#F8F9FA] p-2.5">
                  <p className="text-lg font-semibold tabular-nums text-[#111827]">7</p>
                  <p className="text-xs text-[#6B7280]">Pipeline Checks</p>
                </div>
                <div className="rounded-md border border-[#E5E7EB] bg-[#F8F9FA] p-2.5">
                  <p className="text-lg font-semibold tabular-nums text-[#111827]">IN / US</p>
                  <p className="text-xs text-[#6B7280]">Jurisdictions</p>
                </div>
                <div className="rounded-md border border-[#E5E7EB] bg-[#F8F9FA] p-2.5">
                  <p className="text-lg font-semibold tabular-nums text-[#111827]">SSE</p>
                  <p className="text-xs text-[#6B7280]">Live Telemetry</p>
                </div>
              </div>
            </div>
          </div>

          {/* Right Operational Architecture & 1-Click Scenarios */}
          <div className="lg:col-span-7 flex h-full flex-col justify-between rounded-lg border border-[#D1D5DB] bg-white p-6 shadow-[0_1px_2px_rgba(17,24,39,0.06)] overflow-y-auto gap-4">
            <div className="space-y-3">
              <div className="flex items-center justify-between border-b border-[#E5E7EB] pb-3">
                <div className="flex items-center gap-2">
                  <Layers className="h-4 w-4 text-[#111827]" />
                  <h2 className="text-sm font-semibold text-[#111827]">
                    Compliance Verification Architecture
                  </h2>
                </div>
                <span className="rounded-md border border-[#E5E7EB] bg-[#F8F9FA] px-2 py-0.5 font-mono text-xs text-[#6B7280]">
                  Deterministic + LangGraph
                </span>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="rounded-md border border-[#E5E7EB] bg-[#F8F9FA] p-3">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-[#111827]">
                    <ShieldCheck className="h-3.5 w-3.5 text-emerald-700" />
                    Deterministic Rules
                  </div>
                  <p className="mt-1 text-xs text-[#6B7280] leading-relaxed">
                    India GSTIN/IFSC &amp; US EIN/ABA regex, expiry validation, and sanctions screening.
                  </p>
                </div>
                <div className="rounded-md border border-[#E5E7EB] bg-[#F8F9FA] p-3">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-[#111827]">
                    <FileText className="h-3.5 w-3.5 text-[#111827]" />
                    Document Extraction
                  </div>
                  <p className="mt-1 text-xs text-[#6B7280] leading-relaxed">
                    Batch multimodal PDF/image parsing and cross-document conflict classification.
                  </p>
                </div>
                <div className="rounded-md border border-[#E5E7EB] bg-[#F8F9FA] p-3">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-[#111827]">
                    <Terminal className="h-3.5 w-3.5 text-amber-700" />
                    Clarification Loop
                  </div>
                  <p className="mt-1 text-xs text-[#6B7280] leading-relaxed">
                    Auto-clears valid entities, blocks hard fraud, and routes fixable gaps inline.
                  </p>
                </div>
              </div>
            </div>

            <div className="flex flex-1 flex-col justify-between space-y-2.5">
              <div className="flex items-center justify-between">
                <p className="text-xs font-semibold uppercase tracking-wider text-[#6B7280]">
                  1-Click Test Scenarios
                </p>
                <span className="font-mono text-xs text-[#6B7280]">/mock_docs/</span>
              </div>
              <div className="flex flex-1 flex-col divide-y divide-[#E5E7EB] rounded-md border border-[#E5E7EB] overflow-hidden">
                {DEMO_SCENARIOS.map((sc) => {
                  const toneMap = {
                    emerald: 'bg-emerald-50 text-emerald-700 border-emerald-200',
                    rose: 'bg-rose-50 text-rose-700 border-rose-200',
                    amber: 'bg-amber-50 text-amber-700 border-amber-200',
                    indigo: 'bg-gray-100 text-gray-700 border-gray-300',
                  }
                  return (
                    <button
                      key={sc.id}
                      type="button"
                      disabled={sessionLoading}
                      onClick={() => loginWithVendorId(sc.vendorId, sc)}
                      className="flex flex-1 w-full items-center justify-between gap-3 bg-white px-4 py-2.5 text-left transition-colors hover:bg-gray-50 disabled:opacity-60"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-xs text-[#6B7280]">{sc.vendorId}</span>
                          <p className="text-xs font-semibold text-[#111827] truncate">{sc.label}</p>
                        </div>
                        <p className="text-xs text-[#6B7280] truncate mt-0.5">{sc.expectedOutcome}</p>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <span
                          className={`rounded-md border px-2 py-0.5 text-xs font-medium ${
                            toneMap[sc.badgeTone] || toneMap.indigo
                          }`}
                        >
                          {sc.badge}
                        </span>
                        <ChevronRight className="h-3.5 w-3.5 text-[#6B7280]" />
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
  // Logged-In Split-Screen Operational Workspace
  // ---------------------------------------------------------------------------
  return (
    <div className="flex h-full w-full flex-col gap-3 px-4 py-3 sm:px-6 lg:overflow-hidden">
      {/* Compact Session & Demo Toolbar */}
      <div className="shrink-0 rounded-lg border border-[#D1D5DB] bg-white px-4 py-2 shadow-[0_1px_2px_rgba(17,24,39,0.06)]">
        <div className="flex flex-col gap-2 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-md border border-[#E5E7EB] bg-[#F8F9FA] px-2.5 py-1 font-mono text-xs font-medium text-[#111827]">
              <User className="h-3.5 w-3.5 text-[#6B7280]" />
              {activeVendorId}
            </span>
            {ticket?.ticket_code && (
              <span className="inline-flex items-center rounded-md border border-[#E5E7EB] bg-white px-2.5 py-1 font-mono text-xs font-semibold text-[#111827]">
                {ticket.ticket_code}
              </span>
            )}
            {ticket?.status && <StatusBadge status={ticket.status} />}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {!isSubmitted && !alreadyVerified && !ticket?.status && (
              <>
                <label className="text-xs font-medium text-[#6B7280]">Load Demo Scenario:</label>
                <select
                  value={selectedScenarioId}
                  onChange={(e) => handleScenarioChange(e.target.value)}
                  disabled={isStreaming}
                  className="rounded-md border border-[#D1D5DB] bg-white px-2.5 py-1 text-xs font-medium text-[#111827] focus:border-[#111827] focus:outline-none disabled:opacity-60"
                >
                  <option value="">-- Select a test scenario --</option>
                  {DEMO_SCENARIOS.map((sc) => (
                    <option key={sc.id} value={sc.id}>
                      {sc.label}
                    </option>
                  ))}
                </select>
              </>
            )}

            <button
              type="button"
              disabled={isStreaming}
              onClick={() => resetForNewApplication(false)}
              className="inline-flex items-center gap-1 rounded-md border border-[#D1D5DB] bg-white px-2.5 py-1 text-xs font-medium text-[#6B7280] hover:bg-gray-50 hover:text-rose-700 disabled:opacity-50"
            >
              <LogOut className="h-3 w-3" />
              Switch Vendor
            </button>
          </div>
        </div>

        {selectedScenario && (
          <div className="mt-2 flex items-center gap-2 rounded-md border border-[#E5E7EB] bg-[#F8F9FA] px-3 py-1.5 text-xs text-[#111827]">
            <Info className="h-3.5 w-3.5 shrink-0 text-[#6B7280]" />
            <span className="font-medium truncate">{selectedScenario.expectedOutcome}</span>
            <span className="hidden xl:inline font-mono text-xs text-[#6B7280] truncate">
              — {selectedScenario.mockFilesHint}
            </span>
          </div>
        )}
      </div>

      {/* Split-Screen Grid */}
      <div className="flex-1 min-h-0 grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* LEFT PANEL: Operational Intake Thread */}
        <section className="lg:col-span-7 flex h-full min-h-0 flex-col rounded-lg border border-[#CBD5E1] bg-white shadow-[0_2px_6px_rgba(15,23,42,0.06)] overflow-hidden">
          <div className="shrink-0 flex items-center justify-between border-b border-[#E2E8F0] bg-[#F8FAFC] px-4 py-2.5">
            <div className="flex items-center gap-2.5">
              <div className="flex h-7 w-7 items-center justify-center rounded-md border border-[#CBD5E1] bg-white text-[#111827]">
                <MessageSquare className="h-3.5 w-3.5" />
              </div>
              <div>
                <h2 className="text-sm font-semibold text-[#111827]">Onboarding Verification Thread</h2>
                <p className="text-xs text-[#6B7280]">
                  {isStreaming
                    ? liveStatusMsg || 'Executing verification pipeline...'
                    : 'Entity intake, document submission, and follow-up Q&A'}
                </p>
              </div>
            </div>
            {isStreaming && (
              <span className="inline-flex items-center gap-1.5 rounded-md border border-[#E5E7EB] bg-white px-2 py-0.5 font-mono text-xs font-medium text-[#111827]">
                <Loader2 className="h-3 w-3 animate-spin" />
                STREAMING
              </span>
            )}
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-3 bg-[#F1F5F9]/60">
            {alreadyVerified && (
              <div className="flex items-center justify-between gap-2 rounded-md border border-[#E5E7EB] bg-white px-3.5 py-2.5 text-xs text-[#111827] shadow-xs">
                <div className="flex items-center gap-2">
                  <ShieldCheck className="h-4 w-4 text-emerald-700 shrink-0" />
                  <span className="font-medium">
                    Verification already completed for this Vendor ID.
                  </span>
                </div>
                <span className="font-mono text-xs uppercase tracking-wider text-[#6B7280]">
                  READ-ONLY
                </span>
              </div>
            )}
            {chatHistory.map((msg) => {
              const isVendor = msg.sender === 'vendor'

              if (msg.message_type === 'text') {
                return (
                  <div
                    key={msg.id}
                    className={`rounded-lg px-3.5 py-2.5 text-xs leading-relaxed whitespace-pre-line ${
                      isVendor
                        ? 'ml-auto max-w-[85%] border border-[#111827] bg-[#111827] text-white shadow-xs'
                        : 'mr-auto max-w-[95%] border border-[#E2E8F0] border-l-[3px] border-l-[#111827] bg-white text-[#111827] shadow-xs'
                    }`}
                  >
                    <div className="mb-1 flex items-center justify-between">
                      <span
                        className={`font-mono text-[11px] font-semibold uppercase tracking-wider ${
                          isVendor ? 'text-gray-300' : 'text-[#6B7280]'
                        }`}
                      >
                        {isVendor ? activeVendorId : 'SYSTEM / COMPLIANCE'}
                      </span>
                    </div>
                    {msg.content?.text}
                  </div>
                )
              }

              if (msg.message_type === 'scan_card') {
                return <DocumentScanCard key={msg.id} slots={msg.content?.slots} />
              }

              if (msg.message_type === 'form_card') {
                const sub = msg.content?.submitted_data || {}
                const fileNames = msg.content?.files || {}
                return (
                  <div
                    key={msg.id}
                    className="rounded-lg border border-[#E5E7EB] bg-white p-3.5 shadow-xs"
                  >
                    <div className="flex items-center justify-between border-b border-[#E5E7EB] pb-2 mb-2.5">
                      <span className="text-xs font-semibold uppercase tracking-wider text-[#6B7280]">
                        Submitted Payload
                      </span>
                      <span className="rounded-md border border-emerald-200 bg-emerald-50 px-2 py-0.5 font-mono text-xs font-medium text-emerald-700">
                        RECEIVED
                      </span>
                    </div>
                    <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs">
                      <div>
                        <span className="text-[#6B7280]">Legal Name:</span>{' '}
                        <span className="font-medium text-[#111827]">{sub.legal_name}</span>
                      </div>
                      <div>
                        <span className="text-[#6B7280]">Country:</span>{' '}
                        <span className="font-medium text-[#111827]">{sub.country}</span>
                      </div>
                      <div>
                        <span className="text-[#6B7280]">Tax ID:</span>{' '}
                        <span className="font-mono text-[#111827]">{sub.tax_id}</span>
                      </div>
                      <div>
                        <span className="text-[#6B7280]">Bank Code:</span>{' '}
                        <span className="font-mono text-[#111827]">{sub.bank_code}</span>
                      </div>
                      <div className="col-span-2">
                        <span className="text-[#6B7280]">Account #:</span>{' '}
                        <span className="font-mono text-[#111827]">{sub.bank_account}</span>
                      </div>
                    </div>
                    <div className="mt-2.5 flex flex-wrap gap-1.5 border-t border-[#E5E7EB] pt-2">
                      {Object.entries(fileNames).map(([slot, fname]) => (
                        <button
                          key={slot}
                          type="button"
                          onClick={() => openDocumentPreview(slot, null, fname)}
                          className="inline-flex items-center gap-1.5 rounded-md border border-[#D1D5DB] bg-[#F8FAFC] px-2 py-0.5 font-mono text-xs text-[#111827] hover:border-[#111827] hover:bg-gray-100"
                          title={`Review ${fname}`}
                        >
                          <FileText className="h-3 w-3 text-[#6B7280]" />
                          <span>{fname}</span>
                          <Eye className="h-3 w-3 text-[#6B7280]" />
                        </button>
                      ))}
                    </div>
                  </div>
                )
              }

              if (msg.message_type === 'fix_widget') {
                return (
                  <div
                    key={msg.id}
                    className="rounded-md border border-amber-200 border-l-2 border-l-amber-600 bg-amber-50/40 p-3 text-xs text-[#111827]"
                  >
                    <p className="font-semibold">{msg.content?.message}</p>
                    <p className="mt-1 text-[#6B7280]">{msg.content?.fix_widget?.description}</p>
                  </div>
                )
              }

              if (msg.message_type === 'ticket_card') {
                const tc = msg.content || {}
                const headerTint =
                  tc.status === 'APPROVED'
                    ? 'bg-emerald-50/50'
                    : tc.status === 'REJECTED'
                    ? 'bg-rose-50/50'
                    : 'bg-amber-50/50'
                const reasoningLines = parseReasoningLines(
                  tc.agent_reasoning || ticket?.agent_reasoning || tc.summary
                )
                const passedSteps = INITIAL_STEPS.filter(
                  (s) => tracker[s.id]?.status === 'pass'
                ).map((s) => s.id.replace(/_/g, ' '))
                const failedChecks = Array.isArray(tc.failed_checks) ? tc.failed_checks : []
                const infoFlags =
                  Array.isArray(tc.info_flags) && tc.info_flags.length > 0
                    ? tc.info_flags
                    : Array.isArray(ticket?.extracted_data?._info_flags)
                    ? ticket.extracted_data._info_flags
                    : []
                const recipientEmail =
                  tc.contact_email ||
                  tc.email_dispatch?.recipient_email ||
                  formData.contact_email ||
                  'vendor-noreply@example.com'
                const emailExpanded = Boolean(expandedEmailIds[msg.id])

                const sub = ticket?.submitted_data || formData
                const quickVerdict = reasoningLines[0] || tc.summary

                return (
                  <div
                    key={msg.id}
                    className="bg-white border border-gray-200 rounded-lg overflow-hidden shadow-xs"
                  >
                    {/* 1. Compact Ticket Stub Header */}
                    <div
                      className={`px-4 py-2.5 border-b border-dashed border-gray-300 flex flex-wrap items-center justify-between gap-2 ${headerTint}`}
                    >
                      <div className="flex items-center gap-2">
                        <StatusBadge status={tc.status} />
                        <RiskBadge riskLevel={tc.risk_level} />
                      </div>
                      <div className="flex items-center gap-1.5">
                        <span className="font-mono text-sm font-bold text-gray-900">
                          {tc.ticket_code}
                        </span>
                        {tc.ticket_code && (
                          <button
                            type="button"
                            onClick={() => {
                              navigator.clipboard?.writeText(tc.ticket_code)
                              setCopiedTicketCode(tc.ticket_code)
                              setTimeout(() => setCopiedTicketCode(false), 1800)
                            }}
                            className="inline-flex items-center justify-center rounded border border-gray-200 bg-white p-1 text-gray-500 hover:text-gray-900 hover:bg-gray-50"
                            title="Copy Ticket Code"
                          >
                            {copiedTicketCode === tc.ticket_code ? (
                              <Check className="h-3 w-3 text-emerald-600" />
                            ) : (
                              <Copy className="h-3 w-3" />
                            )}
                          </button>
                        )}
                      </div>
                    </div>

                    {/* 2. Compact Entity Strip + Quick Verdict */}
                    <div className="px-4 py-3 space-y-2.5">
                      <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 sm:grid-cols-4 border-b border-gray-100 pb-2.5 text-xs">
                        <div>
                          <span className="block text-[10px] font-semibold uppercase tracking-wider text-gray-400">
                            Vendor ID
                          </span>
                          <span className="font-mono font-medium text-gray-900 truncate block">
                            {activeVendorId}
                          </span>
                        </div>
                        <div>
                          <span className="block text-[10px] font-semibold uppercase tracking-wider text-gray-400">
                            Entity
                          </span>
                          <span className="font-medium text-gray-900 truncate block">
                            {sub.legal_name || '—'}
                          </span>
                        </div>
                        <div>
                          <span className="block text-[10px] font-semibold uppercase tracking-wider text-gray-400">
                            Tax ID
                          </span>
                          <span className="font-mono text-gray-800 truncate block">
                            {sub.tax_id || '—'}
                          </span>
                        </div>
                        <div>
                          <span className="block text-[10px] font-semibold uppercase tracking-wider text-gray-400">
                            Bank Code
                          </span>
                          <span className="font-mono text-gray-800 truncate block">
                            {sub.bank_code || '—'}
                          </span>
                        </div>
                      </div>

                      <p className="text-xs text-gray-800 leading-relaxed">{quickVerdict}</p>

                      {/* Compact Outcome Pills */}
                      <div className="flex flex-wrap items-center gap-1.5">
                        {passedSteps.length > 0 && (
                          <span className="inline-flex items-center gap-1 rounded border border-emerald-200 bg-emerald-50 px-2 py-0.5 font-mono text-[11px] font-medium text-emerald-700">
                            <CheckCircle2 className="h-3 w-3" />
                            {passedSteps.length} Passed
                          </span>
                        )}
                        {failedChecks.map((fc, idx) => (
                          <span
                            key={`fc-${idx}`}
                            title={fc.detail}
                            className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] font-medium ${
                              tc.status === 'REJECTED'
                                ? 'border-rose-200 bg-rose-50 text-rose-700'
                                : 'border-amber-200 bg-amber-50 text-amber-700'
                            }`}
                          >
                            {tc.status === 'REJECTED' ? (
                              <XCircle className="h-3 w-3 shrink-0" />
                            ) : (
                              <AlertTriangle className="h-3 w-3 shrink-0" />
                            )}
                            {fc.title}
                          </span>
                        ))}
                        {infoFlags.map((inf, idx) => (
                          <span
                            key={`inf-${idx}`}
                            title={inf.message}
                            className="inline-flex items-center gap-1 rounded border border-slate-200 bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600"
                          >
                            <Info className="h-3 w-3 shrink-0" />
                            {inf.title} · Info
                          </span>
                        ))}
                      </div>
                    </div>

                    {/* 3. Slim Footer */}
                    <div className="px-4 py-2 border-t border-gray-100 bg-gray-50/70 flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 text-xs text-gray-500 min-w-0">
                        <Mail className="h-3.5 w-3.5 text-gray-400 shrink-0" />
                        <span className="truncate">
                          Sent to <span className="font-mono text-gray-700">{recipientEmail}</span>
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            const { dataUrl, filename } = generateTicketImageDataUrl({
                              ticketCode: tc.ticket_code,
                              status: tc.status,
                              riskLevel: tc.risk_level,
                              vendorId: activeVendorId,
                              submittedData: sub,
                              reasoningLines,
                              passedCount: passedSteps.length,
                              failedChecks,
                              infoFlags,
                              recipientEmail,
                            })
                            setTicketDownloaded(false)
                            setTicketModal({
                              ticketCode: tc.ticket_code,
                              status: tc.status,
                              imageUrl: dataUrl,
                              filename,
                            })
                          }}
                          className="inline-flex items-center gap-1 rounded-md border border-gray-200 bg-white px-2 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50 hover:text-gray-900"
                        >
                          <Download className="h-3 w-3 text-gray-500" />
                          Download
                        </button>
                        {tc.vendor_email_draft && (
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedEmailIds((prev) => ({
                                ...prev,
                                [msg.id]: !prev[msg.id],
                              }))
                            }
                            className="inline-flex items-center gap-1 rounded-md border border-gray-200 bg-white px-2 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50 hover:text-gray-900"
                          >
                            {emailExpanded ? 'Hide Email' : 'Email'}
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={certBusyId === (tc.ticket_id || ticket?.id)}
                          onClick={async () => {
                            const tid = tc.ticket_id || ticket?.id
                            if (!tid) return
                            setCertBusyId(tid)
                            try {
                              await downloadAuditCertificatePdf(tid, tc.ticket_code)
                            } catch (err) {
                              setStreamError(err.message || 'Failed to download Audit Certificate PDF.')
                            } finally {
                              setCertBusyId(null)
                            }
                          }}
                          className="inline-flex items-center gap-1 rounded-md border border-[#E5E7EB] bg-white px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-60"
                        >
                          {certBusyId === (tc.ticket_id || ticket?.id) ? (
                            <>
                              <Loader2 className="h-3 w-3 animate-spin text-gray-500" />
                              Generating...
                            </>
                          ) : (
                            <>
                              <FileCheck className="h-3 w-3 text-gray-500" />
                              Download Audit Certificate (PDF)
                            </>
                          )}
                        </button>
                      </div>
                    </div>

                    {/* Inline Email Preview Drawer (toggled by Email button) */}
                    {tc.vendor_email_draft && emailExpanded && (
                      <div className="border-t border-gray-200 bg-white px-5 py-3.5 space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-medium uppercase tracking-wider text-gray-500">
                            Dispatched Vendor Notice
                          </span>
                          <button
                            type="button"
                            onClick={() => copyEmailNotice(tc.vendor_email_draft)}
                            className="inline-flex items-center gap-1 rounded-md border border-gray-200 bg-white px-2 py-0.5 text-xs font-medium text-gray-700 hover:bg-gray-50"
                          >
                            {copiedTicketId ? (
                              <>
                                <Check className="h-3 w-3 text-emerald-700" />
                                Copied
                              </>
                            ) : (
                              <>
                                <Copy className="h-3 w-3 text-gray-500" />
                                Copy
                              </>
                            )}
                          </button>
                        </div>
                        <pre className="whitespace-pre-wrap rounded-md border border-gray-200 bg-[#F8F9FA] p-3 font-sans text-xs text-gray-800 leading-relaxed">
                          {tc.vendor_email_draft}
                        </pre>
                      </div>
                    )}
                  </div>
                )
              }

              return null
            })}

            {/* Interactive Initial Form + Upload Cards */}
            {!isSubmitted && (
              <form onSubmit={handleSubmitOnboarding} className="space-y-3">
                <div className="rounded-lg border border-[#E5E7EB] bg-white p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between border-b border-[#E5E7EB] pb-2">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-[#111827]">
                      1. Entity, Tax &amp; Banking Details
                    </h3>
                    <span className="font-mono text-xs text-[#6B7280]">form_card</span>
                  </div>

                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    <div>
                      <label className="block text-xs font-medium text-[#111827] mb-1">
                        Legal Business Name *
                      </label>
                      <input
                        type="text"
                        required
                        value={formData.legal_name}
                        onChange={(e) => setFormData({ ...formData, legal_name: e.target.value })}
                        placeholder="NovaGrid Systems Pvt Ltd"
                        className="w-full rounded-md border border-[#E5E7EB] bg-white px-3 py-1.5 text-xs text-[#111827] focus:border-[#111827] focus:outline-none"
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-[#111827] mb-1">
                        Country / Jurisdiction *
                      </label>
                      <select
                        value={formData.country}
                        onChange={(e) => setFormData({ ...formData, country: e.target.value })}
                        className="w-full rounded-md border border-[#E5E7EB] bg-white px-3 py-1.5 text-xs text-[#111827] focus:border-[#111827] focus:outline-none"
                      >
                        <option value="India">India (GSTIN + IFSC)</option>
                        <option value="US">United States (EIN + Routing #)</option>
                      </select>
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-[#111827] mb-1">
                        {formData.country === 'India' ? 'GSTIN (15 chars) *' : 'US EIN (XX-XXXXXXX) *'}
                      </label>
                      <input
                        type="text"
                        required
                        value={formData.tax_id}
                        onChange={(e) => setFormData({ ...formData, tax_id: e.target.value })}
                        placeholder={formData.country === 'India' ? '29AABCN4821K1Z9' : '12-3456789'}
                        className="w-full rounded-md border border-[#E5E7EB] bg-white px-3 py-1.5 font-mono text-xs text-[#111827] focus:border-[#111827] focus:outline-none"
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-[#111827] mb-1">
                        Bank Account Number *
                      </label>
                      <input
                        type="text"
                        required
                        value={formData.bank_account}
                        onChange={(e) => setFormData({ ...formData, bank_account: e.target.value })}
                        placeholder="50200048192034"
                        className="w-full rounded-md border border-[#E5E7EB] bg-white px-3 py-1.5 font-mono text-xs text-[#111827] focus:border-[#111827] focus:outline-none"
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-[#111827] mb-1">
                        {formData.country === 'India' ? 'IFSC Code (11 chars) *' : 'ABA Routing # (9 digits) *'}
                      </label>
                      <input
                        type="text"
                        required
                        value={formData.bank_code}
                        onChange={(e) => setFormData({ ...formData, bank_code: e.target.value })}
                        placeholder={formData.country === 'India' ? 'HDFC0001234' : '021000021'}
                        className="w-full rounded-md border border-[#E5E7EB] bg-white px-3 py-1.5 font-mono text-xs text-[#111827] focus:border-[#111827] focus:outline-none"
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-[#111827] mb-1">
                        Finance Contact Email
                      </label>
                      <input
                        type="email"
                        value={formData.contact_email}
                        onChange={(e) => setFormData({ ...formData, contact_email: e.target.value })}
                        placeholder="accounts@company.com"
                        className="w-full rounded-md border border-[#E5E7EB] bg-white px-3 py-1.5 text-xs text-[#111827] focus:border-[#111827] focus:outline-none"
                      />
                    </div>
                  </div>
                </div>

                <div className="rounded-lg border border-[#E5E7EB] bg-white p-3.5 space-y-2">
                  <div className="flex items-center justify-between border-b border-[#E5E7EB] pb-2">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-[#111827]">
                      2. Supporting Documents (PDF / Image)
                    </h3>
                    <span className="font-mono text-xs text-[#6B7280]">upload_card</span>
                  </div>

                  <FileDropSlot
                    slotKey="tax_cert"
                    title="Tax Registration Certificate *"
                    subtitle="GST Certificate or IRS EIN / W-9 (PDF, PNG, JPG)"
                    file={files.tax_cert}
                    disabled={isStreaming}
                    onFileSelect={(k, f) => setFiles((prev) => ({ ...prev, [k]: f }))}
                    onClear={(k) => setFiles((prev) => ({ ...prev, [k]: null }))}
                    onPreview={(k, f) => openDocumentPreview(k, f)}
                  />
                  <FileDropSlot
                    slotKey="bank_proof"
                    title="Bank Proof / Cancelled Cheque *"
                    subtitle="Cancelled Cheque or Bank Verification Letter"
                    file={files.bank_proof}
                    disabled={isStreaming}
                    onFileSelect={(k, f) => setFiles((prev) => ({ ...prev, [k]: f }))}
                    onClear={(k) => setFiles((prev) => ({ ...prev, [k]: null }))}
                    onPreview={(k, f) => openDocumentPreview(k, f)}
                  />
                  <FileDropSlot
                    slotKey="compliance_doc"
                    title="Security / Compliance Certificate *"
                    subtitle="Unexpired ISO 27001, SOC 2, or Business License"
                    file={files.compliance_doc}
                    disabled={isStreaming}
                    onFileSelect={(k, f) => setFiles((prev) => ({ ...prev, [k]: f }))}
                    onClear={(k) => setFiles((prev) => ({ ...prev, [k]: null }))}
                    onPreview={(k, f) => openDocumentPreview(k, f)}
                  />
                </div>

                <button
                  type="submit"
                  disabled={isStreaming}
                  className="flex w-full items-center justify-center gap-2 rounded-md bg-[#111827] px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-[#1F2937] disabled:opacity-60"
                >
                  <Send className="h-3.5 w-3.5" />
                  Submit &amp; Run Verification Pipeline
                </button>
              </form>
            )}

            {/* Active Clarification fix_widget */}
            {activeFixWidget && !isStreaming && (
              <div className="rounded-lg border border-amber-300 bg-white p-3.5 shadow-xs space-y-2.5">
                <div className="flex items-center justify-between border-b border-[#E5E7EB] pb-2">
                  <div className="flex items-center gap-2">
                    <AlertTriangle className="h-4 w-4 text-amber-600" />
                    <h4 className="text-xs font-semibold text-[#111827]">{activeFixWidget.title}</h4>
                  </div>
                  <span className="rounded-md border border-amber-200 bg-amber-50 px-2 py-0.5 font-mono text-xs font-medium text-amber-700">
                    ROUND {activeFixWidget.round}/2
                  </span>
                </div>

                <p className="text-xs text-[#6B7280]">{activeFixWidget.description}</p>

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
                        <label className="block text-xs font-medium text-[#111827] mb-1">
                          {field.label}
                        </label>
                        <input
                          type="text"
                          value={fixFields[field.name] ?? ''}
                          onChange={(e) =>
                            setFixFields((prev) => ({ ...prev, [field.name]: e.target.value }))
                          }
                          placeholder={field.placeholder}
                          className="w-full rounded-md border border-[#E5E7EB] px-3 py-1.5 font-mono text-xs text-[#111827] focus:border-[#111827] focus:outline-none"
                        />
                      </div>
                    ))}
                  </div>
                )}

                {activeFixWidget.widget_type === 'explain_dba' && (
                  <div>
                    <label className="block text-xs font-medium text-[#111827] mb-1">
                      Trade Name / DBA Explanation
                    </label>
                    <textarea
                      rows={2}
                      value={fixExplanation}
                      onChange={(e) => setFixExplanation(e.target.value)}
                      placeholder={activeFixWidget.placeholder}
                      className="w-full rounded-md border border-[#E5E7EB] px-3 py-1.5 text-xs text-[#111827] focus:border-[#111827] focus:outline-none"
                    />
                  </div>
                )}

                <div className="flex flex-col gap-2 sm:flex-row sm:items-center pt-1">
                  <button
                    type="button"
                    onClick={() => handleSubmitClarification({ skip: false })}
                    className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-md bg-[#111827] px-3 py-2 text-xs font-medium text-white hover:bg-[#1F2937]"
                  >
                    <FileUp className="h-3.5 w-3.5" />
                    Submit Fix &amp; Re-verify
                  </button>
                  <button
                    type="button"
                    onClick={() => handleSubmitClarification({ skip: true })}
                    className="inline-flex items-center justify-center rounded-md border border-[#E5E7EB] bg-white px-3 py-2 text-xs font-medium text-[#111827] hover:bg-gray-50"
                  >
                    I don&apos;t have this right now
                  </button>
                </div>
              </div>
            )}

            {/* Error Banner */}
            {streamError && (
              <div className="flex items-start justify-between gap-3 rounded-md border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800">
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
                    className="shrink-0 rounded-md border border-rose-300 bg-white px-2.5 py-1 font-medium text-rose-700 hover:bg-rose-100"
                  >
                    Edit &amp; Retry
                  </button>
                )}
              </div>
            )}

            {/* Live Typing / Loading Indicator */}
            {(isStreaming || sessionLoading || qaBusy) && !activeFixWidget && !streamError && (
              <div className="flex items-center gap-2.5 rounded-md border border-[#E5E7EB] bg-[#F8F9FA] px-3.5 py-2.5">
                <span className="flex items-center gap-1" aria-hidden="true">
                  <span className="h-1.5 w-1.5 rounded-full bg-gray-400 animate-pulse" />
                  <span className="h-1.5 w-1.5 rounded-full bg-gray-400 animate-pulse [animation-delay:150ms]" />
                  <span className="h-1.5 w-1.5 rounded-full bg-gray-400 animate-pulse [animation-delay:300ms]" />
                </span>
                <span className="text-sm text-gray-500">
                  {liveStatusMsg ||
                    (qaBusy
                      ? 'Checking your ticket details...'
                      : sessionLoading
                      ? 'Loading vendor session...'
                      : 'Processing verification pipeline...')}
                </span>
              </div>
            )}
            <div ref={chatBottomRef} />
          </div>

          {/* Anchored Post-Verification Q&A Chat Bar */}
          {!activeFixWidget &&
            !isStreaming &&
            ticket?.id &&
            ['APPROVED', 'PENDING', 'REJECTED'].includes(ticket?.status) &&
            (alreadyVerified || chatHistory.some((m) => m.message_type === 'ticket_card')) && (
              <div className="shrink-0 border-t-2 border-[#E2E8F0] bg-[#F8FAFC] px-4 py-3 space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#111827]">
                    <MessageSquare className="h-3.5 w-3.5 text-[#111827]" />
                    Follow-up Q&amp;A
                  </span>
                  <span className="font-mono text-[11px] text-[#6B7280]">
                    Ask about your ticket {ticket.ticket_code}
                  </span>
                </div>

                {!hasAskedQuestion && !qaBusy && (
                  <div className="flex flex-wrap gap-1.5">
                    {(ticket.status === 'APPROVED'
                      ? ['What happens next?', 'Summarize what was verified.']
                      : [
                          'Why did I get this status?',
                          'What exact fix is needed?',
                          'How do I get a human review?',
                        ]
                    ).map((chip) => (
                      <button
                        key={chip}
                        type="button"
                        onClick={() => handleAskQuestion(chip)}
                        className="rounded-md border border-[#CBD5E1] bg-white px-2.5 py-1.5 text-xs font-medium text-[#111827] hover:border-[#111827] hover:bg-gray-50 transition-colors"
                      >
                        {chip}
                      </button>
                    ))}
                  </div>
                )}

                <form
                  onSubmit={(e) => {
                    e.preventDefault()
                    handleAskQuestion()
                  }}
                  className="flex items-center gap-2 rounded-lg border border-[#CBD5E1] bg-white p-1.5 shadow-xs focus-within:border-[#111827] focus-within:ring-1 focus-within:ring-[#111827]/15"
                >
                  <input
                    type="text"
                    value={qaInput}
                    disabled={qaBusy}
                    onChange={(e) => setQaInput(e.target.value)}
                    placeholder="Ask a question about your verification result..."
                    className="flex-1 bg-transparent px-2.5 py-1.5 text-xs text-[#111827] placeholder:text-gray-400 focus:outline-none disabled:opacity-60"
                  />
                  <button
                    type="submit"
                    disabled={qaBusy || !qaInput.trim()}
                    className="inline-flex items-center gap-1.5 rounded-md bg-[#111827] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[#1F2937] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {qaBusy ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Send className="h-3.5 w-3.5" />
                    )}
                    Send
                  </button>
                </form>
              </div>
            )}
        </section>

        {/* RIGHT PANEL: CI/CD Execution Log + Extracted Document Fields */}
        <aside className="lg:col-span-5 flex h-full min-h-0 flex-col gap-3 overflow-hidden">
          {/* Execution Timeline */}
          <div className="flex-1 min-h-0 flex flex-col rounded-lg border border-[#D1D5DB] bg-white shadow-[0_1px_2px_rgba(17,24,39,0.06)] overflow-hidden">
            <div className="shrink-0 flex items-center justify-between border-b border-[#E5E7EB] px-4 py-3">
              <div>
                <h2 className="text-sm font-semibold text-[#111827]">Verification Execution Log</h2>
                <p className="font-mono text-xs text-[#6B7280] tabular-nums">
                  {completedStepsCount}/{INITIAL_STEPS.length} checks completed
                </p>
              </div>
              <div className="flex items-center gap-1.5">
                {ticket?.clarification_round > 0 && (
                  <span className="rounded-md border border-[#E5E7EB] bg-[#F8F9FA] px-2 py-0.5 font-mono text-xs text-[#111827]">
                    ROUND {ticket.clarification_round}
                  </span>
                )}
                <span className="rounded-md border border-[#E5E7EB] bg-[#F8F9FA] px-2 py-0.5 font-mono text-xs font-medium tabular-nums text-[#111827]">
                  {Math.round((completedStepsCount / INITIAL_STEPS.length) * 100)}%
                </span>
              </div>
            </div>

            {/* Scrollable Vertical CI/CD Timeline */}
            <div className="flex-1 min-h-0 overflow-y-auto px-4 py-3">
              <div className="relative pl-4">
              <div className="absolute left-[7px] top-2 bottom-2 w-px bg-[#E5E7EB]" />
              <div className="space-y-2.5">
                {INITIAL_STEPS.map((step, stepIdx) => {
                  const state = tracker[step.id] || { status: 'pending', summary: 'Queued' }
                  const st = state.status
                  const durationStr = formatDuration(state.durationMs)
                  const isHovered = hoveredStepId === step.id
                  const detailPairs = getStepDetailPairs(step.id, state)

                  let nodeDot = (
                    <span className="flex h-3.5 w-3.5 items-center justify-center rounded-full border border-gray-300 bg-white">
                      <span className="h-1.5 w-1.5 rounded-full bg-gray-300" />
                    </span>
                  )
                  let statusBadge = (
                    <span className="font-mono text-xs text-[#6B7280]">PENDING</span>
                  )

                  if (st === 'checking') {
                    nodeDot = (
                      <span className="flex h-3.5 w-3.5 items-center justify-center rounded-full border border-[#111827] bg-white">
                        <Loader2 className="h-2.5 w-2.5 animate-spin text-[#111827]" />
                      </span>
                    )
                    statusBadge = (
                      <span className="rounded-md border border-[#E5E7EB] bg-[#F8F9FA] px-1.5 py-0.5 font-mono text-xs font-medium text-[#111827]">
                        RUNNING
                      </span>
                    )
                  } else if (st === 'pass') {
                    nodeDot = (
                      <span className="flex h-3.5 w-3.5 items-center justify-center rounded-full bg-emerald-600 text-white">
                        <Check className="h-2.5 w-2.5" />
                      </span>
                    )
                    statusBadge = (
                      <span className="rounded-md border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 font-mono text-xs font-medium text-emerald-700">
                        PASS
                      </span>
                    )
                  } else if (st === 'warn') {
                    nodeDot = (
                      <span className="flex h-3.5 w-3.5 items-center justify-center rounded-full bg-amber-500 text-white">
                        <AlertTriangle className="h-2.5 w-2.5" />
                      </span>
                    )
                    statusBadge = (
                      <span className="rounded-md border border-amber-200 bg-amber-50 px-1.5 py-0.5 font-mono text-xs font-medium text-amber-700">
                        SOFT FLAG
                      </span>
                    )
                  } else if (st === 'skipped') {
                    nodeDot = (
                      <span className="flex h-3.5 w-3.5 items-center justify-center rounded-full border border-slate-300 bg-slate-100">
                        <span className="h-1.5 w-1.5 rounded-full bg-slate-400" />
                      </span>
                    )
                    statusBadge = (
                      <span className="rounded-md border border-slate-200 bg-slate-100 px-1.5 py-0.5 font-mono text-xs font-medium text-slate-600">
                        Skipped · Info
                      </span>
                    )
                  } else if (st === 'flag') {
                    nodeDot = (
                      <span className="flex h-3.5 w-3.5 items-center justify-center rounded-full bg-rose-600 text-white">
                        <X className="h-2.5 w-2.5" />
                      </span>
                    )
                    statusBadge = (
                      <span className="rounded-md border border-rose-200 bg-rose-50 px-1.5 py-0.5 font-mono text-xs font-medium text-rose-700">
                        FLAGGED
                      </span>
                    )
                  }

                  return (
                    <div
                      key={step.id}
                      onMouseEnter={() => setHoveredStepId(step.id)}
                      onMouseLeave={() => setHoveredStepId((prev) => (prev === step.id ? null : prev))}
                      className="relative pl-3 rounded-md py-0.5 transition-colors hover:bg-[#F8FAFC] cursor-default"
                    >
                      <div className="absolute -left-4 top-1 z-10">{nodeDot}</div>
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="font-mono text-xs font-medium text-[#111827] truncate">
                            {step.label}
                          </span>
                          <span className="hidden sm:inline font-mono text-xs text-[#6B7280]">
                            [{step.group}]
                          </span>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          {state.cacheHit && (
                            <span className="rounded-md border border-[#E5E7EB] bg-[#F8F9FA] px-1.5 py-0.5 font-mono text-xs text-[#6B7280]">
                              CACHED
                            </span>
                          )}
                          {durationStr && (
                            <span className="font-mono text-xs tabular-nums text-[#6B7280]">
                              {durationStr}
                            </span>
                          )}
                          {state.timestamp && !durationStr && (
                            <span className="font-mono text-xs tabular-nums text-[#6B7280]">
                              {state.timestamp}
                            </span>
                          )}
                          {statusBadge}
                        </div>
                      </div>
                      {state.summary && st !== 'pending' && (
                        <p className="mt-0.5 text-xs text-[#6B7280] leading-snug line-clamp-2">
                          {state.summary}
                        </p>
                      )}

                      {isHovered && (
                        <div
                          className={`pointer-events-none absolute left-0 right-0 z-40 rounded-lg border border-[#D1D5DB] bg-white p-3 shadow-md ${
                            stepIdx >= 5 ? 'bottom-full mb-1.5' : 'top-full mt-1.5'
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E5E7EB] pb-2 mb-2">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className="font-mono text-xs font-semibold text-[#111827] truncate">
                                {step.id}
                              </span>
                              <span className="rounded border border-[#E5E7EB] bg-[#F8F9FA] px-1.5 py-0.5 font-mono text-[10px] text-[#6B7280]">
                                {step.group}
                              </span>
                            </div>
                            <div className="flex items-center gap-1.5 shrink-0">
                              {state.round > 0 && (
                                <span className="font-mono text-[10px] text-[#6B7280]">
                                  R{state.round}
                                </span>
                              )}
                              {durationStr && (
                                <span className="font-mono text-[10px] tabular-nums text-[#6B7280]">
                                  {durationStr}
                                </span>
                              )}
                              {statusBadge}
                            </div>
                          </div>

                          <p className="text-xs text-[#4B5563] leading-relaxed">
                            {STEP_DESCRIPTIONS[step.id]}
                          </p>

                          {state.summary && st !== 'pending' && (
                            <p className="mt-1.5 rounded border border-[#E5E7EB] bg-[#F8F9FA] px-2 py-1.5 text-xs text-[#111827] leading-snug">
                              {state.summary}
                            </p>
                          )}

                          {detailPairs.length > 0 && (
                            <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 border-t border-[#F3F4F6] pt-2 text-[11px]">
                              {detailPairs.map(([k, v]) => (
                                <div key={k} className="truncate">
                                  <span className="text-[#6B7280]">{k}:</span>{' '}
                                  <span className="font-mono font-medium text-[#111827]">{v}</span>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            </div>
            </div>
          </div>

          {/* Extracted Document Fields (Click to open popup) */}
          <button
            type="button"
            onClick={() => setExtractedModalOpen(true)}
            className="shrink-0 w-full rounded-lg border border-[#D1D5DB] bg-white px-4 py-3 text-left shadow-[0_1px_2px_rgba(17,24,39,0.06)] hover:border-[#111827] hover:bg-[#F8FAFC] transition-colors"
          >
            <div className="flex items-center justify-between gap-2">
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wider text-[#111827]">
                  Extracted Document Fields
                </h3>
                <p className="text-xs text-[#6B7280] mt-0.5">
                  Click to view parsed multimodal fields &amp; authenticity
                </p>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <span className="rounded-md border border-[#E5E7EB] bg-[#F8F9FA] px-2 py-0.5 font-mono text-xs font-medium text-[#111827] tabular-nums">
                  {['tax_cert', 'bank_proof', 'compliance_doc'].filter((s) => Boolean(extractedData[s])).length}/3 parsed
                </span>
                <Eye className="h-4 w-4 text-[#6B7280]" />
              </div>
            </div>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {['tax_cert', 'bank_proof', 'compliance_doc'].map((slot) => {
                const doc = extractedData[slot]
                return (
                  <span
                    key={slot}
                    className={`rounded border px-2 py-0.5 font-mono text-[11px] ${
                      doc
                        ? doc.matches_expected_type
                          ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                          : 'border-rose-200 bg-rose-50 text-rose-700'
                        : 'border-[#E5E7EB] bg-[#F8F9FA] text-[#6B7280]'
                    }`}
                  >
                    {slot}
                    {doc ? ` · ${Math.round((doc.confidence || 0) * 100)}%` : ' · pending'}
                  </span>
                )
              })}
            </div>
          </button>
        </aside>
      </div>

      {/* Ticket Congratulations & Download Popup */}
      {ticketModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4">
          <ConfettiBurst />
          <div className="animate-pop-in w-full max-w-2xl rounded-lg border border-[#D1D5DB] bg-white shadow-sm overflow-hidden">
            <div className="flex items-center justify-between border-b border-[#E5E7EB] bg-[#F8FAFC] px-5 py-3.5">
              <div className="flex items-center gap-2.5">
                <span
                  className={`relative flex h-7 w-7 items-center justify-center rounded-md border ${
                    ticketModal.status === 'APPROVED'
                      ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                      : ticketModal.status === 'REJECTED'
                      ? 'border-rose-200 bg-rose-50 text-rose-700'
                      : 'border-amber-200 bg-amber-50 text-amber-700'
                  }`}
                >
                  {ticketModal.status === 'APPROVED' && (
                    <span className="absolute inset-0 rounded-md bg-emerald-400/40 animate-ping" />
                  )}
                  <CheckCircle2 className="relative h-4 w-4" />
                </span>
                <div>
                  <h3 className="text-sm font-semibold text-[#111827]">
                    {ticketModal.status === 'APPROVED'
                      ? 'Congratulations! Your Verification Ticket is Ready'
                      : ticketModal.status === 'PENDING'
                      ? 'Verification Ticket Generated — Pending Review'
                      : 'Verification Ticket Summary'}
                  </h3>
                  <p className="text-xs text-[#6B7280]">
                    {ticketModal.status === 'APPROVED'
                      ? 'Your vendor onboarding verification is complete. Save or share your official ticket below.'
                      : 'Preview your verification ticket below and download a PNG copy for your records.'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setTicketModal(null)}
                className="rounded-md p-1.5 text-[#6B7280] hover:bg-gray-200/70 hover:text-[#111827]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="bg-[#F8F9FA] p-5 flex justify-center">
              <img
                src={ticketModal.imageUrl}
                alt={`Verification ticket ${ticketModal.ticketCode}`}
                className="w-full max-w-[580px] rounded-lg border border-[#E5E7EB] bg-white"
              />
            </div>

            <div className="flex items-center justify-between border-t border-[#E5E7EB] bg-white px-5 py-3">
              <span className="font-mono text-xs text-[#6B7280]">{ticketModal.filename}</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setTicketModal(null)}
                  className="rounded-md border border-[#E5E7EB] bg-white px-3 py-1.5 text-xs font-medium text-[#111827] hover:bg-gray-50"
                >
                  Close
                </button>
                <button
                  type="button"
                  onClick={() => {
                    downloadTicketDataUrl(ticketModal.imageUrl, ticketModal.filename)
                    setTicketDownloaded(true)
                    setTimeout(() => setTicketDownloaded(false), 2000)
                  }}
                  className="inline-flex items-center gap-1.5 rounded-md bg-[#111827] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[#1F2937]"
                >
                  {ticketDownloaded ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-emerald-400" />
                      Downloaded!
                    </>
                  ) : (
                    <>
                      <Download className="h-3.5 w-3.5" />
                      Download PNG
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Extracted Document Fields Popup Modal */}
      {extractedModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4">
          <div className="animate-pop-in flex max-h-[85vh] w-full max-w-2xl flex-col rounded-lg border border-[#D1D5DB] bg-white shadow-sm overflow-hidden">
            <div className="shrink-0 flex items-center justify-between border-b border-[#E5E7EB] bg-[#F8FAFC] px-5 py-3.5">
              <div>
                <h3 className="text-sm font-semibold text-[#111827]">
                  Extracted Document Fields
                </h3>
                <p className="text-xs text-[#6B7280]">
                  Structured multimodal extraction and visual stamp/signature authenticity
                </p>
              </div>
              <button
                type="button"
                onClick={() => setExtractedModalOpen(false)}
                className="rounded-md p-1.5 text-[#6B7280] hover:bg-gray-200/70 hover:text-[#111827]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-3 bg-[#F8F9FA]">
              {[
                {
                  slot: 'tax_cert',
                  title: 'tax_cert',
                  expect: 'entity_name, trade_name, tax_id',
                },
                {
                  slot: 'bank_proof',
                  title: 'bank_proof',
                  expect: 'account_holder_name, account_number, bank_code',
                },
                {
                  slot: 'compliance_doc',
                  title: 'compliance_doc',
                  expect: 'entity_name, expiry_date',
                },
              ].map(({ slot, title, expect }) => {
                const doc = extractedData[slot]
                if (!doc) {
                  const attached = files[slot]
                  return (
                    <div
                      key={slot}
                      className="rounded-lg border border-dashed border-[#D1D5DB] bg-white px-4 py-3 text-xs"
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-mono font-semibold text-[#111827]">{title}</span>
                        <span className="font-mono text-xs text-[#6B7280]">
                          {attached ? attached.name : 'awaiting_file'}
                        </span>
                      </div>
                      <p className="mt-1 font-mono text-xs text-[#6B7280]">Expected: {expect}</p>
                    </div>
                  )
                }

                const va = doc.visual_authenticity
                return (
                  <div
                    key={slot}
                    className="rounded-lg border border-[#E5E7EB] bg-white p-4 text-xs space-y-2.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#F3F4F6] pb-2">
                      <span className="font-mono text-xs font-semibold text-[#111827]">{title}</span>
                      <div className="flex items-center gap-2">
                        {(files[slot] || ticket?.id) && (
                          <button
                            type="button"
                            onClick={() => openDocumentPreview(slot)}
                            className="inline-flex items-center gap-1 rounded-md border border-[#D1D5DB] bg-white px-2 py-1 text-xs font-medium text-[#111827] hover:bg-gray-50"
                          >
                            <Eye className="h-3 w-3 text-[#6B7280]" />
                            Review File
                          </button>
                        )}
                        <span
                          className={`rounded-md border px-2 py-0.5 font-mono text-xs font-medium ${
                            doc.matches_expected_type
                              ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                              : 'border-rose-200 bg-rose-50 text-rose-700'
                          }`}
                        >
                          {doc.classified_type} ({Math.round((doc.confidence || 0) * 100)}%)
                        </span>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 text-xs text-[#6B7280]">
                      {doc.entity_name && (
                        <div>
                          <span className="block text-[10px] uppercase tracking-wider text-gray-400">
                            Entity Name
                          </span>
                          <span className="font-medium text-[#111827]">{doc.entity_name}</span>
                        </div>
                      )}
                      {doc.trade_name && (
                        <div>
                          <span className="block text-[10px] uppercase tracking-wider text-gray-400">
                            Trade Name / DBA
                          </span>
                          <span className="font-medium text-[#111827]">{doc.trade_name}</span>
                        </div>
                      )}
                      {doc.tax_id && (
                        <div>
                          <span className="block text-[10px] uppercase tracking-wider text-gray-400">
                            Tax ID
                          </span>
                          <span className="font-mono text-[#111827]">{doc.tax_id}</span>
                        </div>
                      )}
                      {doc.account_holder_name && (
                        <div>
                          <span className="block text-[10px] uppercase tracking-wider text-gray-400">
                            Account Holder
                          </span>
                          <span className="font-medium text-[#111827]">
                            {doc.account_holder_name}
                          </span>
                        </div>
                      )}
                      {doc.account_number && (
                        <div>
                          <span className="block text-[10px] uppercase tracking-wider text-gray-400">
                            Account Number
                          </span>
                          <span className="font-mono text-[#111827]">{doc.account_number}</span>
                        </div>
                      )}
                      {doc.bank_code && (
                        <div>
                          <span className="block text-[10px] uppercase tracking-wider text-gray-400">
                            Bank / IFSC Code
                          </span>
                          <span className="font-mono text-[#111827]">{doc.bank_code}</span>
                        </div>
                      )}
                      {doc.expiry_date && (
                        <div>
                          <span className="block text-[10px] uppercase tracking-wider text-gray-400">
                            Expiry Date
                          </span>
                          <span className="font-mono tabular-nums text-[#111827]">
                            {doc.expiry_date}
                          </span>
                        </div>
                      )}
                    </div>

                    {va && (
                      <div className="flex flex-wrap items-center gap-1.5 border-t border-[#F3F4F6] pt-2">
                        <span
                          className={`rounded border px-1.5 py-0.5 font-mono text-[11px] ${
                            va.has_signature
                              ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                              : 'border-amber-200 bg-amber-50 text-amber-700'
                          }`}
                        >
                          Signature: {va.has_signature ? 'Detected' : 'Missing'}
                        </span>
                        <span
                          className={`rounded border px-1.5 py-0.5 font-mono text-[11px] ${
                            va.has_stamp_or_seal
                              ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                              : 'border-amber-200 bg-amber-50 text-amber-700'
                          }`}
                        >
                          Stamp: {va.has_stamp_or_seal ? 'Detected' : 'Missing'}
                        </span>
                        {va.stamp_text && (
                          <span className="rounded border border-[#E5E7EB] bg-[#F8F9FA] px-1.5 py-0.5 font-mono text-[11px] text-[#111827]">
                            {va.stamp_text}
                          </span>
                        )}
                      </div>
                    )}

                    {doc.notes && (
                      <p className="text-xs text-[#6B7280] leading-relaxed">{doc.notes}</p>
                    )}
                  </div>
                )
              })}
            </div>

            <div className="shrink-0 flex justify-end border-t border-[#E5E7EB] bg-white px-5 py-3">
              <button
                type="button"
                onClick={() => setExtractedModalOpen(false)}
                className="rounded-md bg-[#111827] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[#1F2937]"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Document Preview Modal */}
      <DocumentPreviewModal doc={previewDoc} onClose={closePreviewDoc} />
    </div>
  )
}
