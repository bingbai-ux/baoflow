import { type NextRequest } from 'next/server'
import { updateSession } from '@/lib/supabase/middleware'

export async function middleware(request: NextRequest) {
  return await updateSession(request)
}

export const config = {
  matcher: [
    /*
     * Match all request paths except for the ones starting with:
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     * - the two public Japanese font files preloaded by the app layout
     */
    '/((?!_next/static|_next/image|favicon.ico|fonts/MPLUS2-(?:UI|Variable)\\.woff2$|.*\\.(?:png|jpg|jpeg|gif|svg|ico|webp)$).*)',
  ],
}
