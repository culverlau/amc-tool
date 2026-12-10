"""Fetch AMC showtimes for followed theaters and publish per-theater JSON.

Demand-driven: only theaters with at least one follower in `user_theaters`
are fetched (there are ~550 AMC theaters total; fetching all of them would be
~50k API calls per run). Each theater's movies/screenings are written to
their own Storage object, `showtimes/theater-{id}.json`, so a client only
downloads the theaters its user actually follows.

  python3 scripts/fetch_showtimes.py                     # fetch followed theaters, upload
  python3 scripts/fetch_showtimes.py --theater-ids 2116,552   # override the theater list
  python3 scripts/fetch_showtimes.py --dry-run            # fetch + report, no upload
  python3 scripts/fetch_showtimes.py --save-local web/public  # also write files locally
"""

import argparse
import faulthandler
import json
import os
import re
import signal
import sys
import time
from datetime import date, datetime, timedelta, timezone


def _read_key_file(path):
    try:
        with open(path) as f:
            for line in f:
                line = line.strip()
                if line and ' ' not in line and not line.startswith('http') and len(line) >= 8:
                    return line
    except Exception:
        pass
    return ""


_REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# Resolve the key file relative to the repo, not the cwd, so scripts work the
# same whether invoked from the repo root or from scripts/.
API_KEY = os.environ.get("AMC_API_KEY") or _read_key_file(
    os.path.join(_REPO_ROOT, "amc_api.txt")
)
BASE = "https://api.amctheatres.com"
HEADERS = {"X-AMC-Vendor-Key": API_KEY}

STORAGE_BUCKET = "showtimes"

MAX_DAYS = 365
# Peeks are for a quick look while traveling, so only cover the coming week.
PEEK_DAYS = 7

# Consecutive failed days before a theater is given up on. A lone 403/5xx is
# just a warning; a long streak means the key is bad or we're being blocked.
MAX_CONSECUTIVE_FAILURES = 5

# Backstops so one misbehaving theater can't stall a run forever.
MAX_PAGES = 30
MAX_THEATER_SECONDS = 20 * 60


class TheaterFetchError(RuntimeError):
    """A theater's fetch was too broken to trust. Its Storage file is left
    untouched rather than overwritten with empty/partial data."""


def _parse_lang_from_attr_name(name):
    m = re.match(r'^(\w+)\s+(?:Spoken|Language)\b', name)
    return m.group(1) if m else None


def fetch_movie(movie_id):
    import requests
    t0 = time.monotonic()
    print(f'    GET movie {movie_id} ...', end=' ', flush=True)
    try:
        r = requests.get(f"{BASE}/v2/movies/{movie_id}", headers=HEADERS, timeout=(10, 15))
        print(f'{r.status_code} in {time.monotonic() - t0:.1f}s', flush=True)
        if r.status_code != 200:
            print(f'Warning: fetch_movie {movie_id} got HTTP {r.status_code}')
            return {}
        return r.json()
    except requests.Timeout:
        print(f'timed out after {time.monotonic() - t0:.1f}s', flush=True)
        print(f'Warning: fetch_movie {movie_id} timed out')
        return {}
    except Exception as e:
        print(f'Warning: fetch_movie {movie_id} failed: {e}')
        return {}


