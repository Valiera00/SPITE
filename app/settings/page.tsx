'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { FAL_SESSION_KEY } from '@/lib/local-generation'
import { getConnectorAnimation, setConnectorAnimation, type ConnectorAnimation } from '@/lib/connector-animation'

export default function Settings() {
  const [key, setKey] = useState('')
  const [animation, setAnimation] = useState<ConnectorAnimation>('auto')
  const [status, setStatus] = useState('')
  const [usage, setUsage] = useState<number>()
  const [confirm, setConfirm] = useState('')

  useEffect(() => {
    setKey(sessionStorage.getItem(FAL_SESSION_KEY) || '')
    setAnimation(getConnectorAnimation())
    navigator.storage.estimate().then(({ usage }) => setUsage(usage)).catch(() => {})
  }, [])

  async function clearData() {
    const response = await fetch('/api/settings/clear-data', { method: 'DELETE' })
    if (!response.ok) {
      setStatus('Could not clear local data.')
      return
    }
    location.assign('/')
  }

  return (
    <main className="mx-auto max-w-2xl space-y-8 px-6 py-8">
      <Link href="/" className="text-sm text-muted-foreground hover:text-foreground">← Projects</Link>
      <h1 className="text-2xl font-semibold">Settings</h1>
      <form className="glass space-y-3 rounded-xl p-5" onSubmit={(event) => {
        event.preventDefault()
        if (key.trim()) sessionStorage.setItem(FAL_SESSION_KEY, key.trim())
        else sessionStorage.removeItem(FAL_SESSION_KEY)
        setStatus(key.trim() ? 'Model key saved for this tab.' : 'Model key removed.')
      }}>
        <label htmlFor="fal-key" className="block text-sm font-medium">fal API key</label>
        <p className="text-sm text-muted-foreground">Optional. Use a personal inference key in this tab. Generating sends your prompt and selected reference files to fal.</p>
        <input id="fal-key" type="password" autoComplete="off" value={key} onChange={(event) => setKey(event.target.value)} className="w-full rounded-md border border-border bg-background p-2" />
        <button type="submit" className="rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground">Save key</button>
      </form>
      <section className="glass space-y-3 rounded-xl p-5">
        <label htmlFor="connector-animation" className="block text-sm font-medium">Connector animation</label>
        <select id="connector-animation" value={animation} onChange={(event) => {
          const value = event.target.value as ConnectorAnimation
          setAnimation(value)
          setConnectorAnimation(value)
        }} className="rounded-md border border-border bg-background p-2 text-sm">
          <option value="auto">Automatic</option>
          <option value="on">On</option>
          <option value="off">Off</option>
        </select>
      </section>
      <section className="glass space-y-3 rounded-xl p-5">
        <h2 className="text-sm font-medium">Browser storage</h2>
        <p className="text-sm text-muted-foreground">Projects, canvases, and media live in this browser. {usage === undefined ? '' : `Site usage is about ${(usage / 1048576).toFixed(1)} MB.`}</p>
        <button className="rounded-md border border-border px-3 py-2 text-sm" onClick={async () => {
          const persistent = await navigator.storage.persist().catch(() => false)
          setStatus(persistent ? 'Browser granted persistent storage.' : 'Browser did not grant persistent storage.')
        }}>Keep local data</button>
        <form className="space-y-2" onSubmit={(event) => {
          event.preventDefault()
          if (confirm === 'DELETE LOCAL DATA') void clearData()
        }}>
          <label htmlFor="confirm-clear" className="block text-sm text-muted-foreground">Type DELETE LOCAL DATA to erase every local project and file.</label>
          <input id="confirm-clear" value={confirm} onChange={(event) => setConfirm(event.target.value)} className="rounded-md border border-border bg-background p-2 text-sm" />
          <button disabled={confirm !== 'DELETE LOCAL DATA'} className="ml-2 rounded-md border border-destructive px-3 py-2 text-sm text-destructive disabled:opacity-40">Erase data</button>
        </form>
      </section>
      <p role="status" className="text-sm text-muted-foreground">{status}</p>
    </main>
  )
}
