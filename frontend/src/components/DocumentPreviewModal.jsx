import React, { useEffect } from 'react'
import { Download, ExternalLink, FileText, X } from 'lucide-react'

export default function DocumentPreviewModal({ doc, onClose }) {
  useEffect(() => {
    if (!doc) return
    const handleKey = (e) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [doc, onClose])

  if (!doc) return null

  const isImage =
    doc.mimeType?.startsWith('image/') ||
    /\.(png|jpe?g|webp|gif)$/i.test(doc.filename || '')

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={onClose}
    >
      <div
        className="flex h-[85vh] w-full max-w-4xl flex-col overflow-hidden rounded-lg border border-[#D1D5DB] bg-white shadow-sm"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Dialog Header */}
        <div className="shrink-0 flex items-center justify-between border-b border-[#D1D5DB] bg-[#F8FAFC] px-4 py-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-[#D1D5DB] bg-white text-[#111827]">
              <FileText className="h-3.5 w-3.5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h3 className="font-mono text-xs font-semibold text-[#111827] truncate">
                  {doc.filename || 'Uploaded Document'}
                </h3>
                {doc.slot && (
                  <span className="rounded-md border border-[#D1D5DB] bg-white px-1.5 py-0.5 font-mono text-[10px] font-medium text-[#6B7280]">
                    {doc.slot}
                  </span>
                )}
              </div>
              {doc.subtitle && (
                <p className="text-[11px] text-[#6B7280] truncate">{doc.subtitle}</p>
              )}
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <a
              href={doc.url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 rounded-md border border-[#D1D5DB] bg-white px-2.5 py-1 text-xs font-medium text-[#111827] hover:bg-gray-50"
            >
              <ExternalLink className="h-3 w-3 text-[#6B7280]" />
              Open Tab
            </a>
            <a
              href={doc.url}
              download={doc.filename || 'document'}
              className="inline-flex items-center gap-1 rounded-md border border-[#D1D5DB] bg-white px-2.5 py-1 text-xs font-medium text-[#111827] hover:bg-gray-50"
            >
              <Download className="h-3 w-3 text-[#6B7280]" />
              Download
            </a>
            <button
              type="button"
              onClick={onClose}
              className="ml-1 rounded-md border border-[#D1D5DB] bg-white p-1.5 text-[#6B7280] hover:bg-gray-100 hover:text-[#111827]"
              title="Close (Esc)"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Viewer Body */}
        <div className="flex-1 min-h-0 bg-[#F1F3F5] p-3 flex items-center justify-center overflow-auto">
          {isImage ? (
            <img
              src={doc.url}
              alt={doc.filename || 'Uploaded document'}
              className="max-h-full max-w-full rounded-md border border-[#D1D5DB] bg-white object-contain"
            />
          ) : (
            <iframe
              src={doc.url}
              title={doc.filename || 'Document Preview'}
              className="h-full w-full rounded-md border border-[#D1D5DB] bg-white"
            />
          )}
        </div>
      </div>
    </div>
  )
}
