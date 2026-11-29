import React from 'react'
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom'
import Navbar from './components/Navbar'
import VendorPortal from './components/VendorPortal'
import ReviewerDashboard from './components/ReviewerDashboard'

export default function App() {
  return (
    <BrowserRouter>
      <div className="min-h-screen lg:h-screen lg:overflow-hidden flex flex-col bg-[#F1F3F5] text-[#111827]">
        <Navbar />
        <main className="flex-1 min-h-0 lg:overflow-hidden">
          <Routes>
            <Route path="/" element={<Navigate to="/vendor" replace />} />
            <Route path="/vendor" element={<VendorPortal />} />
            <Route path="/reviewer" element={<ReviewerDashboard />} />
            <Route path="*" element={<Navigate to="/vendor" replace />} />
          </Routes>
        </main>
      </div>
    </BrowserRouter>
  )
}
