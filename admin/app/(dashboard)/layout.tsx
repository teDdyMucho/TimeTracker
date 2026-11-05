import { cookies } from 'next/headers'
import { createClient } from '@/lib/server'
import AppShell from '@/components/app-shell'
import { SIDEBAR_COOKIE, parseSidebarMode } from '@/lib/sidebar-mode'

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const supabase = await createClient()

  const [{ count }, { count: unreadMessages }, { count: pendingLeave }, { data: { user } }] = await Promise.all([
    supabase.from('overtime_requests').select('id', { count: 'exact', head: true }).eq('status', 'pending'),
    // Unread = messages sent by employees that the admin hasn't read yet.
    supabase.from('messages').select('id', { count: 'exact', head: true }).eq('sender_role', 'employee').eq('read', false),
    supabase.from('leave_requests').select('id', { count: 'exact', head: true }).eq('status', 'pending'),
    supabase.auth.getUser(),
  ])

  const { data: profile } = await supabase
    .from('profiles')
    .select('name, role, portal_admin')
    .eq('id', user?.id ?? '')
    .maybeSingle()

  const role: 'admin' | 'supervisor' = profile?.role === 'supervisor' && !profile?.portal_admin ? 'supervisor' : 'admin'

  // The sidebar width the person chose with the Collapse / Expand button, so
  // the page arrives in that shape instead of jumping after it loads.
  const sidebarMode = parseSidebarMode((await cookies()).get(SIDEBAR_COOKIE)?.value)

  return (
    <AppShell
      pendingOvertimeCount={count ?? 0}
      unreadMessages={unreadMessages ?? 0}
      pendingLeaveCount={pendingLeave ?? 0}
      userName={profile?.name ?? (role === 'supervisor' ? 'Supervisor' : 'Admin')}
      userEmail={user?.email ?? ''}
      role={role}
      sidebarMode={sidebarMode}
    >
      {children}
    </AppShell>
  )
}
