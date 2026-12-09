import type { Metadata, Viewport } from 'next'
import { Montserrat, Inter, Geist_Mono } from 'next/font/google'
import { LocalWorkspace } from '@/components/local-workspace'
import { Toaster } from '@/components/ui/sonner'
import './globals.css'

const montserrat = Montserrat({
  subsets: ['latin'],
  weight: ['400', '500', '600', '700', '800', '900'],
  variable: '--font-montserrat',
})

const inter = Inter({
  subsets: ['latin'],
  variable: '--font-inter',
})

const geistMono = Geist_Mono({
  subsets: ['latin'],
  variable: '--font-geist-mono',
})

export const metadata: Metadata = {
  title: 'SPITE — AI filmmaking workflows',
  description: 'Open-source node-based canvas for AI filmmaking workflows. Your keys. Your models. Your workflow.',
}

// Lock zoom so the canvas (and the mobile app) don't pinch/double-tap zoom the
// page out from under you — it's a tool, not a content page. Desktop browsers
// ignore user-scalable; this mainly tames mobile.
export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
}

// Suppress ResizeObserver errors (common with React Flow)
if (typeof window !== 'undefined') {
  const resizeObserverErr = window.onerror
  window.onerror = (msg, ...args) => {
    if (typeof msg === 'string' && msg.includes('ResizeObserver')) return true
    return resizeObserverErr ? resizeObserverErr(msg, ...args) : false
  }
}

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode
}>) {
  return (
    <html lang="en" className={`${montserrat.variable} ${inter.variable} ${geistMono.variable} bg-background`} suppressHydrationWarning>
      <body className="font-sans antialiased bg-background text-foreground min-h-screen" suppressHydrationWarning>
        <LocalWorkspace>
          {children}
        </LocalWorkspace>
        <Toaster theme="dark" position="bottom-right" />
      </body>
    </html>
  )
}
