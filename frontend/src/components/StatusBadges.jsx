import React from 'react'
import { CheckCircle2, Clock, AlertTriangle, XCircle, ShieldAlert, ShieldCheck, Shield } from 'lucide-react'

const STATUS_STYLES = {
  APPROVED: {
    bg: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    icon: CheckCircle2,
    label: 'APPROVED',
  },
  PENDING: {
    bg: 'bg-amber-50 text-amber-700 border-amber-200',
    icon: Clock,
    label: 'PENDING REVIEW',
  },
  REJECTED: {
    bg: 'bg-rose-50 text-rose-700 border-rose-200',
    icon: XCircle,
    label: 'REJECTED',
  },
  IN_PROGRESS: {
    bg: 'bg-sky-50 text-sky-700 border-sky-200',
    icon: AlertTriangle,
    label: 'IN PROGRESS',
  },
}

const RISK_STYLES = {
  LOW: {
    bg: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    icon: ShieldCheck,
    label: 'LOW RISK',
  },
  MEDIUM: {
    bg: 'bg-amber-50 text-amber-700 border-amber-200',
    icon: Shield,
    label: 'MEDIUM RISK',
  },
  HIGH: {
    bg: 'bg-rose-50 text-rose-700 border-rose-200',
    icon: ShieldAlert,
    label: 'HIGH RISK',
  },
}

export function StatusBadge({ status }) {
  const cfg = STATUS_STYLES[status] || STATUS_STYLES.IN_PROGRESS
  const Icon = cfg.icon
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-semibold ${cfg.bg}`}>
      <Icon className="h-3.5 w-3.5" />
      {cfg.label}
    </span>
  )
}

export function RiskBadge({ riskLevel }) {
  const cfg = RISK_STYLES[riskLevel] || RISK_STYLES.LOW
  const Icon = cfg.icon
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-semibold ${cfg.bg}`}>
      <Icon className="h-3.5 w-3.5" />
      {cfg.label}
    </span>
  )
}
