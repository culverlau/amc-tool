import { useEffect, useState } from 'react'
import {
  listAllProfiles,
  updateUserStatus,
  updateUserSnipeCap,
  updateUserTheaterCap,
  deleteUser,
  getUserStats,
  getTheaterFollows,
  getAppSettings,
  updateAppSettings,
} from '@amc/shared'
import { supabase } from '../supabase'
import { ADMIN_EMAIL } from '../config'

const REPO = 'culverlau/amc-tool'
const WORKFLOWS = ['fetch-showtimes.yml', 'sniper.yml', 'sync-theaters.yml', 'refresh-rt.yml']

export default function Admin({ onClose }) {
  useEffect(() => {
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = '' }
  }, [])

  return (
    <div className="fixed inset-0 bg-gray-950 z-50 flex flex-col">
      <header className="flex items-center gap-4 px-5 py-4 border-b border-gray-800 flex-shrink-0">
        <button onClick={onClose} className="text-gray-400 hover:text-white flex items-center gap-1.5 text-sm transition-colors">
          ← Back
        </button>
        <h2 className="text-white font-semibold text-base flex-1">Admin</h2>
      </header>
      <div className="overflow-y-auto overscroll-contain flex-1 min-h-0">
        <div className="max-w-2xl mx-auto w-full p-4 space-y-6">
          <PipelineHealth />
          <AppSettingsSection />
          <UsersSection />
        </div>
      </div>
    </div>
  )
}

function PipelineHealth() {
  const [runs, setRuns] = useState(null)
  const [error, setError] = useState(false)

  useEffect(() => {
    Promise.all(
      WORKFLOWS.map((wf) =>
        fetch(`https://api.github.com/repos/${REPO}/actions/workflows/${wf}/runs?per_page=1`)
          .then((r) => r.json())
          .then((d) => ({ wf, run: d.workflow_runs?.[0] || null }))
          .catch(() => ({ wf, run: null }))
      )
    )
      .then(setRuns)
      .catch(() => setError(true))
  }, [])

  return (
    <section>
      <h3 className="text-xs text-gray-500 uppercase tracking-wider mb-3">Pipeline health</h3>
      {error && <p className="text-red-400 text-sm">Could not load workflow status.</p>}
      {!error && runs === null && <p className="text-gray-600 text-sm">Loading...</p>}
      {runs && (
        <div className="space-y-2">
          {runs.map(({ wf, run }) => {
            const ok = run?.conclusion === 'success'
            const bad = run && run.conclusion && run.conclusion !== 'success'
            return (
              <a
                key={wf}
                href={run?.html_url || `https://github.com/${REPO}/actions/workflows/${wf}`}
                target="_blank"
                rel="noreferrer"
                className="flex items-center justify-between gap-3 bg-gray-900 border border-gray-800 rounded-xl p-3 hover:border-gray-700 transition-colors"
              >
                <span className="text-gray-200 text-sm font-mono">{wf}</span>
                <span className={`text-xs font-medium px-2 py-1 rounded-lg ${
                  ok ? 'text-green-400' : bad ? 'text-red-400' : 'text-gray-500'
                }`}>
                  {run ? (run.conclusion || run.status) : 'no runs'}
                </span>
              </a>
            )
          })}
        </div>
      )}
    </section>
  )
}

function AppSettingsSection() {
  const [settings, setSettings] = useState(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    getAppSettings(supabase).then(setSettings).catch(() => setSettings(null))
  }, [])

  async function save() {
    setSaving(true)
    try {
      const updated = await updateAppSettings(supabase, {
        max_active_users: Number(settings.max_active_users),
        default_snipe_cap: Number(settings.default_snipe_cap),
        default_theater_cap: Number(settings.default_theater_cap),
      })
      setSettings(updated)
    } catch (e) {
      console.error('[admin] save app settings failed', e)
    } finally {
      setSaving(false)
    }
  }

  if (!settings) return null

  return (
    <section>
      <h3 className="text-xs text-gray-500 uppercase tracking-wider mb-3">App settings</h3>
      <div className="bg-gray-900 border border-gray-800 rounded-xl p-4 space-y-3">
        <label className="flex items-center justify-between gap-3">
          <span className="text-gray-400 text-sm">Max active users</span>
          <input
            type="number" min={0} value={settings.max_active_users}
            onChange={(e) => setSettings((s) => ({ ...s, max_active_users: e.target.value }))}
            className="w-24 bg-gray-800 text-white text-center rounded-lg px-2 py-1.5 text-sm font-mono border border-gray-700 focus:border-gray-500 focus:outline-none"
          />
        </label>
        <label className="flex items-center justify-between gap-3">
          <span className="text-gray-400 text-sm">Default theater cap</span>
          <input
            type="number" min={0} value={settings.default_theater_cap}
            onChange={(e) => setSettings((s) => ({ ...s, default_theater_cap: e.target.value }))}
            className="w-24 bg-gray-800 text-white text-center rounded-lg px-2 py-1.5 text-sm font-mono border border-gray-700 focus:border-gray-500 focus:outline-none"
          />
        </label>
        <label className="flex items-center justify-between gap-3">
          <span className="text-gray-400 text-sm">Default snipe cap</span>
          <input
            type="number" min={0} value={settings.default_snipe_cap}
            onChange={(e) => setSettings((s) => ({ ...s, default_snipe_cap: e.target.value }))}
            className="w-24 bg-gray-800 text-white text-center rounded-lg px-2 py-1.5 text-sm font-mono border border-gray-700 focus:border-gray-500 focus:outline-none"
          />
        </label>
        <button
          onClick={save}
          disabled={saving}
          className="text-sm text-white bg-red-700 hover:bg-red-600 transition-colors font-medium px-4 py-2 rounded-lg disabled:opacity-50"
        >
          {saving ? 'Saving...' : 'Save'}
        </button>
      </div>
    </section>
  )
}

