function drawRoundedRect(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + radius, y)
  ctx.lineTo(x + w - radius, y)
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius)
  ctx.lineTo(x + w, y + h - radius)
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h)
  ctx.lineTo(x + radius, y + h)
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius)
  ctx.lineTo(x, y + radius)
  ctx.quadraticCurveTo(x, y, x + radius, y)
  ctx.closePath()
}

function drawPill(ctx, x, y, text, { bg, border, fg }) {
  ctx.save()
  ctx.font = '600 10px "JetBrains Mono", ui-monospace, SFMono-Regular, monospace'
  const textW = ctx.measureText(text).width
  const padX = 8
  const w = textW + padX * 2
  const h = 20
  drawRoundedRect(ctx, x, y, w, h, 5)
  ctx.fillStyle = bg
  ctx.fill()
  ctx.strokeStyle = border
  ctx.lineWidth = 1
  ctx.stroke()
  ctx.fillStyle = fg
  ctx.textBaseline = 'middle'
  ctx.fillText(text, x + padX, y + h / 2 + 0.5)
  ctx.restore()
  return w
}

function truncateText(ctx, text, maxWidth) {
  const str = String(text || '—')
  if (ctx.measureText(str).width <= maxWidth) return str
  let out = str
  while (out.length > 1 && ctx.measureText(`${out}…`).width > maxWidth) {
    out = out.slice(0, -1)
  }
  return `${out}…`
}

