import { useState, useEffect, useLayoutEffect, useMemo } from 'react'
import FilterBar from './components/FilterBar'
import MovieCard from './components/MovieCard'
import StarDialog from './components/StarDialog'
import WatchlistPanel from './components/WatchlistPanel'
import WishlistPanel from './components/WishlistPanel'
import TheaterPicker from './components/TheaterPicker'
import Settings from './components/Settings'
import Onboarding from './components/Onboarding'
import Admin from './components/Admin'
import LegendModal from './components/Legend'
import InstallBanner from './components/InstallBanner'
import { SignInScreen, WaitlistScreen, LoadingScreen } from './components/AuthGate'
import { useAuth } from './useAuth'
import { supabase, SUPABASE_URL } from './supabase'
import { ADMIN_EMAIL } from './config'
import { addRecentPeek, removeRecentPeek } from './lib/pwa'
import {
  getFollowedTheaters,
  getWatchlist,
  addToWatchlist,
  removeFromWatchlist,
  getMovieScores,
  loadShowtimeData,
  loadPeekData,
  triggerShowtimeFetch,
  updateSeatZoneDefaults,
  getHiddenMovies,
  hideMovie,
  unhideMovie,
  unhideMovies,
  getSeatLayouts,
  getWishlist,
  followTheater,
  addToWishlist,
  removeFromWishlist,
} from '@amc/shared'

function Spinner() {
  return (
    <svg className="animate-spin w-5 h-5 mr-3" fill="none" viewBox="0 0 24 24">
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8z" />
    </svg>
  )
}

// A saved peek older than this is shown right away but refetched in the background,
// matching the 6h cron for followed theaters. sync_theaters.py sweeps files after 7 days.
const PEEK_REFRESH_MS = 6 * 60 * 60 * 1000

function hashToView(hash) {
  if (hash === '#watchlist') return 'watchlist'
  if (hash === '#wishlist') return 'wishlist'
  if (hash === '#theaters') return 'theaters'
  if (hash === '#settings') return 'settings'
  if (hash === '#admin') return 'admin'
  return 'main'
}

export default function App() {
  const { loading, session, profile, setProfile, signInWithGoogle, signOut } = useAuth()

  if (loading) return <LoadingScreen />
  if (!session) return <SignInScreen onSignIn={signInWithGoogle} />
  if (!profile) return <LoadingScreen />
  if (profile.status === 'waitlisted') return <WaitlistScreen onSignOut={signOut} />
  if (!profile.onboarded_at) return <Onboarding profile={profile} onDone={setProfile} />

  return <MainApp initialProfile={profile} onSignOut={signOut} onRestartOnboarding={setProfile} />
}