function UsersSection() {
  const [profiles, setProfiles] = useState(null)
  const [pending, setPending] = useState(null)
  const [stats, setStats] = useState({}) // user_id -> usage counts
  const [follows, setFollows] = useState([]) // one row per (user, theater) follow
  const [error, setError] = useState(null)

  function load() {
    listAllProfiles(supabase).then(setProfiles).catch(() => setProfiles([]))
    getUserStats(supabase)
      .then((rows) => setStats(Object.fromEntries(rows.map((r) => [r.user_id, r]))))
      .catch((e) => console.error('[admin] user stats failed', e))
    getTheaterFollows(supabase)
      .then(setFollows)
      .catch((e) => console.error('[admin] theater follows failed', e))
  }

  useEffect(load, [])

  async function promote(userId) {
    setPending(userId)
    try {
      await updateUserStatus(supabase, userId, 'active')
      load()
    } catch (e) {
      console.error('[admin] promote failed', e)
    } finally {
      setPending(null)
    }
  }

  async function changeSnipeCap(userId, value) {
    try {
      await updateUserSnipeCap(supabase, userId, Number(value))
      setProfiles((prev) => prev.map((p) => (p.id === userId ? { ...p, snipe_cap: Number(value) } : p)))
    } catch (e) {
      console.error('[admin] snipe cap update failed', e)
    }
  }

  async function changeTheaterCap(userId, value) {
    try {
      await updateUserTheaterCap(supabase, userId, Number(value))
      setProfiles((prev) => prev.map((p) => (p.id === userId ? { ...p, theater_cap: Number(value) } : p)))
    } catch (e) {
      console.error('[admin] theater cap update failed', e)
    }
  }

  async function remove(p) {
    if (!window.confirm(`Remove ${p.email}? This deletes their account, theaters, watchlist and alerts.`)) return
    setPending(p.id)
    setError(null)
    try {
      await deleteUser(supabase, p.id)
      load()
    } catch (e) {
      console.error('[admin] delete user failed', e)
      setError(`Could not remove ${p.email}: ${e.message}`)
    } finally {
      setPending(null)
    }
  }

  if (profiles === null) return <p className="text-gray-600 text-sm">Loading users...</p>

  const waitlisted = profiles.filter((p) => p.status === 'waitlisted')
  const weekAgo = Date.now() - 7 * 24 * 3600 * 1000
  const rows = Object.values(stats)
  const theatersByUser = {}
  const followersByTheater = {}
  for (const f of follows) {
    ;(theatersByUser[f.user_id] ||= []).push(f.name)
    const t = (followersByTheater[f.amc_id] ||= { name: f.name, city: f.city, state: f.state, count: 0 })
    t.count += 1
  }
  const theaterList = Object.values(followersByTheater).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
  const summary = [
    ['Users', profiles.length],
    ['Active', profiles.filter((p) => p.status === 'active').length],
    ['Waitlisted', waitlisted.length],
    ['New (7d)', profiles.filter((p) => new Date(p.created_at).getTime() > weekAgo).length],
    ['Theater follows', follows.length],
    ['Distinct theaters', new Set(follows.map((f) => f.amc_id)).size],
    ['Active snipes', rows.reduce((n, r) => n + Number(r.active_snipes), 0)],
    ['Alerts (30d)', rows.reduce((n, r) => n + Number(r.alerts_30d), 0)],
  ]

  return (
    <>
      <section>
        <h3 className="text-xs text-gray-500 uppercase tracking-wider mb-3">User stats</h3>
        <div className="grid grid-cols-3 sm:grid-cols-4 gap-2">
          {summary.map(([label, value]) => (
            <div key={label} className="bg-gray-900 border border-gray-800 rounded-xl p-3">
              <p className="text-white text-lg font-semibold font-mono">{value}</p>
              <p className="text-gray-500 text-xs">{label}</p>
            </div>
          ))}
        </div>
      </section>

      {error && <p className="text-red-400 text-sm">{error}</p>}

      {theaterList.length > 0 && (
        <section>
          <h3 className="text-xs text-gray-500 uppercase tracking-wider mb-3">Followed theaters ({theaterList.length})</h3>
          <div className="bg-gray-900 border border-gray-800 rounded-xl divide-y divide-gray-800">
            {theaterList.map((t) => (
              <div key={t.name} className="flex items-center justify-between gap-3 px-3 py-2">
                <p className="text-gray-300 text-sm truncate">{t.name} <span className="text-gray-600 text-xs">{t.city}, {t.state}</span></p>
                <span className="text-gray-500 text-xs font-mono flex-shrink-0">{t.count} {t.count === 1 ? 'follower' : 'followers'}</span>
              </div>
            ))}
          </div>
        </section>
      )}

      {waitlisted.length > 0 && (
        <section>
          <h3 className="text-xs text-gray-500 uppercase tracking-wider mb-3">Waitlist</h3>
          <div className="space-y-2">
            {waitlisted.map((p) => (
              <div key={p.id} className="flex items-center justify-between gap-3 bg-gray-900 border border-gray-800 rounded-xl p-3">
                <div className="min-w-0">
                  <p className="text-gray-200 text-sm truncate">{p.display_name || p.email}</p>
                  <p className="text-gray-600 text-xs">{p.email}</p>
                </div>
                <button
                  onClick={() => promote(p.id)}
                  disabled={pending === p.id}
                  className="text-xs text-white bg-red-700 hover:bg-red-600 transition-colors font-medium px-3 py-1.5 rounded-lg disabled:opacity-50 flex-shrink-0"
                >
                  {pending === p.id ? 'Promoting...' : 'Promote'}
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      <section>
        <h3 className="text-xs text-gray-500 uppercase tracking-wider mb-3">All users ({profiles.length})</h3>
        <div className="space-y-2">
          {profiles.map((p) => (
            <div key={p.id} className="bg-gray-900 border border-gray-800 rounded-xl p-3">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-gray-200 text-sm truncate">{p.display_name || p.email}</p>
                  <p className="text-gray-600 text-xs">{p.email} · {p.status} · joined {new Date(p.created_at).toLocaleDateString()}</p>
                  {theatersByUser[p.id] && (
                    <p className="text-gray-600 text-xs">{theatersByUser[p.id].join(', ')}</p>
                  )}
                  {stats[p.id] && (
                    <p className="text-gray-600 text-xs">
                      {stats[p.id].theaters} theaters · {stats[p.id].active_snipes} snipes · {stats[p.id].wishlist} wishlisted · {stats[p.id].alerts_30d} alerts (30d)
                      {stats[p.id].last_alert_at && ` · last ${new Date(stats[p.id].last_alert_at).toLocaleDateString()}`}
                    </p>
                  )}
                </div>
                <div className="flex items-center gap-3 flex-shrink-0">
                  <label className="flex items-center gap-1.5">
                    <span className="text-gray-600 text-xs">snipes</span>
                    <input
                      type="number" min={0} defaultValue={p.snipe_cap}
                      onBlur={(e) => changeSnipeCap(p.id, e.target.value)}
                      className="w-14 bg-gray-800 text-white text-center rounded-lg px-1.5 py-1 text-xs font-mono border border-gray-700 focus:border-gray-500 focus:outline-none"
                    />
                  </label>
                  <label className="flex items-center gap-1.5">
                    <span className="text-gray-600 text-xs">theaters</span>
                    <input
                      type="number" min={0} defaultValue={p.theater_cap}
                      onBlur={(e) => changeTheaterCap(p.id, e.target.value)}
                      className="w-14 bg-gray-800 text-white text-center rounded-lg px-1.5 py-1 text-xs font-mono border border-gray-700 focus:border-gray-500 focus:outline-none"
                    />
                  </label>
                  {p.email !== ADMIN_EMAIL && (
                    <button
                      onClick={() => remove(p)}
                      disabled={pending === p.id}
                      className="text-xs text-red-400 hover:text-red-300 transition-colors disabled:opacity-50"
                    >
                      Remove
                    </button>
                  )}
                </div>
              </div>
            </div>
          ))}
        </div>
      </section>
    </>
  )
}
