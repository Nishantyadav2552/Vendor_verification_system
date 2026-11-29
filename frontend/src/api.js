const API_BASE = (import.meta.env.VITE_API_BASE_URL || 'http://localhost:8000').replace(/\/+$/, '')

async function parseErrorResponse(res) {
  let detail = `Request failed (${res.status})`
  try {
    const data = await res.json()
    if (data?.detail) {
      detail = typeof data.detail === 'string' ? data.detail : JSON.stringify(data.detail)
    } else if (data?.message) {
      detail = data.message
    }
  } catch {
    try {
      const txt = await res.text()
      if (txt) detail = txt
    } catch {
      // ignore
    }
  }
  return new Error(detail)
}

export async function getHealth() {
  const res = await fetch(`${API_BASE}/health`)
  if (!res.ok) throw await parseErrorResponse(res)
  return res.json()
}

export async function startVendorSession(vendorId) {
  const res = await fetch(`${API_BASE}/api/vendor/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ vendor_id: vendorId }),
  })
  if (!res.ok) throw await parseErrorResponse(res)
  return res.json()
}

export async function listTickets({ status, riskLevel } = {}) {
  const params = new URLSearchParams()
  if (status && status !== 'ALL') params.set('status', status)
  if (riskLevel && riskLevel !== 'ALL') params.set('risk_level', riskLevel)
  const qs = params.toString()
  const res = await fetch(`${API_BASE}/api/tickets${qs ? `?${qs}` : ''}`)
  if (!res.ok) throw await parseErrorResponse(res)
  return res.json()
}

export async function getTicketDetail(ticketId) {
  const res = await fetch(`${API_BASE}/api/tickets/${encodeURIComponent(ticketId)}`)
  if (!res.ok) throw await parseErrorResponse(res)
  return res.json()
}

export async function overrideTicket(ticketId, { newStatus, overrideReason }) {
  const res = await fetch(`${API_BASE}/api/tickets/${encodeURIComponent(ticketId)}/override`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      new_status: newStatus,
      override_reason: overrideReason,
    }),
  })
  if (!res.ok) throw await parseErrorResponse(res)
  return res.json()
}

export async function deleteTicket(ticketId) {
  const res = await fetch(`${API_BASE}/api/tickets/${encodeURIComponent(ticketId)}`, {
    method: 'DELETE',
  })
  if (!res.ok) throw await parseErrorResponse(res)
  return res.json()
}

export function getTicketDocumentUrl(ticketId, docSlot) {
  return `${API_BASE}/api/tickets/${encodeURIComponent(ticketId)}/documents/${encodeURIComponent(docSlot)}`
}

export async function listSentEmails(ticketId) {
  const qs = ticketId ? `?ticket_id=${encodeURIComponent(ticketId)}` : ''
  const res = await fetch(`${API_BASE}/api/emails${qs}`)
  if (!res.ok) throw await parseErrorResponse(res)
  return res.json()
}

export async function resendTicketEmail(ticketId, { recipientEmail, subject, body, emailType } = {}) {
  const payload = {}
  if (recipientEmail !== undefined) payload.recipient_email = recipientEmail
  if (subject !== undefined) payload.subject = subject
  if (body !== undefined) payload.body = body
  if (emailType !== undefined) payload.email_type = emailType
  const res = await fetch(`${API_BASE}/api/tickets/${encodeURIComponent(ticketId)}/resend-email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) throw await parseErrorResponse(res)
  return res.json()
}

export async function askTicketQuestion(ticketId, question) {
  const res = await fetch(`${API_BASE}/api/tickets/${encodeURIComponent(ticketId)}/ask`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question }),
  })
  if (!res.ok) throw await parseErrorResponse(res)
  return res.json()
}

export async function downloadAuditCertificatePdf(ticketId, ticketCode) {
  const res = await fetch(
    `${API_BASE}/api/tickets/${encodeURIComponent(ticketId)}/audit-certificate`
  )
  if (!res.ok) throw await parseErrorResponse(res)
  const blob = await res.blob()
  const safeCode = (ticketCode || ticketId || 'ticket').replace(/[^A-Za-z0-9_-]/g, '_')
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `audit-certificate-${safeCode}.pdf`
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/**
 * Stream SSE events from a POST multipart/form-data endpoint (/api/vendor/submit or /api/vendor/clarify).
 * Handles chunked boundaries, `: keepalive` comments, network disconnects, and HTTP errors cleanly.
 */
export async function streamMultipartSSE(endpoint, formData, { onEvent, signal } = {}) {
  const res = await fetch(`${API_BASE}${endpoint}`, {
    method: 'POST',
    body: formData,
    signal,
  })

  if (!res.ok) {
    throw await parseErrorResponse(res)
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase()
  if (contentType.includes('application/json')) {
    const jsonPayload = await res.json()
    if (jsonPayload?.already_verified) {
      onEvent?.('already_verified', jsonPayload)
      return
    }
  }

  if (!res.body) {
    throw new Error('Streaming response body is unavailable in this browser.')
  }

  const reader = res.body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let receivedTerminalEvent = false

  const processBlock = (rawBlock) => {
    const block = rawBlock.replace(/\r\n/g, '\n').trim()
    if (!block) return
    const lines = block.split('\n')
    let eventName = 'message'
    const dataLines = []

    for (const line of lines) {
      if (line.startsWith(':')) continue // SSE comment / keepalive
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim()
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trim())
      }
    }

    if (dataLines.length === 0) return
    const rawData = dataLines.join('\n')
    let parsed = rawData
    try {
      parsed = JSON.parse(rawData)
    } catch {
      // keep raw string
    }

    if (eventName === 'clarification_needed' || eventName === 'ticket_generated' || eventName === 'error') {
      receivedTerminalEvent = true
    }
    onEvent?.(eventName, parsed)
  }

  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })

    // Split on blank line (\n\n or \r\n\r\n)
    const normalized = buffer.replace(/\r\n/g, '\n')
    const parts = normalized.split('\n\n')
    buffer = parts.pop() || ''
    for (const part of parts) {
      processBlock(part)
    }
  }

  if (buffer.trim()) {
    processBlock(buffer)
  }

  if (!receivedTerminalEvent) {
    throw new Error('SSE stream ended unexpectedly before verification completed. Please check backend connectivity and try again.')
  }
}
