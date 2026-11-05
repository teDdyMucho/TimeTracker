'use client'
import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import {
  BarChart3,
  Banknote,
  Briefcase,
  CalendarDays,
  ChevronDown,
  ChevronsLeft,
  ChevronsRight,
  Download,
  Landmark,
  LayoutGrid,
  Link2,
  LogOut,
  MessageSquare,
  ScanLine,
  Settings,
  Sun,
  Timer,
  Users,
} from 'lucide-react'
import { signOutAction } from '@/app/actions'
import ConfirmModal from '@/components/confirm-modal'
import { SIDEBAR_AUTO_RAIL, SIDEBAR_COOKIE, type SidebarMode } from '@/lib/sidebar-mode'

const NAV = [
  { href: '/',           label: 'Dashboard',  icon: LayoutGrid },
  { href: '/employees',  label: 'Employees',  icon: Users },
  { href: '/entities',   label: 'Entities',   icon: Landmark },
  { href: '/projects',   label: 'Projects',   icon: Briefcase },
  { href: '/attendance', label: 'Attendance', icon: ScanLine },
  { href: '/messages',   label: 'Messages',   icon: MessageSquare, badge: 'messages' as const },
  { href: '/overtime',   label: 'Overtime',   icon: Timer, badge: 'overtime' as const },
  { href: '/leave',      label: 'Leave',      icon: CalendarDays, badge: 'leave' as const },
  { href: '/reports',    label: 'Reports',    icon: BarChart3 },
  { href: '/payroll',    label: 'Payroll',    icon: Banknote },
  { href: '/holidays',   label: 'Public Holidays', icon: Sun },
  { href: '/xero',       label: 'Xero',       icon: Link2 },
  { href: '/settings',   label: 'Settings',   icon: Settings },
  { href: '/downloads',  label: 'Get the App', icon: Download },
]

// Supervisors (PRD §4) only review their team: overtime, attendance, leave.
const SUPERVISOR_NAV = NAV.filter((n) => ['/overtime', '/attendance', '/leave'].includes(n.href))

// Pure-black monochrome sidebar palette
const BG          = '#000000'   // true black
const ACTIVE_BG   = '#1F1F22'   // dark grey active pill (visible on black)
const HOVER_BG    = 'rgba(255,255,255,0.06)'
const CARD_BG     = 'rgba(255,255,255,0.06)'
const TEXT_OFF    = '#A1A1AA'
const TEXT_FAINT  = '#71717A'
const GREEN       = '#FFFFFF'   // accent on black sidebar — white for contrast
const DIVIDER     = 'rgba(255,255,255,0.08)'

// The sidebar is full width or an icon rail: see lib/sidebar-mode.ts for the
// modes and the cookie, and globals.css (.sb) for the widths and what each hides.

function SessionClock() {
  const [time, setTime] = useState('--:--:--')
  const [date, setDate] = useState('')

  useEffect(() => {
    const tick = () => {
      const now = new Date()
      setTime(now.toLocaleTimeString('en-GB', { timeZone: 'Australia/Melbourne', hour12: false }))
      setDate(now.toLocaleDateString('en-AU', { timeZone: 'Australia/Melbourne', weekday: 'short', day: 'numeric', month: 'short' }))
    }
    tick()
    const id = setInterval(tick, 1000)
    return () => clearInterval(id)
  }, [])

  return (
    <div className="sb-wide mx-3 mb-3 rounded-2xl p-4" style={{ background: CARD_BG }}>
      <div className="text-[9px] font-bold tracking-[0.16em] uppercase mb-2.5" style={{ color: TEXT_FAINT }}>
        Current Session
      </div>
      <div className="flex items-center gap-2 mb-2">
        <span className="relative flex w-2 h-2">
          <span className="absolute inline-flex h-full w-full rounded-full opacity-60 animate-ping" style={{ background: GREEN }} />
          <span className="relative inline-flex rounded-full w-2 h-2" style={{ background: GREEN }} />
        </span>
        <span className="text-xs font-medium" style={{ color: TEXT_OFF }}>Signed in · {date}</span>
      </div>
      <div className="text-[28px] font-bold tabular-nums tracking-tight leading-none text-white">
        {time}
      </div>
    </div>
  )
}

