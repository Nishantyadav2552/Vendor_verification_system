import React from 'react'
import { CheckCircle2, Clock, AlertTriangle, XCircle } from 'lucide-react'

const STATUS_STYLES = {
  APPROVED: {
    bg: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    icon: CheckCircle2,
    label: 'APPROVED',
  },
  PENDING: {
    bg: 'bg-amber-50 text-amber-700 border-amber-200',
    icon: Clock,
    label: 'PENDING',
  },
  REJECTED: {
    bg: 'bg-rose-50 text-rose-700 border-rose-200',
    icon: XCircle,
    label: 'REJECTED',
  },
  IN_PROGRESS: {
    bg: 'bg-gray-100 text-gray-700 border-gray-300',
    icon: AlertTriangle,
    label: 'IN PROGRESS',
  },
}

const RISK_STYLES = {
  LOW: {
    bg: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    label: 'LOW RISK',
  },
  MEDIUM: {
    bg: 'bg-amber-50 text-amber-700 border-amber-200',
    label: 'MEDIUM RISK',
  },
  HIGH: {
    bg: 'bg-rose-50 text-rose-700 border-rose-200',
    label: 'HIGH RISK',
  },
}

export function StatusBadge({ status }) {
  const cfg = STATUS_STYLES[status] || STATUS_STYLES.IN_PROGRESS
  const Icon = cfg.icon
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium tracking-tight ${cfg.bg}`}
    >
      <Icon className="h-3 w-3" />
      {cfg.label}
    </span>
  )
}

export function RiskBadge({ riskLevel }) {
  const cfg = RISK_STYLES[riskLevel] || RISK_STYLES.LOW
  return (
    <span
      className={`inline-flex items-center rounded-md border px-2 py-0.5 font-mono text-[11px] font-medium ${cfg.bg}`}
    >
      {cfg.label}
    </span>
  )
}