def fetch_showtimes(theater_id, date_str):
    import requests
    """Returns (showtimes, ok). ok is False when the day couldn't be fetched
    (as opposed to AMC genuinely having no showtimes, which is a 404/empty)."""
    showtimes = []
    seen_ids = set()
    page = 1
    while True:
        url = f"{BASE}/v2/theatres/{theater_id}/showtimes/{date_str}?pageSize=100&pageNumber={page}"
        t0 = time.monotonic()
        print(f'    GET showtimes {date_str} page {page} ...', end=' ', flush=True)
        try:
            resp = requests.get(url, headers=HEADERS, timeout=(10, 15))
            print(f'{resp.status_code} in {time.monotonic() - t0:.1f}s', flush=True)
        except requests.Timeout:
            print(f'timed out after {time.monotonic() - t0:.1f}s', flush=True)
            print(f'Warning: fetch_showtimes theater={theater_id} {date_str} timed out')
            return showtimes, False
        except Exception as e:
            print(f'failed after {time.monotonic() - t0:.1f}s', flush=True)
            print(f'Warning: fetch_showtimes theater={theater_id} {date_str} failed: {e}')
            return showtimes, False
        if resp.status_code == 404:
            break
        if resp.status_code != 200:
            print(f'Warning: fetch_showtimes theater={theater_id} {date_str} got HTTP {resp.status_code}')
            return showtimes, False
        data = resp.json()
        batch = data.get("_embedded", {}).get("showtimes", [])
        new = [s for s in batch if s.get("id") not in seen_ids]
        seen_ids.update(s.get("id") for s in new)
        showtimes.extend(new)
        if len(batch) < 100:
            break
        # A full page that adds nothing new means AMC is ignoring pageNumber
        # and re-serving the same page; looping on it would never terminate.
        if not new or page >= MAX_PAGES:
            print(f'Warning: fetch_showtimes theater={theater_id} {date_str} stopped paging at page {page} (new={len(new)})')
            break
        page += 1
    return showtimes, True


def get_format(showtime):
    codes = {a["code"].upper() for a in showtime.get("attributes", [])}
    # IMAX checked first — attribute codes catch IMAX 70mm where premiumFormat says "70mm"
    if "IMAX" in codes or "IMAX70MM" in codes:
        return "IMAX at AMC"
    premium = (showtime.get("premiumFormat") or "").strip()
    if premium:
        return premium
    if "DOLBY" in codes or "DOLBYATMOS" in codes:
        return "Dolby Cinema at AMC"
    if "LASERATAMC" in codes:
        return "Laser at AMC"
    if "SCREENX" in codes:
        return "ScreenX"
    if "70MM" in codes:
        return "70mm"
    if "4DX" in codes:
        return "4DX"
    return "Standard"


def has_open_caption(showtime):
    # OPENCAPTION = subtitles burned onto the screen for everyone. (CLOSEDCAPTION
    # is just "a caption device is available" and sits on most showtimes — noise.)
    codes = {a["code"].upper() for a in showtime.get("attributes", [])}
    return "OPENCAPTION" in codes


def detect_languages(showtime):
    langs = set()
    for a in showtime.get("attributes", []):
        lang = _parse_lang_from_attr_name(a.get("name", ""))
        if lang:
            langs.add(lang)
    return sorted(langs) if langs else ["English"]


def get_followed_theaters():
    """Theater id -> name, for every theater with >=1 follower."""
    import supabase_client as sb

    follows = sb.select_all("user_theaters", {"select": "amc_id"})
    ids = sorted({row["amc_id"] for row in follows})
    if not ids:
        return {}

    return lookup_theater_names(ids)


def lookup_theater_names(ids):
    """Theater id -> real name from the `theaters` table, falling back to a
    placeholder only for ids `sync_theaters.py` hasn't synced yet (e.g. a
    brand-new AMC location)."""
    import supabase_client as sb

    if not ids:
        return {}

    id_list = ",".join(str(i) for i in ids)
    theaters = sb.select("theaters", {"select": "amc_id,name", "amc_id": f"in.({id_list})"})
    names = {t["amc_id"]: t["name"] for t in theaters}
    return {i: names.get(i, f"AMC Theatre {i}") for i in ids}