interface Props {
  pendingOvertimeCount: number
  unreadMessages: number
  pendingLeaveCount: number
  userName: string
  userEmail: string
  role?: 'admin' | 'supervisor'
  /** The mode saved in the cookie, read by the layout on the server. */
  initialMode?: SidebarMode
}

export default function Sidebar({ pendingOvertimeCount, unreadMessages, pendingLeaveCount, userName, userEmail, role = 'admin', initialMode = 'auto' }: Props) {
  const pathname = usePathname()
  const nav = role === 'supervisor' ? SUPERVISOR_NAV : NAV
  const [mode, setMode] = useState<SidebarMode>(initialMode)
  const [menuOpen, setMenuOpen] = useState(false)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const signOutFormRef = useRef<HTMLFormElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => { setMenuOpen(false) }, [pathname])

  useEffect(() => {
    function onDoc(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false)
    }
    function onEsc(e: KeyboardEvent) { if (e.key === 'Escape') setMenuOpen(false) }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onEsc)
    return () => {
      document.removeEventListener('mousedown', onDoc)
      document.removeEventListener('keydown', onEsc)
    }
  }, [])

  // The button switches to the opposite of what is on screen now, and that choice is remembered.
  const toggleWidth = () => {
    const railNow = mode === 'collapsed' || (mode === 'auto' && window.matchMedia(SIDEBAR_AUTO_RAIL).matches)
    const next: SidebarMode = railNow ? 'expanded' : 'collapsed'
    setMode(next)
    document.cookie = `${SIDEBAR_COOKIE}=${next}; path=/; max-age=31536000; samesite=lax`
  }

  return (
    <aside className="sb flex flex-col h-full shrink-0" data-mode={mode} style={{ background: BG }}>

      {/* ── Brand ─────────────────────────────────────────── */}
      <div className="sb-wide px-4 pt-5 pb-6">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src="/timevera-web.png?v=3"
          alt="Timevera"
          className="w-full h-auto object-contain"
        />
      </div>
      <div className="sb-rail justify-center pt-5 pb-6">
        <div className="w-10 h-10 rounded-full bg-white flex items-center justify-center overflow-hidden">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/timevera-white.png?v=1" alt="Timevera" className="w-full h-full object-contain scale-[1.15]" />
        </div>
      </div>

      {/* ── Navigation ─────────────────────────────────────── */}
      <nav className="flex-1 px-3 py-1 space-y-1.5 overflow-y-auto">
        {nav.map(({ href, label, icon: Icon, badge }) => {
          const active = href === '/' ? pathname === '/' : pathname.startsWith(href)
          const badgeCount =
            badge === 'overtime' ? pendingOvertimeCount :
            badge === 'messages' ? unreadMessages :
            badge === 'leave' ? pendingLeaveCount : 0

          return (
            <Link
              key={href}
              href={href}
              title={label}
              className="sb-link relative flex items-center justify-between px-3.5 py-3 rounded-xl text-sm font-semibold transition-all duration-150"
              style={active ? { background: ACTIVE_BG, color: '#FFFFFF' } : { color: TEXT_OFF }}
              onMouseEnter={(e) => { if (!active) e.currentTarget.style.background = HOVER_BG }}
              onMouseLeave={(e) => { if (!active) e.currentTarget.style.background = 'transparent' }}
            >
              {active && (
                <span className="absolute left-0 top-1/2 -translate-y-1/2 rounded-r-full" style={{ width: 3, height: 20, background: GREEN }} />
              )}
              <span className="flex items-center gap-3">
                <Icon size={17} className="shrink-0" strokeWidth={2} style={{ color: active ? GREEN : TEXT_FAINT }} />
                <span className="sb-wide">{label}</span>
              </span>
              {badgeCount > 0 && (
                <span
                  className="sb-badge text-[10px] font-bold rounded-full min-w-[20px] h-5 px-1.5 flex items-center justify-center"
                  style={active ? { background: '#FFFFFF', color: '#1C1A16' } : { background: 'rgba(255,255,255,0.14)', color: '#E4E4E7' }}
                >
                  {badgeCount}
                </span>
              )}
            </Link>
          )
        })}
      </nav>

      {/* ── Width toggle (desktop only; on a phone the sidebar is a drawer) ── */}
      <div className="hidden lg:block px-3 pb-2">
        <button
          type="button"
          onClick={toggleWidth}
          className="sb-link w-full flex items-center px-3.5 py-2.5 rounded-xl text-xs font-semibold transition-colors"
          style={{ color: TEXT_FAINT }}
          onMouseEnter={(e) => { e.currentTarget.style.background = HOVER_BG }}
          onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent' }}
          data-testid="sidebar-toggle"
        >
          <span className="sb-wide flex items-center gap-3" title="Show icons only, to give the page more room">
            <ChevronsLeft size={17} className="shrink-0" strokeWidth={2} />
            <span>Collapse menu</span>
          </span>
          <span className="sb-rail items-center justify-center" title="Expand menu">
            <ChevronsRight size={17} className="shrink-0" strokeWidth={2} />
            <span className="sr-only">Expand menu</span>
          </span>
        </button>
      </div>

      {/* ── Current session card ───────────────────────────── */}
      <SessionClock />

      {/* ── User footer ────────────────────────────────────── */}
      <div className="px-3 pb-5 pt-3 relative" style={{ borderTop: `1px solid ${DIVIDER}` }} ref={menuRef}>

        {/* Hidden sign-out form — submitted by the confirm modal */}
        <form action={signOutAction} ref={signOutFormRef} className="hidden" />

        {/* Dropdown (opens upward) */}
        {menuOpen && (
          <div
            className="sb-menu absolute left-3 right-3 bottom-full mb-2 rounded-xl overflow-hidden z-50 animate-fade-in"
            style={{ background: '#1F1F22', border: '1px solid rgba(255,255,255,0.12)', boxShadow: '0 14px 36px -10px rgba(0,0,0,0.7)' }}
          >
            <button
              type="button"
              onClick={() => { setMenuOpen(false); setConfirmOpen(true) }}
              className="w-full flex items-center gap-2.5 px-4 py-3 text-sm font-semibold transition-colors"
              style={{ color: '#FCA5A5' }}
              onMouseEnter={(e) => { e.currentTarget.style.background = 'rgba(239,68,68,0.18)' }}
              onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent' }}
            >
              <LogOut size={16} />
              Log out
            </button>
          </div>
        )}

        <ConfirmModal
          open={confirmOpen}
          title="Log out?"
          message="You'll need to sign in again to access the dashboard."
          confirmLabel="Log out"
          cancelLabel="Cancel"
          destructive
          onCancel={() => setConfirmOpen(false)}
          onConfirm={() => { setConfirmOpen(false); signOutFormRef.current?.requestSubmit() }}
        />

        <button
          type="button"
          onClick={() => setMenuOpen((v) => !v)}
          title={userName}
          className="sb-user w-full flex items-center gap-3 px-2 py-1.5 rounded-xl transition-colors"
          onMouseEnter={(e) => { e.currentTarget.style.background = 'rgba(255,255,255,0.04)' }}
          onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent' }}
        >
          <div className="w-11 h-11 rounded-full bg-white flex items-center justify-center shrink-0 overflow-hidden">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/timevera-white.png?v=1" alt="Timevera" className="w-full h-full object-contain scale-[1.15]" />
          </div>
          <div className="sb-wide flex-1 min-w-0 text-left">
            <div className="text-sm font-semibold truncate text-white">{userName}</div>
            <div className="text-[11px] truncate" style={{ color: TEXT_FAINT }}>{userEmail || (role === 'supervisor' ? 'Supervisor' : 'Administrator')}</div>
          </div>
          <ChevronDown size={15} className={`sb-wide transition-transform ${menuOpen ? 'rotate-180' : ''}`} style={{ color: TEXT_FAINT }} />
        </button>
      </div>
    </aside>
  )
}
