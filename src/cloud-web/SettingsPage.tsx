import { useState } from 'react'
import { KeyRound, X } from 'lucide-react'
import type { Role } from '../cloud.ts'
import { CloudRetention } from '../CloudRetention.tsx'
import type { CloudApiFn } from './api.ts'

export function SettingsPage({
  api,
  guard,
  role,
  email,
}: {
  api: CloudApiFn
  guard: (fn: () => Promise<void>) => Promise<void>
  role: Role
  email: string | null
}) {
  const [current, setCurrent] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPw, setConfirmPw] = useState('')
  const [error, setError] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)

  async function changePassword(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    setNote('')
    if (password !== confirmPw) {
      setError('New passwords do not match')
      return
    }
    setBusy(true)
    try {
      await api('me/password', { current, password })
      setCurrent('')
      setPassword('')
      setConfirmPw('')
      setNote('Password updated successfully.')
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div>
      <div className="cw-page-header">
        <div>
          <h1>Settings &amp; Retention</h1>
          <p>Configure evidence retention, purge runs, and manage your account security.</p>
        </div>
      </div>

      <div className="cw-section">
        <div className="cw-section-head">
          <h2>Data retention &amp; run purging</h2>
        </div>
        <CloudRetention api={api} role={role} onPurged={() => {}} />
      </div>

      {email && (
        <div className="cw-section" style={{ maxWidth: 480 }}>
          <div className="cw-section-head">
            <h2>Change password</h2>
          </div>
          {error && <div className="cw-banner error">{error}</div>}
          {note && (
            <div className="cw-banner success">
              <span>{note}</span>
              <button type="button" onClick={() => setNote('')}>
                <X size={14} />
              </button>
            </div>
          )}
          <form onSubmit={changePassword} className="cw-card" style={{ padding: 18 }}>
            <div className="cw-field">
              <label>Current password</label>
              <input
                type="password"
                required
                autoComplete="current-password"
                value={current}
                onChange={(e) => setCurrent(e.target.value)}
              />
            </div>
            <div className="cw-field">
              <label>New password</label>
              <input
                type="password"
                required
                minLength={12}
                autoComplete="new-password"
                placeholder="At least 12 characters"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
            <div className="cw-field">
              <label>Confirm new password</label>
              <input
                type="password"
                required
                minLength={12}
                autoComplete="new-password"
                value={confirmPw}
                onChange={(e) => setConfirmPw(e.target.value)}
              />
            </div>
            <button className="primary" disabled={busy}>
              <KeyRound size={14} />
              {busy ? 'Updating…' : 'Update password'}
            </button>
          </form>
        </div>
      )}
    </div>
  )
}
