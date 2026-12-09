export function VersionBadge({ className = '' }: { className?: string }) {
  const version = process.env.NEXT_PUBLIC_APP_VERSION || '0.0.0'
  const stamp = process.env.NEXT_PUBLIC_BUILD_STAMP || ''
  const sha = (process.env.NEXT_PUBLIC_COMMIT_SHA || 'dev').slice(0, 7)
  return (
    <span className={`flex flex-col items-end leading-tight ${className}`}>
      <span
        title={`v${version}${stamp ? ` · built ${stamp} UTC` : ''} · ${sha}`}
        className="select-none text-[10px] font-mono text-muted-foreground/40 hover:text-muted-foreground/70 transition-colors whitespace-nowrap"
      >
        v{version}
        {stamp && <span className="hidden sm:inline"> · {stamp}</span>}
      </span>
    </span>
  )
}
