import {serverReadFetch} from './read-transport'
import { createServerClient } from '@supabase/ssr'
import { NextResponse, type NextRequest } from 'next/server'
import type { CookieOptions } from '@supabase/ssr'
import { isPublicAuthPath } from '@/lib/utils/auth-routing'

type CookieToSet = {
  name: string
  value: string
  options?: CookieOptions
}

const ROLE_HOME:Record<string,string> = {
  client: '/portal',
  factory: '/factory',
  logistics: '/logistics',
}
const LOGIN_PATHS = ['/login', '/portal/login', '/factory/login', '/logistics/login']

// Never turn a failed read into a customer account, or redirect a write so
// that a browser may re-post it. No actor data or request URL in this body.
function accessProblem(request:NextRequest,session:NextResponse,temporary:boolean) {
  const status=temporary?503:403
  const heading=temporary?'利用権限を確認できませんでした':'利用権限が設定されていません'
  const message=temporary?'少し待ってから、もう一度お試しください。':'別のアカウントでログインするか、担当者にご連絡ください。'
  const page=request.method==='GET' && !request.nextUrl.pathname.startsWith('/api/') &&
    request.headers.get('accept')?.includes('text/html')
  const headers={'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'}
  const denied=page?new NextResponse(`<!doctype html><html lang="ja"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1"><title>${heading} | BAO Connect</title>
    <style>body{margin:0;font:1rem/1.7 system-ui;color:#222}main{max-width:31rem;margin:12vh auto;padding:1.5rem}h1{font-size:1.25rem}a{display:inline-block;padding:.6rem 0;margin-right:1rem;color:#195785;font-weight:600}</style>
    </head><body><main><strong>BAO Connect</strong><h1>${heading}</h1><p>${message}</p>
    ${temporary?'<a href="">もう一度確認する</a>':''}<a href="/login">ログイン画面へ</a></main></body></html>`,
    {status,headers:{...headers,'Content-Type':'text/html; charset=utf-8',
      'Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'"}})
    :NextResponse.json({error:heading,message},{status,headers})
  for(const cookie of session.cookies.getAll())denied.cookies.set(cookie)
  return denied
}

export async function updateSession(request: NextRequest) {
  let supabaseResponse = NextResponse.next({
    request,
  })

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      global:{fetch:serverReadFetch},
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet: CookieToSet[]) {
          cookiesToSet.forEach(({ name, value }) =>
            request.cookies.set(name, value)
          )
          supabaseResponse = NextResponse.next({
            request,
          })
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options)
          )
        },
      },
    }
  )

  const {
    data: { user }, error: authError,
  } = await supabase.auth.getUser()

  const pathname = request.nextUrl.pathname

  // 外部フォーム (トークン制の自己登録/RFQ回答) は認証不要 — トークン検証はページ側で行う
  // /account-invite はログイン前後どちらでも開ける (サインアップ→招待受け取り)
  if (isPublicAuthPath(pathname)) {
    return supabaseResponse
  }

  const loginPage = LOGIN_PATHS.includes(pathname)
  // The login form itself must still work for an unassigned account.
  if (authError && (authError.status === 0 || authError.status === 429 || (authError.status ?? 0) >= 500)) {
    return loginPage ? supabaseResponse : accessProblem(request,supabaseResponse,true)
  }
  if (!user && loginPage) return supabaseResponse

  // No user - redirect to the matching login
  if (!user) {
    if (pathname.startsWith('/portal')) {
      return NextResponse.redirect(new URL('/portal/login', request.url))
    }
    if (pathname.startsWith('/factory')) {
      return NextResponse.redirect(new URL('/factory/login', request.url))
    }
    if (pathname.startsWith('/logistics')) {
      const login = new URL('/logistics/login', request.url)
      // 配送担当は担当便へ戻す。転送先はアプリの決まった経路だけを組み立てる。
      if (pathname === '/logistics/shipments' || pathname.startsWith('/logistics/shipments/')) {
        login.searchParams.set('task','delivery')
        const order = pathname.split('/')[3]
        if (order && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(order)) login.searchParams.set('order',order)
      }
      return NextResponse.redirect(login)
    }
    return NextResponse.redirect(new URL('/login', request.url))
  }

  // Get user role
  const { data: profile, error, status } = await supabase
    .from('profiles')
    .select('role')
    .eq('id', user.id)
    .single()

  const role = profile?.role
  if (error || !['admin','sales','client','factory','logistics'].includes(role)) {
    const temporary=!!error && status!==406 && status!==401 && status!==403
    return loginPage ? supabaseResponse : accessProblem(request,supabaseResponse,temporary)
  }
  const externalHome = ROLE_HOME[role]
  if (loginPage) {
    const ownLogin = externalHome ? externalHome+'/login' : '/login'
    if (pathname !== ownLogin) return NextResponse.redirect(new URL(externalHome || '/',request.url))
    return supabaseResponse
  }

  // Portal routes - only for clients
  if (pathname.startsWith('/portal')) {
    if (role !== 'client') {
      return NextResponse.redirect(new URL(externalHome || '/', request.url))
    }
    return supabaseResponse
  }

  // Factory routes - only for factory users
  if (pathname.startsWith('/factory')) {
    if (role !== 'factory') {
      return NextResponse.redirect(new URL(externalHome || '/', request.url))
    }
    return supabaseResponse
  }

  // Logistics routes - only for logistics partners
  if (pathname.startsWith('/logistics')) {
    if (role !== 'logistics') {
      return NextResponse.redirect(new URL(externalHome || '/', request.url))
    }
    return supabaseResponse
  }

  // 印刷帳票 (在庫証明書・出荷指示書) - スタッフとロジ会社のみ
  if (pathname.startsWith('/print')) {
    if (role === 'admin' || role === 'sales' || role === 'logistics') {
      return supabaseResponse
    }
    return NextResponse.redirect(new URL(externalHome || '/login', request.url))
  }

  // Sales/Admin routes - not for external roles
  const salesRoutes = ['/', '/leads', '/deals', '/clients', '/factories', '/analytics', '/payments', '/settings', '/registry', '/inventory', '/smart-quote', '/shipments', '/master', '/archive', '/docs']
  const isSalesRoute = salesRoutes.some(route =>
    pathname === route || pathname.startsWith(`${route}/`)
  )

  if (isSalesRoute) {
    if (externalHome) {
      return NextResponse.redirect(new URL(externalHome, request.url))
    }
    if (role !== 'admin' && role !== 'sales') {
      return NextResponse.redirect(new URL('/login', request.url))
    }
  }

  return supabaseResponse
}
