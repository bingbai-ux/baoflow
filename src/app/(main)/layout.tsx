import { connection } from 'next/server'
import { Sidebar } from '@/components/sidebar'
import { TopBar } from '@/components/shell/top-bar'
import { UiProvider } from '@/components/ui/ui-store'
import { ToastHost } from '@/components/ui/toast-host'
import { CmdK } from '@/components/shell/cmdk'
import { NotifPopover } from '@/components/shell/notif-popover'
import { StaffContent } from '@/components/shell/staff-content'

export default async function MainLayout({ children }: { children: React.ReactNode }) {
  // This signed-in shell needs the request URL, including the current tab.
  // Public pages and API routes are outside this layout.
  await connection()
  return (
    <UiProvider mailReady={Boolean(process.env.RESEND_API_KEY && process.env.RFQ_MAIL_FROM)}>
      <a href="#main-content" className="sr-only focus:not-sr-only focus:absolute focus:z-[60] focus:bg-white focus:p-3">本文に移動する</a>
      <StaffContent>
        <TopBar />
        {/* The heading and navigation must hydrate with StaffContent. If
            delayed separately, an immediate link to a case can hydrate the
            previous menu with the new URL. Staff pages already render per request. */}
        <Sidebar />
        <main id="main-content" tabIndex={-1}>{children}</main>
      </StaffContent>
      <ToastHost />
      <CmdK />
      <NotifPopover />
    </UiProvider>
  )
}