def fetch_theater(theater_id, theater_name, movie_cache, max_days=None):
    """Fetch all upcoming showtimes for one theater. `movie_cache` is shared
    across theaters in this run so a movie playing at several followed
    theaters is only looked up once."""
    movies = {}
    today = date.today()
    days_checked = 0
    ok_days = 0
    consecutive_failures = 0
    started = time.monotonic()

    for offset in range(max_days or MAX_DAYS):
        if time.monotonic() - started > MAX_THEATER_SECONDS:
            raise TheaterFetchError(f"exceeded {MAX_THEATER_SECONDS}s budget at day {offset}")
        if offset % 30 == 0:
            print(f'  day {offset}, {int(time.monotonic() - started)}s elapsed', flush=True)
        d = today + timedelta(days=offset)
        date_str = d.strftime("%Y-%m-%d")
        days_checked = offset + 1

        showtimes, ok = fetch_showtimes(theater_id, date_str)
        time.sleep(0.1)

        if ok:
            ok_days += 1
            consecutive_failures = 0
        else:
            consecutive_failures += 1
            if consecutive_failures >= MAX_CONSECUTIVE_FAILURES:
                raise TheaterFetchError(
                    f"{consecutive_failures} consecutive failed days (through {date_str})"
                )

        # No early-exit on empty days: advance/fan-event sales for a single
        # far-out date (e.g. a tentpole release months away) can appear with
        # a long stretch of otherwise-empty days in between — bailing out
        # after a few empty days silently drops those. See MAX_DAYS above for
        # the actual backstop.
        if not showtimes:
            continue

        for s in showtimes:
            mid = s["movieId"]
            if not s.get("showDateTimeUtc"):
                print(f'Warning: showtime {s.get("id")} missing showDateTimeUtc, skipping')
                continue

            if mid not in movie_cache:
                movie_api = fetch_movie(mid)
                time.sleep(0.1)
                movie_cache[mid] = movie_api
            movie_api = movie_cache[mid]

            if mid not in movies:
                release_year = (movie_api.get("releaseDateUtc") or "")[:4] or None
                movies[mid] = {
                    "id": mid,
                    "name": s["movieName"],
                    "genre": s.get("genre", ""),
                    "mpaaRating": s.get("mpaaRating", ""),
                    "runTime": s.get("runTime", 0),
                    "releaseYear": release_year,
                    # Only an explicit False means non-A-List; None (lookup
                    # failed / field absent) is treated as eligible by the client.
                    "availableForAList": movie_api.get("availableForAList"),
                    "poster": (s.get("media") or {}).get("posterDynamic", ""),
                    "formats": set(),
                    "languages": set(),
                    "scores": {},
                    "screenings": [],
                }

            fmt = get_format(s)
            movies[mid]["formats"].add(fmt)
            for lang in detect_languages(s):
                movies[mid]["languages"].add(lang)

            # date_str is AMC's *business* day: a 12:30am show is returned by
            # the query for the previous calendar date, which is how we want it
            # grouped. "time" is local wall-clock for display. "startsAt" is
            # showDateTimeUtc — a true UTC instant, not showDateTimeLocal (which
            # has no offset attached) — so it stores correctly as a timestamptz
            # and sorts/compares correctly regardless of the theater's timezone.
            # This is also what becomes watchlist.starts_at.
            movies[mid]["screenings"].append({
                "showtimeId": s["id"],
                "theaterId": theater_id,
                "theaterName": theater_name,
                "date": date_str,
                "time": s["showDateTimeLocal"][11:16],
                "startsAt": s["showDateTimeUtc"],
                "format": fmt,
                "hasOC": has_open_caption(s),
                "isSoldOut": s.get("isSoldOut", False),
                "isAlmostSoldOut": s.get("isAlmostSoldOut", False),
                "purchaseUrl": s.get("purchaseUrl", ""),
                # layoutId is stable per physical auditorium (confirmed against
                # AMC's live API) — scripts/scrape_layouts.py uses it to cache a
                # room's seat-layout range once instead of per showtime.
                "auditorium": s.get("auditorium"),
                "layoutId": s.get("layoutId"),
            })

    if ok_days == 0:
        raise TheaterFetchError("no day could be fetched")

    for m in movies.values():
        m["formats"] = sorted(m["formats"])
        m["languages"] = sorted(m["languages"])

    movie_list = sorted(
        movies.values(),
        key=lambda m: min(s["date"] + s["time"] for s in m["screenings"])
    )

    return movie_list, days_checked


