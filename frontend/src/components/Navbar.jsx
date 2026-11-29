import React, { useEffect, useState } from 'react'
import { NavLink } from 'react-router-dom'
import { ShieldCheck, Building2, ClipboardCheck } from 'lucide-react'
import { getHealth } from '../api'

export default function Navbar() {
  const [health, setHealth] = useState(null)
  const [healthErr, setHealthErr] = useState(false)

  useEffect(() => {
    let mounted = true
    const check = async () => {
      try {
        const res = await getHealth()
        if (mounted) {
          setHealth(res)
          setHealthErr(false)
        }
      } catch {
        if (mounted) {
          setHealth(null)
          setHealthErr(true)
        }
      }
    }
    check()
    const timer = setInterval(check, 30000)
    return () => {
      mounted = false
      clearInterval(timer)
    }
  }, [])

  const renderHealthPill = () => {
    if (healthErr) {
      return (
        <span
          title="Backend API unreachable"
          className="inline-flex items-center gap-1.5 rounded-md border border-rose-200 bg-rose-50 px-2.5 py-1 text-xs font-medium text-rose-700"
        >
          <span className="h-1.5 w-1.5 rounded-full bg-rose-600" />
          API Offline
        </span>
      )
    }
    if (!health) {
      return (
        <span className="inline-flex items-center gap-1.5 rounded-md border border-gray-200 bg-gray-50 px-2.5 py-1 text-xs font-medium text-gray-500">
          <span className="h-1.5 w-1.5 rounded-full bg-gray-400" />
          Checking
        </span>
      )
    }
    if (!health.supabase_configured || !health.gemini_configured) {
      const missing = [
        !health.supabase_configured && 'Supabase',
        !health.gemini_configured && 'Gemini',
      ]
        .filter(Boolean)
        .join(' & ')
      return (
        <span
          title={`Missing backend configuration: ${missing}`}
          className="inline-flex items-center gap-1.5 rounded-md border border-amber-200 bg-amber-50 px-2.5 py-1 text-xs font-medium text-amber-700"
        >
          <span className="h-1.5 w-1.5 rounded-full bg-amber-600" />
          Missing {missing}
        </span>
      )
    }
    return (
      <span
        title={`Connected to ${health.model}`}
        className="inline-flex items-center gap-1.5 rounded-md border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-xs font-medium text-emerald-700"
      >
        <span className="h-1.5 w-1.5 rounded-full bg-emerald-600" />
        System Online
      </span>
    )
  }

  return (
    <header className="shrink-0 z-30 border-b border-[#D1D5DB] bg-white shadow-[0_1px_2px_rgba(17,24,39,0.04)]">
      <div className="flex h-14 w-full items-center justify-between px-4 sm:px-6">
        {/* Left: Subtle brand wordmark */}
        <div className="flex items-center gap-2.5">
          <div className="flex h-7 w-7 items-center justify-center rounded-md bg-[#111827] text-white">
            <ShieldCheck className="h-4 w-4" />
          </div>
          <div className="flex items-baseline gap-2">
            <span className="text-sm font-semibold tracking-tight text-[#111827]">
              Verification_agent
            </span>
            <span className="hidden text-xs text-[#6B7280] sm:inline-block">
              Vendor Compliance Ops
            </span>
          </div>
        </div>

        {/* Center: Segmented navigation toggle */}
        <nav className="flex rounded-md border border-[#E5E7EB] bg-[#F8F9FA] p-0.5">
          <NavLink
            to="/vendor"
            className={({ isActive }) =>
              `inline-flex items-center gap-1.5 rounded px-3 py-1 text-xs font-medium transition-colors ${
                isActive
                  ? 'bg-white text-[#111827] shadow-xs border border-[#E5E7EB]'
                  : 'text-[#6B7280] hover:text-[#111827] border border-transparent'
              }`
            }
          >
            <Building2 className="h-3.5 w-3.5" />
            <span>Vendor Portal</span>
          </NavLink>
          <NavLink
            to="/reviewer"
            className={({ isActive }) =>
              `inline-flex items-center gap-1.5 rounded px-3 py-1 text-xs font-medium transition-colors ${
                isActive
                  ? 'bg-white text-[#111827] shadow-xs border border-[#E5E7EB]'
                  : 'text-[#6B7280] hover:text-[#111827] border border-transparent'
              }`
            }
          >
            <ClipboardCheck className="h-3.5 w-3.5" />
            <span>Reviewer Dashboard</span>
          </NavLink>
        </nav>

        {/* Right: System status indicator */}
        <div className="flex items-center gap-2">{renderHealthPill()}</div>
      </div>
    </header>
  )
}
