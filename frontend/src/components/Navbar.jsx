import React, { useEffect, useState } from 'react'
import { NavLink } from 'react-router-dom'
import { ShieldCheck, Building2, ClipboardCheck, Wifi, WifiOff, AlertCircle } from 'lucide-react'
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
          className="inline-flex items-center gap-1.5 rounded-full border border-rose-200 bg-rose-50 px-2.5 py-1 text-xs font-medium text-rose-700"
        >
          <WifiOff className="h-3.5 w-3.5" />
          API Offline
        </span>
      )
    }
    if (!health) {
      return (
        <span className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-600">
          Checking API...
        </span>
      )
    }
    if (!health.supabase_configured || !health.gemini_configured) {
      const missing = [
        !health.supabase_configured && 'Supabase',
        !health.gemini_configured && 'Gemini API',
      ]
        .filter(Boolean)
        .join(' & ')
      return (
        <span
          title={`Missing backend configuration: ${missing}`}
          className="inline-flex items-center gap-1.5 rounded-full border border-amber-200 bg-amber-50 px-2.5 py-1 text-xs font-medium text-amber-800"
        >
          <AlertCircle className="h-3.5 w-3.5" />
          Missing {missing} Key
        </span>
      )
    }
    return (
      <span
        title={`Connected to ${health.model}`}
        className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-xs font-medium text-emerald-700"
      >
        <Wifi className="h-3.5 w-3.5" />
        Agent Ready
      </span>
    )
  }

  return (
    <header className="sticky top-0 z-30 border-b border-slate-200 bg-white/95 backdrop-blur">
      <div className="mx-auto flex h-16 max-w-7xl items-center justify-between px-4 sm:px-6 lg:px-8">
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-slate-900 text-white shadow-sm">
            <ShieldCheck className="h-5 w-5" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <span className="text-base font-bold tracking-tight text-slate-900">
                VeriFlow AI
              </span>
              <span className="hidden rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-indigo-700 sm:inline-block">
                Hybrid LangGraph
              </span>
            </div>
            <p className="text-xs text-slate-500">Vendor Onboarding & Compliance Verification</p>
          </div>
        </div>

        <nav className="flex items-center gap-2">
          <div className="flex rounded-lg border border-slate-200 bg-slate-100 p-1">
            <NavLink
              to="/vendor"
              className={({ isActive }) =>
                `inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-all ${
                  isActive
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`
              }
            >
              <Building2 className="h-4 w-4" />
              <span>Vendor Portal</span>
            </NavLink>
            <NavLink
              to="/reviewer"
              className={({ isActive }) =>
                `inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-all ${
                  isActive
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`
              }
            >
              <ClipboardCheck className="h-4 w-4" />
              <span>Reviewer Dashboard</span>
            </NavLink>
          </div>

          <div className="hidden md:block pl-2">{renderHealthPill()}</div>
        </nav>
      </div>
    </header>
  )
}