def run(theater_overrides=None, dry_run=False, save_local=None, peek=False):
    if theater_overrides:
        theaters = theater_overrides
    else:
        theaters = get_followed_theaters()

    if not theaters:
        print("No followed theaters — nothing to fetch.")
        return 0

    print(f"Fetching {len(theaters)} theater(s): {list(theaters.values())}")

    movie_cache = {}
    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    index = {}
    failed = []

    if save_local:
        os.makedirs(save_local, exist_ok=True)

    for theater_id, theater_name in theaters.items():
        print(f"\n{theater_name} ({theater_id})...")
        try:
            movie_list, days_checked = fetch_theater(theater_id, theater_name, movie_cache, PEEK_DAYS if peek else None)
        except TheaterFetchError as e:
            print(f"  Error: {e} — skipping upload, existing data left untouched")
            failed.append(theater_name)
            continue
        print(f"  {len(movie_list)} movies across {days_checked} days checked")

        output = {
            "lastUpdated": now,
            "theaters": {str(theater_id): theater_name},
            "movies": movie_list,
        }
        payload = json.dumps(output)
        # Peek files live under peek/ so they never look like a followed
        # theater's data; they're swept by sync_theaters.py.
        filename = f"theater-{theater_id}.json"
        storage_name = f"peek/{filename}" if peek else filename

        if save_local:
            with open(os.path.join(save_local, filename), "w") as f:
                f.write(payload)

        if not dry_run:
            import supabase_client as sb
            sb.storage_upload(STORAGE_BUCKET, storage_name, payload)
            if not peek:
                sb.update("theaters", {"amc_id": f"eq.{theater_id}"}, {"last_fetched_at": now})

        index[str(theater_id)] = {
            "name": theater_name,
            "lastUpdated": now,
            "movieCount": len(movie_list),
        }

    index_payload = json.dumps({"lastUpdated": now, "theaters": index})
    if save_local:
        with open(os.path.join(save_local, "index.json"), "w") as f:
            f.write(index_payload)
    # Skip the index when any theater failed so it doesn't drop their entries.
    if not dry_run and not failed and not peek:
        import supabase_client as sb
        sb.storage_upload(STORAGE_BUCKET, "index.json", index_payload)

    print(f"\nDone. {len(theaters) - len(failed)}/{len(theaters)} theater file(s) {'written locally' if save_local else ''}"
          f"{' and ' if save_local and not dry_run else ''}"
          f"{'uploaded to Storage' if not dry_run else ''}.")
    if failed:
        print(f"FAILED ({len(failed)}): {failed}")
        return 1
    return 0


def main():
    # Self-diagnosis for hangs: print every thread's stack if we've been
    # running 5 minutes (repeating), and on SIGTERM/SIGINT (what a cancelled or
    # timed-out Actions job sends), so a stall shows the exact line it's stuck on.
    faulthandler.dump_traceback_later(300, repeat=True)
    for sig in (signal.SIGTERM, signal.SIGINT):
        faulthandler.register(sig, all_threads=True, chain=True)

    ap = argparse.ArgumentParser()
    ap.add_argument("--theater-ids", help="comma-separated AMC theater ids, bypassing the Supabase follower query")
    ap.add_argument("--dry-run", action="store_true", help="fetch and report, skip Storage upload")
    ap.add_argument("--save-local", metavar="DIR", help="also write theater-{id}.json/index.json to DIR")
    ap.add_argument("--list-ids", action="store_true", help="print the followed theater ids as a JSON array and exit (used by the workflow to fan out one job per theater)")
    ap.add_argument("--peek", action="store_true", help="temporary fetch for a non-followed theater: upload to peek/, skip last_fetched_at and index.json (needs --theater-ids)")
    args = ap.parse_args()

    if args.list_ids:
        print(json.dumps(sorted(get_followed_theaters())))
        return 0

    if args.peek and not args.theater_ids:
        print("Error: --peek requires --theater-ids")
        return 1

    if not API_KEY:
        print("Error: no AMC API key (set AMC_API_KEY or provide amc_api.txt)")
        return 1

    overrides = None
    if args.theater_ids:
        ids = [int(x) for x in args.theater_ids.split(",") if x.strip()]
        overrides = lookup_theater_names(ids)

    return run(theater_overrides=overrides, dry_run=args.dry_run, save_local=args.save_local, peek=args.peek)


if __name__ == "__main__":
    sys.exit(main())
