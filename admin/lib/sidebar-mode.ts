/**
 * How wide the sidebar is on a desktop screen.
 *   auto      — full width on wide screens, an icon rail below 1440 px, where
 *               the wide tables (Attendance, Projects) need the room
 *   collapsed — always the icon rail
 *   expanded  — always full width
 * The choice made with the Collapse / Expand button is kept in a cookie, which
 * the dashboard layout reads on the server so the page arrives already in that
 * shape. On a phone the sidebar is a drawer and always full width.
 *
 * This lives outside components/sidebar.tsx on purpose: that file is a client
 * component, and a server component that imports a plain value from a client
 * file gets a reference to it, not the value — the cookie was then never found.
 */
export type SidebarMode = 'auto' | 'collapsed' | 'expanded'

export const SIDEBAR_COOKIE = 'tv_sidebar'

/** The window widths at which `auto` shows the icon rail. Must match `.sb[data-mode="auto"]` in globals.css. */
export const SIDEBAR_AUTO_RAIL = '(min-width: 1024px) and (max-width: 1439.98px)'

export function parseSidebarMode(value: string | undefined | null): SidebarMode {
  return value === 'collapsed' || value === 'expanded' ? value : 'auto'
}
