import React from 'react'
import { AlertTriangle, Check, Database, Loader2 } from 'lucide-react'

const SLOT_META = [
  { key: 'tax_cert', title: 'Tax Certificate', delay: '0s' },
  { key: 'bank_proof', title: 'Bank Proof', delay: '0.3s' },
  { key: 'compliance_doc', title: 'Compliance Doc', delay: '0.6s' },
]

export default function DocumentScanCard({ slots = {} }) {
  const entries = SLOT_META.map((meta) => {
    const info = slots[meta.key] || {
      filename: '—',
      status: 'unchanged',
      note: 'Previously verified',
    }
    return { ...meta, ...info }
  })

  const scanningCount = entries.filter((e) => e.status === 'scanning').length
  const isScanning = scanningCount > 0

  return (
    <div className="bg-white border border-gray-200 rounded-lg p-4 shadow-xs">
      {/* Header */}
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium uppercase tracking-wider text-gray-500">
          DOCUMENT INSPECTION
        </span>
        <span className="inline-flex items-center gap-1.5 font-mono text-xs text-gray-600">
          {isScanning ? (
            <>
              <Loader2 className="h-3 w-3 animate-spin text-gray-500" />
              <span>
                Scanning {scanningCount} {scanningCount === 1 ? 'file' : 'files'}...
              </span>
            </>
          ) : (
            <>
              <Check className="h-3 w-3 text-emerald-600" />
              <span>Inspection complete</span>
            </>
          )}
        </span>
      </div>

      {/* 3-Column Document Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mt-3">
        {entries.map((item) => {
          const st = item.status
          let badge = null
          if (st === 'verified') {
            badge = (
              <span className="inline-flex items-center gap-1 rounded border border-emerald-200 bg-emerald-50 px-2 py-0.5 font-mono text-[11px] font-medium text-emerald-700">
                <Check className="h-3 w-3" />
                Verified
              </span>
            )
          } else if (st === 'cached') {
            badge = (
              <span className="inline-flex items-center gap-1 rounded border border-slate-200 bg-slate-100 px-2 py-0.5 font-mono text-[11px] font-medium text-slate-600">
                <Database className="h-3 w-3" />
                Cached
              </span>
            )
          } else if (st === 'flagged') {
            badge = (
              <span className="inline-flex items-center gap-1 rounded border border-rose-200 bg-rose-50 px-2 py-0.5 font-mono text-[11px] font-medium text-rose-700">
                <AlertTriangle className="h-3 w-3" />
                Flagged
              </span>
            )
          } else if (st === 'unchanged') {
            badge = (
              <span className="inline-flex items-center rounded border border-gray-200 bg-white px-2 py-0.5 font-mono text-[11px] font-medium text-gray-500">
                Retained
              </span>
            )
          }

          return (
            <div key={item.key} className="min-w-0 space-y-1.5">
              {/* Mini Preview Box */}
              <div className="h-20 bg-[#F8F9FA] border border-gray-200 rounded-md relative overflow-hidden p-2.5 flex flex-col justify-between">
                {/* Schematic Document Page Skeleton */}
                <div className="space-y-1.5">
                  <div className="h-1.5 w-3/4 bg-gray-200 rounded-full" />
                  <div className="h-1.5 w-full bg-gray-200 rounded-full" />
                  <div className="h-1.5 w-5/6 bg-gray-200 rounded-full" />
                  <div className="h-1.5 w-1/2 bg-gray-200 rounded-full" />
                </div>

                {/* Corner Stamp / Signature Block */}
                <div className="flex justify-end">
                  <div className="h-3.5 w-5 rounded-sm border border-gray-200 bg-white/80" />
                </div>

                {/* Scan Sweep Overlay */}
                {st === 'scanning' && (
                  <div
                    style={{ animationDelay: item.delay }}
                    className="animate-scan-sweep pointer-events-none absolute inset-x-0 h-[2px] bg-gradient-to-b from-transparent via-gray-900/15 to-transparent"
                  >
                    <div className="h-[1px] w-full bg-gray-900/40" />
                  </div>
                )}

                {/* Resolved Status Badge Overlay */}
                {st !== 'scanning' && badge && (
                  <div className="absolute inset-0 flex items-center justify-center bg-white/55">
                    {badge}
                  </div>
                )}
              </div>

              {/* Footer under preview */}
              <div className="min-w-0">
                <p className="text-xs font-medium text-gray-900 truncate">{item.title}</p>
                <p className="font-mono text-[11px] text-gray-600 truncate" title={item.filename}>
                  {item.filename}
                </p>
                <p
                  className={`text-[11px] truncate ${
                    st === 'flagged'
                      ? 'font-medium text-rose-700'
                      : st === 'verified'
                      ? 'text-emerald-700'
                      : 'text-gray-500'
                  }`}
                >
                  {item.note || (st === 'scanning' ? 'Extracting fields...' : 'Parsed')}
                </p>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