export function generateTicketImageDataUrl({
  ticketCode,
  status,
  riskLevel,
  vendorId,
  submittedData = {},
  reasoningLines = [],
  passedCount = 0,
  failedChecks = [],
  infoFlags = [],
  recipientEmail = '',
}) {
  const pad = 16
  const cardW = 580
  const cardH = 236
  const canvasW = cardW + pad * 2
  const canvasH = cardH + pad * 2
  const innerX = pad + 20
  const innerW = cardW - 40

  const scale = 2
  const canvas = document.createElement('canvas')
  canvas.width = canvasW * scale
  canvas.height = canvasH * scale
  const ctx = canvas.getContext('2d')
  ctx.scale(scale, scale)

  // Subtle background
  ctx.fillStyle = '#F8F9FA'
  ctx.fillRect(0, 0, canvasW, canvasH)

  // Ticket Card Surface
  drawRoundedRect(ctx, pad, pad, cardW, cardH, 10)
  ctx.fillStyle = '#FFFFFF'
  ctx.fill()
  ctx.strokeStyle = '#D1D5DB'
  ctx.lineWidth = 1
  ctx.stroke()

  ctx.save()
  drawRoundedRect(ctx, pad, pad, cardW, cardH, 10)
  ctx.clip()

  const statusStyles = {
    APPROVED: { accent: '#059669', tint: '#ECFDF5', bg: '#ECFDF5', border: '#A7F3D0', fg: '#047857' },
    PENDING: { accent: '#D97706', tint: '#FFFBEB', bg: '#FFFBEB', border: '#FDE68A', fg: '#B45309' },
    REJECTED: { accent: '#E11D48', tint: '#FFF1F2', bg: '#FFF1F2', border: '#FECDD3', fg: '#BE123C' },
  }
  const st = statusStyles[status] || statusStyles.PENDING

  // Left accent bar
  ctx.fillStyle = st.accent
  ctx.fillRect(pad, pad, 5, cardH)

  // Header Strip (54px)
  const headerH = 54
  ctx.fillStyle = st.tint
  ctx.fillRect(pad + 5, pad, cardW - 5, headerH)

  ctx.fillStyle = '#6B7280'
  ctx.font = '600 9.5px Inter, system-ui, sans-serif'
  ctx.fillText('VERIFICATION TICKET', innerX + 2, pad + 18)

  const stW = drawPill(ctx, innerX + 2, pad + 26, status || 'PENDING', st)
  const riskColors = {
    LOW: { bg: '#F8FAFC', border: '#E2E8F0', fg: '#475569' },
    MEDIUM: { bg: '#FFFBEB', border: '#FDE68A', fg: '#B45309' },
    HIGH: { bg: '#FFF1F2', border: '#FECDD3', fg: '#BE123C' },
  }
  drawPill(
    ctx,
    innerX + 2 + stW + 6,
    pad + 26,
    `${riskLevel || 'LOW'} RISK`,
    riskColors[riskLevel] || riskColors.LOW
  )

  ctx.textAlign = 'right'
  ctx.fillStyle = '#111827'
  ctx.font = '700 15px "JetBrains Mono", ui-monospace, monospace'
  ctx.fillText(ticketCode || 'VND-TICKET', pad + cardW - 20, pad + 26)
  ctx.fillStyle = '#6B7280'
  ctx.font = '400 10px "JetBrains Mono", ui-monospace, monospace'
  ctx.fillText(new Date().toISOString().slice(0, 10), pad + cardW - 20, pad + 42)
  ctx.textAlign = 'left'

  // Dashed ticket perforation line
  const perfY = pad + headerH
  ctx.save()
  ctx.strokeStyle = '#D1D5DB'
  ctx.setLineDash([4, 4])
  ctx.beginPath()
  ctx.moveTo(pad + 10, perfY)
  ctx.lineTo(pad + cardW - 10, perfY)
  ctx.stroke()
  ctx.restore()

  // Compact 4-column entity strip
  const metaY = perfY + 14
  const cols = [
    { label: 'VENDOR ID', value: vendorId || '—', mono: true },
    { label: 'ENTITY', value: submittedData.legal_name || '—', mono: false },
    { label: 'TAX ID', value: submittedData.tax_id || '—', mono: true },
    { label: 'BANK CODE', value: submittedData.bank_code || '—', mono: true },
  ]
  const colW = innerW / 4
  cols.forEach((col, i) => {
    const cx = innerX + 2 + i * colW
    ctx.fillStyle = '#6B7280'
    ctx.font = '600 9px Inter, system-ui, sans-serif'
    ctx.fillText(col.label, cx, metaY + 8)
    ctx.fillStyle = '#111827'
    ctx.font = col.mono
      ? '500 11px "JetBrains Mono", ui-monospace, monospace'
      : '600 11px Inter, system-ui, sans-serif'
    ctx.fillText(truncateText(ctx, col.value, colW - 10), cx, metaY + 24)
  })

  // Quick 1-line summary + compact check counts
  const summaryY = metaY + 50
  ctx.fillStyle = '#374151'
  ctx.font = '400 12px Inter, system-ui, sans-serif'
  const firstLine = reasoningLines[0] || 'Verification completed.'
  ctx.fillText(truncateText(ctx, firstLine, innerW - 4), innerX + 2, summaryY)

  // Outcome pills row
  const pillsY = summaryY + 14
  let px = innerX + 2
  if (passedCount > 0) {
    const w = drawPill(ctx, px, pillsY, `${passedCount} PASSED`, {
      bg: '#ECFDF5',
      border: '#A7F3D0',
      fg: '#047857',
    })
    px += w + 6
  }
  if (failedChecks.length > 0) {
    const w = drawPill(ctx, px, pillsY, `${failedChecks.length} FLAGGED`, {
      bg: status === 'REJECTED' ? '#FFF1F2' : '#FFFBEB',
      border: status === 'REJECTED' ? '#FECDD3' : '#FDE68A',
      fg: status === 'REJECTED' ? '#BE123C' : '#B45309',
    })
    px += w + 6
  }
  if (infoFlags.length > 0) {
    drawPill(ctx, px, pillsY, `${infoFlags.length} INFO`, {
      bg: '#F1F5F9',
      border: '#CBD5E1',
      fg: '#475569',
    })
  }

  // Slim Footer (36px)
  const footerY = pad + cardH - 36
  ctx.fillStyle = '#F9FAFB'
  ctx.fillRect(pad + 5, footerY, cardW - 5, 36)
  ctx.strokeStyle = '#E5E7EB'
  ctx.beginPath()
  ctx.moveTo(pad + 5, footerY)
  ctx.lineTo(pad + cardW, footerY)
  ctx.stroke()

  ctx.fillStyle = '#6B7280'
  ctx.font = '400 10.5px Inter, system-ui, sans-serif'
  ctx.fillText(
    truncateText(
      ctx,
      `Notice sent to ${recipientEmail || 'vendor-noreply@example.com'} (Simulated)`,
      innerW - 120
    ),
    innerX + 2,
    footerY + 22
  )
  ctx.textAlign = 'right'
  ctx.font = '600 10px Inter, system-ui, sans-serif'
  ctx.fillText('Verification_agent', pad + cardW - 20, footerY + 22)
  ctx.textAlign = 'left'

  ctx.restore()

  // Semicircular ticket notches on left & right perforation edges
  ctx.save()
  ctx.fillStyle = '#F8F9FA'
  ctx.strokeStyle = '#D1D5DB'
  ctx.lineWidth = 1
  for (const nx of [pad, pad + cardW]) {
    ctx.beginPath()
    ctx.arc(nx, perfY, 6, 0, Math.PI * 2)
    ctx.fill()
    ctx.stroke()
  }
  ctx.restore()

  const filename = `${(ticketCode || 'verification-ticket').replace(/[^A-Za-z0-9_-]/g, '_')}.png`
  const dataUrl = canvas.toDataURL('image/png')
  return { dataUrl, filename }
}

export function downloadTicketDataUrl(dataUrl, filename) {
  if (!dataUrl) return
  const a = document.createElement('a')
  a.href = dataUrl
  a.download = filename || 'verification-ticket.png'
  document.body.appendChild(a)
  a.click()
  a.remove()
}

export function downloadTicketImage(payload) {
  const { dataUrl, filename } = generateTicketImageDataUrl(payload)
  downloadTicketDataUrl(dataUrl, filename)
}