function MainApp({ initialProfile, onSignOut, onRestartOnboarding }) {
  const [profile, setProfile] = useState(initialProfile)
  const [followedTheaters, setFollowedTheaters] = useState(null) // null = still loading
  const [data, setData] = useState(null)
  const [dataStatus, setDataStatus] = useState('loading') // 'loading' | 'ok' | 'error'
  const [failedTheaters, setFailedTheaters] = useState([])
  const [watchlistItems, setWatchlistItems] = useState([])
  const [movieScores, setMovieScores] = useState(null)
  const [pendingShowtime, setPendingShowtime] = useState(null)
  const [view, setView] = useState(() => hashToView(window.location.hash))
  const [legendOpen, setLegendOpen] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [hiddenMovies, setHiddenMovies] = useState(new Set())
  const [seatLayouts, setSeatLayouts] = useState(new Map())
  const [wishlistItems, setWishlistItems] = useState([])

  // Keep view in sync with the URL hash (back/forward button, direct links)
  useEffect(() => {
    const sync = () => setView(hashToView(window.location.hash))
    window.addEventListener('hashchange', sync)
    return () => window.removeEventListener('hashchange', sync)
  }, [])

  function goTo(hash) {
    window.location.hash = hash
  }
  function closeOverlay() {
    // Strip the hash without leaving a bare "#" or a dangling history entry
    window.history.replaceState(null, '', window.location.pathname + window.location.search)
    setView('main')
  }

  useEffect(() => {
    getFollowedTheaters(supabase)
      .then(setFollowedTheaters)
      .catch((e) => { console.error('[theaters] load failed', e); setFollowedTheaters([]) })
  }, [])

  function reloadWatchlist() {
    return getWatchlist(supabase).then(setWatchlistItems).catch((e) => console.error('[watchlist] reload failed', e))
  }
  useEffect(() => { reloadWatchlist() }, [])

  useEffect(() => {
    getMovieScores(supabase).then(setMovieScores).catch(() => setMovieScores(new Map()))
  }, [])

  useEffect(() => {
    getHiddenMovies(supabase).then(setHiddenMovies).catch((e) => console.error('[hidden] load failed', e))
  }, [])

  function reloadWishlist() {
    return getWishlist(supabase).then((items) => {
      setWishlistItems(items)
      setPinnedIds(new Set(items.map((i) => i.movie_id)))
    }).catch((e) => console.error('[wishlist] load failed', e))
  }
  useEffect(() => { reloadWishlist() }, [])

  const wishlistSet = useMemo(() => new Set(wishlistItems.map((i) => i.movie_id)), [wishlistItems])

  // Which movies are pinned to the top of the list. Deliberately a snapshot of
  // wishlistSet rather than wishlistSet itself: re-sorting the instant you tap
  // ♥ would yank that card (and your scroll position) to the top. It catches up
  // on the next natural refresh — load, filter change, or switching views.
  const [pinnedIds, setPinnedIds] = useState(new Set())

  function handleToggleWishlist(movie) {
    const id = String(movie.id)
    if (wishlistSet.has(id)) {
      setWishlistItems((prev) => prev.filter((i) => i.movie_id !== id))
      removeFromWishlist(supabase, movie.id).catch((e) => {
        console.error('[wishlist] remove failed', e)
        reloadWishlist()
      })
    } else {
      setWishlistItems((prev) => [...prev, { movie_id: id, movie_name: movie.name, poster: movie.poster || null, added_at: new Date().toISOString() }])
      addToWishlist(supabase, movie).catch((e) => {
        console.error('[wishlist] add failed', e)
        reloadWishlist()
      })
    }
  }

  function handleRemoveFromWishlist(movieId) {
    setWishlistItems((prev) => prev.filter((i) => i.movie_id !== movieId))
    removeFromWishlist(supabase, movieId).catch((e) => {
      console.error('[wishlist] remove failed', e)
      reloadWishlist()
    })
  }

  // Close the wishlist and scroll to that movie's card in the main list
  function jumpToMovie(movieId) {
    closeOverlay()
    // A non-A-List movie has no card while the toggle is on A-List only
    const target = data?.movies.find((m) => String(m.id) === String(movieId))
    if (target?.availableForAList === false && filters.aList === 'only') {
      setFilters((f) => ({ ...f, aList: 'all' }))
    }
    requestAnimationFrame(() => {
      document.getElementById(`movie-${movieId}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    })
  }

  useEffect(() => {
    if (!followedTheaters?.length) return
    getSeatLayouts(supabase, followedTheaters.map((t) => t.amc_id))
      .then(setSeatLayouts)
      .catch((e) => console.error('[seat layouts] load failed', e))
  }, [followedTheaters])

  function handleToggleHide(movieId) {
    const id = String(movieId)
    const isHidden = hiddenMovies.has(id)
    setHiddenMovies((prev) => {
      const next = new Set(prev)
      isHidden ? next.delete(id) : next.add(id)
      return next
    })
    const call = isHidden ? unhideMovie(supabase, movieId) : hideMovie(supabase, movieId)
    call.catch((e) => {
      console.error('[hidden] toggle failed', e)
      getHiddenMovies(supabase).then(setHiddenMovies).catch(() => {})
    })
  }

  // Hidden movies split by whether they're in the loaded showtimes. Ones that
  // aren't can't be unhidden from a card, so the filter bar offers a bulk clear.
  const { hiddenShowingCount, staleHiddenIds } = useMemo(() => {
    const showing = new Set((data?.movies || []).map((m) => String(m.id)))
    const stale = [...hiddenMovies].filter((id) => !showing.has(id))
    return { hiddenShowingCount: hiddenMovies.size - stale.length, staleHiddenIds: stale }
  }, [data, hiddenMovies])

  function handleClearStaleHidden() {
    const ids = staleHiddenIds
    setHiddenMovies((prev) => new Set([...prev].filter((id) => !ids.includes(id))))
    unhideMovies(supabase, ids).catch((e) => {
      console.error('[hidden] clear failed', e)
      getHiddenMovies(supabase).then(setHiddenMovies).catch(() => {})
    })
  }

  // Reload showtime data whenever the set of followed theaters changes
  useEffect(() => {
    if (followedTheaters === null) return
    if (followedTheaters.length === 0) {
      setData({ lastUpdated: null, theaters: {}, movies: [] })
      setDataStatus('ok')
      return
    }
    setDataStatus('loading')
    loadShowtimeData(SUPABASE_URL, followedTheaters.map((t) => t.amc_id))
      .then(({ data: merged, failed }) => {
        setData(merged)
        setFailedTheaters(failed)
        setDataStatus('ok')
      })
      .catch((e) => { console.error('[data] load failed', e); setDataStatus('error') })
  }, [followedTheaters])

  const watchlistSet = useMemo(
    () => new Set(watchlistItems.map((i) => String(i.showtime_id))),
    [watchlistItems]
  )

  function handleToggleStar(showtime) {
    const id = String(showtime.showtimeId)
    if (watchlistSet.has(id)) {
      setWatchlistItems((prev) => prev.filter((i) => String(i.showtime_id) !== id))
      removeFromWatchlist(supabase, showtime.showtimeId).catch((e) => {
        console.error('[watchlist] remove failed', e)
        reloadWatchlist()
      })
    } else {
      setPendingShowtime(showtime)
    }
  }

  // Throws on failure (e.g. snipe cap reached) — StarDialog shows the error
  // and keeps itself open rather than this function swallowing it.
  async function confirmStar(zone) {
    const s = pendingShowtime
    const added = await addToWatchlist(supabase, s, zone)
    setWatchlistItems((prev) => [...prev, { ...added, availableSeats: null, soldOut: null, scrapedAt: null }])

    // Whatever zone they just confirmed becomes the new default for next
    // time — best-effort, shouldn't block the star itself if it fails.
    const zoneChanged = zone.row_min !== profile.row_min || zone.row_max !== profile.row_max
      || zone.seat_min !== profile.seat_min || zone.seat_max !== profile.seat_max
    if (zoneChanged) {
      updateSeatZoneDefaults(supabase, zone).then(setProfile).catch((e) => {
        console.error('[watchlist] save zone as new default failed', e)
      })
    }
    setPendingShowtime(null)
  }

  function handleRemoveFromWatchlist(showtimeId) {
    setWatchlistItems((prev) => prev.filter((i) => i.showtime_id !== showtimeId))
    removeFromWatchlist(supabase, showtimeId).catch((e) => {
      console.error('[watchlist] remove failed', e)
      reloadWatchlist()
    })
  }

  const defaultFilters = { theaters: [], formats: [], languages: [], search: '', showHidden: false, aList: 'only', date: '' }
  const [filters, setFilters] = useState(defaultFilters)

  // Temporary look at a theater the user doesn't follow. In-memory only: it's
  // never written to user_theaters and clears on refresh.
  // { theater, since, data, status: 'loading' | 'ok' | 'error' | 'timeout', refreshing }
  // `refreshing`: stale saved data is on screen while a newer fetch is in flight.
  const [peek, setPeek] = useState(null)
  const peekAmcId = peek?.theater.amc_id

  async function startPeek(theater) {
    addRecentPeek(theater)
    closeOverlay()
    setFilters(defaultFilters)
    // Any saved peek (e.g. checking back during a trip) is shown immediately
    const saved = await loadPeekData(SUPABASE_URL, theater.amc_id)
    const fresh = saved?.lastUpdated && Date.now() - new Date(saved.lastUpdated).getTime() < PEEK_REFRESH_MS
    if (fresh) {
      setPeek({ theater, data: saved, status: 'ok', refreshing: false })
      return
    }
    // Backdated a minute so clock skew vs. the GitHub runner can't hide the new file
    const since = new Date(Date.now() - 60 * 1000).toISOString()
    setPeek(saved
      ? { theater, since, data: saved, status: 'ok', refreshing: true }
      : { theater, since, data: null, status: 'loading', refreshing: false })
    triggerShowtimeFetch(supabase, theater.amc_id, { peek: true }).catch((e) => {
      console.error('[peek] fetch trigger failed', e)
      // With stale data on screen a failed refresh just keeps showing it
      setPeek((p) => (p?.theater.amc_id === theater.amc_id
        ? (p.data ? { ...p, refreshing: false } : { ...p, status: 'error' })
        : p))
    })
  }

  function closePeek() {
    setPeek(null)
    setFilters(defaultFilters)
  }

  async function followPeeked() {
    const theater = peek.theater
    try {
      await followTheater(supabase, theater.amc_id)
    } catch (e) {
      console.error('[theaters] follow failed', e)
      window.alert(e.message?.includes('theater limit') ? e.message : 'Could not follow theater. Try again.')
      return
    }
    removeRecentPeek(theater.amc_id)
    setFollowedTheaters((prev) => [...(prev || []), theater])
    triggerShowtimeFetch(supabase, theater.amc_id).catch((e) => console.error('[theaters] fetch trigger failed', e))
    closePeek()
  }

  // Poll Storage until the dispatched peek fetch lands (~1-2 min), then give up
  const peekPolling = peek?.status === 'loading' || peek?.refreshing === true
  useEffect(() => {
    if (!peekPolling) return
    const { since } = peek
    let cancelled = false
    let tries = 0
    const poll = async () => {
      const loaded = await loadPeekData(SUPABASE_URL, peekAmcId, since)
      if (cancelled) return
      if (loaded) {
        setPeek((p) => (p?.theater.amc_id === peekAmcId ? { ...p, data: loaded, status: 'ok', refreshing: false } : p))
      } else if (++tries >= 40) {
        setPeek((p) => (p?.theater.amc_id === peekAmcId
          ? (p.data ? { ...p, refreshing: false } : { ...p, status: 'timeout' })
          : p))
      }
    }
    poll()
    const timer = setInterval(poll, 5000)
    return () => { cancelled = true; clearInterval(timer) }
  }, [peekPolling, peekAmcId]) // eslint-disable-line react-hooks/exhaustive-deps

  // What the list renders: the peeked theater when peeking, else followed theaters
  const peeking = peek !== null
  const viewData = peek ? peek.data : data
  const viewStatus = peek ? (peek.status === 'ok' ? 'ok' : peek.status) : dataStatus

  // Only an explicit false is non-A-List; missing flag (older files) counts as A-List
  const aListMovies = useMemo(() => {
    if (!viewData) return []
    if (filters.aList === 'all') return viewData.movies
    const wantNon = filters.aList === 'non'
    return viewData.movies.filter((m) => (m.availableForAList === false) === wantNon)
  }, [viewData, filters.aList])

  const allFormats = useMemo(
    () => [...new Set(aListMovies.flatMap((m) => m.formats))].sort(),
    [aListMovies]
  )
  const allDates = useMemo(
    () => [...new Set(aListMovies.flatMap((m) => m.screenings.map((s) => s.date)))].sort(),
    [aListMovies]
  )
  const allLanguages = useMemo(
    () => [...new Set(aListMovies.flatMap((m) => m.languages))].sort(),
    [aListMovies]
  )

  const filteredMovies = useMemo(() => {
    if (!viewData) return []
    const matching = aListMovies.filter((movie) => {
      if (!filters.showHidden && hiddenMovies.has(String(movie.id))) return false
      if (filters.search) {
        const q = filters.search.toLowerCase()
        if (!movie.name.toLowerCase().includes(q)) return false
      }
      if (filters.languages.length > 0) {
        if (!filters.languages.some((l) => movie.languages.includes(l))) return false
      }
      // Theater + format filtering happens inside MovieCard (it returns null if empty)
      return true
    })
    // Wishlisted movies pinned first; Array.sort is stable, so order within each group is kept
    return matching.sort((a, b) => pinnedIds.has(String(b.id)) - pinnedIds.has(String(a.id)))
  }, [viewData, aListMovies, filters, hiddenMovies, pinnedIds])

  // Layout effect so the re-sort lands before paint (and before jumpToMovie's
  // scroll) when returning from the Wishlist panel. wishlistSet intentionally
  // isn't a dependency — see pinnedIds above.
  useLayoutEffect(() => { setPinnedIds(wishlistSet) }, [data, filters, view]) // eslint-disable-line react-hooks/exhaustive-deps

  function formatUpdated(iso) {
    if (!iso) return null
    return new Date(iso).toLocaleDateString('en-US', {
      month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
    })
  }

  const hasTheaters = (followedTheaters?.length ?? 0) > 0

  const secondaryNav = [
    { label: 'Key', title: 'What the icons mean', onClick: () => setLegendOpen(true) },
    { label: 'Theaters', onClick: () => goTo('theaters') },
    { label: 'Settings', onClick: () => goTo('settings') },
    ...(profile.email === ADMIN_EMAIL ? [{ label: 'Admin', onClick: () => goTo('admin') }] : []),
  ]

  return (
    <div className="min-h-screen bg-gray-950">
      {/* Header */}
      <header className="px-4 pt-6 pb-4 max-w-5xl mx-auto">
        <div className="flex items-start sm:items-end justify-between gap-3">
          <div className="min-w-0">
            <h1 className="text-2xl font-bold text-white tracking-tight">NYC Showtimes</h1>
            <p className="text-sm text-gray-500 mt-0.5">
              {peeking
                ? `Peeking: ${peek.theater.name.replace(/^AMC /, '')}`
                : followedTheaters === null
                ? ' '
                : hasTheaters
                  ? followedTheaters.map((t) => t.name.replace(/^AMC /, '')).join(' · ')
                  : 'Follow a theater to get started'}
            </p>
            {viewData?.lastUpdated && (
              <p className="sm:hidden text-xs text-gray-600 mt-0.5">
                Updated {formatUpdated(viewData.lastUpdated)}
              </p>
            )}
          </div>
          <div className="flex flex-col items-end gap-2 flex-shrink-0">
            {viewData?.lastUpdated && (
              <p className="hidden sm:block text-xs text-gray-600">
                Updated {formatUpdated(viewData.lastUpdated)}
              </p>
            )}
            <div className="flex items-center gap-1">
              {/* Secondary links: inline on desktop, behind a menu on mobile */}
              <div className="hidden sm:flex items-center gap-1">
                {secondaryNav.map((item) => (
                  <button
                    key={item.label}
                    onClick={item.onClick}
                    title={item.title}
                    className="text-sm px-3 py-1.5 rounded-lg text-gray-500 hover:text-gray-300 hover:bg-gray-800 transition-colors"
                  >
                    {item.label}
                  </button>
                ))}
              </div>
              <button
                onClick={() => goTo('wishlist')}
                title="Wishlist"
                className={`flex items-center gap-1.5 text-sm h-8 px-2.5 sm:px-3 rounded-lg transition-colors ${
                  wishlistItems.length > 0
                    ? 'bg-pink-500/10 text-pink-400 hover:bg-pink-500/20'
                    : 'text-gray-500 hover:text-gray-300 hover:bg-gray-800'
                }`}
              >
                <span>♥</span>
                <span className="hidden sm:inline">Wishlist</span>
                {wishlistItems.length > 0 && (
                  <span className="bg-pink-500/20 text-pink-400 text-xs font-medium px-1.5 py-0.5 rounded-full">
                    {wishlistItems.length}
                  </span>
                )}
              </button>
              <button
                onClick={() => goTo('watchlist')}
                title="Watchlist"
                className={`flex items-center gap-1.5 text-sm h-8 px-2.5 sm:px-3 rounded-lg transition-colors ${
                  watchlistItems.length > 0
                    ? 'bg-yellow-500/10 text-yellow-400 hover:bg-yellow-500/20'
                    : 'text-gray-500 hover:text-gray-300 hover:bg-gray-800'
                }`}
              >
                <span>★</span>
                <span className="hidden sm:inline">Watchlist</span>
                {watchlistItems.length > 0 && (
                  <span className="bg-yellow-500/20 text-yellow-400 text-xs font-medium px-1.5 py-0.5 rounded-full">
                    {watchlistItems.length}
                  </span>
                )}
              </button>
              <div className="relative sm:hidden">
                <button
                  onClick={() => setMenuOpen((o) => !o)}
                  aria-label="Menu"
                  aria-expanded={menuOpen}
                  className={`flex items-center justify-center h-8 w-8 rounded-lg transition-colors ${
                    menuOpen ? 'bg-gray-800 text-gray-200' : 'text-gray-500 hover:text-gray-300 hover:bg-gray-800'
                  }`}
                >
                  <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeWidth={2} d="M4 6h16M4 12h16M4 18h16" />
                  </svg>
                </button>
                {menuOpen && (
                  <>
                    <div className="fixed inset-0 z-[45]" onClick={() => setMenuOpen(false)} />
                    <div className="absolute right-0 mt-2 w-40 z-50 bg-gray-900 border border-gray-700 rounded-xl shadow-2xl py-1">
                      {secondaryNav.map((item) => (
                        <button
                          key={item.label}
                          onClick={() => { setMenuOpen(false); item.onClick() }}
                          className="block w-full text-left text-sm px-4 py-2.5 text-gray-300 hover:bg-gray-800 transition-colors"
                        >
                          {item.label}
                        </button>
                      ))}
                    </div>
                  </>
                )}
              </div>
            </div>
          </div>
        </div>
      </header>

      {/* Filter bar */}
      {peeking && (
        <div className="bg-blue-950/60 border-b border-blue-900 px-4 py-2.5">
          <div className="max-w-5xl mx-auto flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
            <span className="text-blue-200 flex-1 min-w-[200px]">
              Peeking at <strong>{peek.theater.name}</strong> — not in your theaters
              {peek.refreshing && <span className="text-blue-300/70"> · Refreshing showtimes…</span>}
            </span>
            <button
              onClick={followPeeked}
              className="text-white bg-red-700 hover:bg-red-600 transition-colors font-medium px-3 py-1.5 rounded-lg"
            >
              Follow
            </button>
            <button
              onClick={closePeek}
              className="text-blue-200 hover:text-white bg-blue-900/60 hover:bg-blue-900 transition-colors px-3 py-1.5 rounded-lg"
            >
              Close
            </button>
          </div>
        </div>
      )}

      {viewStatus === 'ok' && viewData && (hasTheaters || peeking) && (
        <FilterBar
          theaters={viewData.theaters}
          formats={allFormats}
          languages={allLanguages}
          dates={allDates}
          filters={filters}
          onChange={setFilters}
          hiddenCount={hiddenShowingCount}
          // A not-yet-fetched theater's movies would look "not showing", so
          // don't offer to clear until every followed theater has loaded.
          staleHiddenCount={!peeking && failedTheaters.length === 0 ? staleHiddenIds.length : 0}
          onClearStaleHidden={handleClearStaleHidden}
        />
      )}

      {/* Main content */}
      <InstallBanner />

      <main className="max-w-5xl mx-auto px-4 py-6">
        {followedTheaters === null && (
          <div className="flex items-center justify-center py-24 text-gray-500">
            <Spinner />
          </div>
        )}

        {!peeking && followedTheaters !== null && !hasTheaters && (
          <div className="text-center py-24">
            <p className="text-gray-400 text-lg">No theaters followed yet.</p>
            <button
              onClick={() => goTo('theaters')}
              className="mt-4 text-sm text-white bg-red-700 hover:bg-red-600 transition-colors font-medium px-4 py-2 rounded-lg"
            >
              Follow a theater
            </button>
          </div>
        )}

        {peeking && viewStatus === 'loading' && (
          <div className="flex flex-col items-center justify-center py-24 text-gray-500 text-center">
            <div className="flex items-center"><Spinner />Fetching showtimes for {peek.theater.name}...</div>
            <p className="text-gray-600 text-sm mt-2">This usually takes a minute or two.</p>
          </div>
        )}

        {peeking && (viewStatus === 'error' || viewStatus === 'timeout') && (
          <div className="text-center py-24">
            <p className="text-gray-400 text-lg">Couldn't load showtimes for this theater.</p>
            <p className="text-gray-600 text-sm mt-2">
              {viewStatus === 'timeout' ? 'The fetch is taking longer than expected.' : 'The fetch request failed.'} Try again in a bit.
            </p>
            <button
              onClick={() => startPeek(peek.theater)}
              className="mt-4 text-sm text-white bg-gray-800 hover:bg-gray-700 transition-colors px-4 py-2 rounded-lg"
            >
              Retry
            </button>
          </div>
        )}

        {!peeking && hasTheaters && dataStatus === 'loading' && (
          <div className="flex items-center justify-center py-24 text-gray-500">
            <Spinner />
            Loading screenings...
          </div>
        )}

        {!peeking && hasTheaters && dataStatus === 'error' && (
          <div className="text-center py-24">
            <p className="text-gray-400 text-lg">Showtimes not loaded yet.</p>
            <p className="text-gray-600 text-sm mt-2">Try reloading in a few minutes.</p>
          </div>
        )}

        {!peeking && hasTheaters && dataStatus === 'ok' && failedTheaters.length > 0 && (
          <p className="text-center text-xs text-gray-600 mb-4">
            Still fetching {failedTheaters.length} newly-followed theater — check back within a few hours.
          </p>
        )}

        {(hasTheaters || peeking) && viewStatus === 'ok' && filteredMovies.length === 0 && (
          <div className="text-center py-24 text-gray-500">
            No movies match your filters.
          </div>
        )}

        {(hasTheaters || peeking) && viewStatus === 'ok' && (
          <div className="space-y-3">
            {filteredMovies.map((movie) => {
              const live = movieScores?.get(String(movie.id))
              const merged = live
                ? { ...movie, scores: { ...movie.scores, ...live } }
                : movie
              return (
                <div key={movie.id} id={`movie-${movie.id}`} className="scroll-mt-36 empty:hidden">
                <MovieCard
                  movie={merged}
                  filters={filters}
                  watchlist={watchlistSet}
                  onToggleStar={handleToggleStar}
                  theaterNames={viewData.theaters}
                  hidden={hiddenMovies.has(String(movie.id))}
                  onToggleHide={handleToggleHide}
                  wishlisted={wishlistSet.has(String(movie.id))}
                  onToggleWishlist={handleToggleWishlist}
                />
                </div>
              )
            })}
          </div>
        )}

        {(hasTheaters || peeking) && viewStatus === 'ok' && (
          <p className="text-center text-xs text-gray-700 mt-8 pb-4">
            {aListMovies.length} movies
          </p>
        )}
      </main>

      {pendingShowtime && (
        <StarDialog
          showtime={pendingShowtime}
          defaultZone={profile}
          seatLayouts={seatLayouts}
          onConfirm={confirmStar}
          onCancel={() => setPendingShowtime(null)}
        />
      )}

      {view === 'watchlist' && (
        <WatchlistPanel
          items={watchlistItems}
          theaterNames={data?.theaters || {}}
          onRemove={handleRemoveFromWatchlist}
          onClose={closeOverlay}
        />
      )}

      {view === 'wishlist' && (
        <WishlistPanel
          items={wishlistItems}
          movies={data?.movies || []}
          onRemove={handleRemoveFromWishlist}
          onSelect={jumpToMovie}
          onClose={closeOverlay}
        />
      )}

      {view === 'theaters' && (
        <TheaterPicker
          followed={followedTheaters || []}
          onFollowedChange={setFollowedTheaters}
          onPeek={startPeek}
          onClose={closeOverlay}
        />
      )}

      {view === 'settings' && (
        <Settings
          profile={profile}
          onProfileChange={setProfile}
          onClose={closeOverlay}
          onSignOut={onSignOut}
          onRestartOnboarding={onRestartOnboarding}
        />
      )}

      {view === 'admin' && profile.email === ADMIN_EMAIL && (
        <Admin onClose={closeOverlay} />
      )}

      {legendOpen && <LegendModal onClose={() => setLegendOpen(false)} />}
    </div>
  )
}
