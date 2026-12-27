"""
Build the Sankaku tag-type dictionary bundled with the extension.

Downloads tags from sankakuapi.com ordered by post count (descending) until tags drop below
--min-posts, and writes data/sankaku-tag-types.json:
    {"version": "<build date>", "minPosts": N, "types": {"<type id>": ["tag_name", ...], ...}}
Tag names are lowercase Sankaku names (underscores). Type 0 (general) is kept so the
extension knows such tags without asking the API.
The `enable-new-tag-type: true` header makes the API return the detailed tag types
(fashion, anatomy, pose, ...) instead of the legacy 0 = general. No login is needed.

Pages are cached in tools/sankaku-tags/cache/<date>/ so an interrupted run resumes where it stopped
(same day, or pass --cache-tag). A run on another day downloads everything again; old cache folders
can be deleted.

Tag aliases (old / alternative names, mostly with few posts of their own) need a logged-in account:
set SANKAKU_TOKEN to the "Bearer ..." authorization header the site sends and pass --aliases.
Alias names are added with their own Sankaku type regardless of --min-posts.

Usage:
    python tools/sankaku-tags/build_tag_db.py [--min-posts 10] [--workers 3] [--aliases]
"""
import argparse
import json
import os
import sys
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor

API_URL = "https://sankakuapi.com/tags?lang=en&order=count&limit={limit}&page={page}"
ALIASES_URL = "https://sankakuapi.com/tag-aliases?lang=en&limit={limit}&page={page}"
HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
    "Accept": "application/vnd.sankaku.api+json;v=2",
    "api-version": "2",
    "enable-new-tag-type": "true",
}
PAGE_SIZE = 100
HERE = os.path.dirname(os.path.abspath(__file__))
CACHE_ROOT = os.path.join(HERE, "cache")
CACHE_DIR = None  # set in main()
OUT_PATH = os.path.join(HERE, "..", "..", "data", "sankaku-tag-types.json")

print_lock = threading.Lock()


def log(msg):
    with print_lock:
        print(msg, flush=True)


def fetch_page(page, retries=6):
    """Return [[name, type, post_count], ...] for one page (cached on disk)."""
    cache_path = os.path.join(CACHE_DIR, f"{page:06d}.json")
    if os.path.exists(cache_path):
        with open(cache_path, encoding="utf-8") as f:
            return json.load(f)
    delay = 5
    for attempt in range(1, retries + 1):
        try:
            req = urllib.request.Request(API_URL.format(limit=PAGE_SIZE, page=page), headers=HEADERS)
            with urllib.request.urlopen(req, timeout=90) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            if not isinstance(data, list):
                raise ValueError(f"unexpected response: {str(data)[:200]}")
            rows = [[t["tagName"], t["type"], t.get("post_count", 0)] for t in data if t.get("tagName")]
            tmp = cache_path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(rows, f, ensure_ascii=False)
            os.replace(tmp, cache_path)
            return rows
        except (urllib.error.URLError, TimeoutError, ValueError, ConnectionError) as e:
            code = getattr(e, "code", None)
            log(f"page {page}: attempt {attempt} failed ({code or e}), retry in {delay}s")
            time.sleep(delay)
            delay = min(delay * 2, 120)
    raise RuntimeError(f"page {page}: giving up after {retries} attempts")


def fetch_alias_page(page, retries=6):
    """Return [[name, type], ...] of all tags referenced by one alias page (cached on disk)."""
    cache_path = os.path.join(CACHE_DIR, "aliases", f"{page:05d}.json")
    if os.path.exists(cache_path):
        with open(cache_path, encoding="utf-8") as f:
            return json.load(f)
    headers = dict(HEADERS, Authorization=os.environ["SANKAKU_TOKEN"])
    delay = 5
    for attempt in range(1, retries + 1):
        try:
            req = urllib.request.Request(ALIASES_URL.format(limit=PAGE_SIZE, page=page), headers=headers)
            with urllib.request.urlopen(req, timeout=90) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            if not isinstance(data, dict) or "aliases" not in data:
                raise ValueError(f"unexpected response: {str(data)[:200]}")
            rows = [[t["tagName"], t["type"]] for t in data.get("tags") or [] if t.get("tagName")]
            if not data["aliases"]:
                rows = None  # past the last page
            tmp = cache_path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(rows, f, ensure_ascii=False)
            os.replace(tmp, cache_path)
            return rows
        except (urllib.error.URLError, TimeoutError, ValueError, ConnectionError) as e:
            code = getattr(e, "code", None)
            if code in (401, 403):
                raise RuntimeError("alias download needs a valid SANKAKU_TOKEN (login expired?)")
            log(f"alias page {page}: attempt {attempt} failed ({code or e}), retry in {delay}s")
            time.sleep(delay)
            delay = min(delay * 2, 120)
    raise RuntimeError(f"alias page {page}: giving up after {retries} attempts")


def download_aliases(workers):
    os.makedirs(os.path.join(CACHE_DIR, "aliases"), exist_ok=True)
    page = 1
    with ThreadPoolExecutor(max_workers=workers) as pool:
        while True:
            batch = list(range(page, page + workers * 4))
            results = list(pool.map(fetch_alias_page, batch))
            page = batch[-1] + 1
            log(f"alias pages {batch[0]}-{batch[-1]} done")
            if any(r is None for r in results):
                return


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--min-posts", type=int, default=10)
    ap.add_argument("--workers", type=int, default=3)
    ap.add_argument("--start-page", type=int, default=1)
    ap.add_argument("--max-pages", type=int, default=0, help="stop after this many pages (0 = no limit)")
    ap.add_argument("--aliases", action="store_true", help="also download tag aliases (needs SANKAKU_TOKEN)")
    ap.add_argument("--cache-tag", default=time.strftime("%Y-%m-%d"), help="cache folder name (default: today)")
    args = ap.parse_args()
    global CACHE_DIR
    CACHE_DIR = os.path.join(CACHE_ROOT, args.cache_tag)
    os.makedirs(CACHE_DIR, exist_ok=True)

    started = time.time()
    page = args.start_page
    done_pages = 0
    reached_end = False
    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        while not reached_end:
            batch = list(range(page, page + args.workers * 4))
            for p, rows in zip(batch, pool.map(fetch_page, batch)):
                done_pages += 1
                if not rows or rows[-1][2] < args.min_posts:
                    reached_end = True
            page = batch[-1] + 1
            last = rows[-1][2] if rows else 0
            rate = done_pages / max(time.time() - started, 1e-6)
            log(f"pages {batch[0]}-{batch[-1]} done, last post_count={last}, {rate:.2f} pages/s")
            if args.max_pages and done_pages >= args.max_pages:
                log("max pages reached")
                return

    if args.aliases:
        if not os.environ.get("SANKAKU_TOKEN"):
            log("--aliases needs the SANKAKU_TOKEN environment variable")
            return 1
        download_aliases(args.workers)

    # Merge cached pages into the dictionary
    by_type = {}
    seen = set()
    for name in sorted(os.listdir(CACHE_DIR)):
        if not name.endswith(".json"):
            continue
        with open(os.path.join(CACHE_DIR, name), encoding="utf-8") as f:
            for tag, tag_type, count in json.load(f):
                key = tag.lower()
                if count < args.min_posts or key in seen:
                    continue
                seen.add(key)
                by_type.setdefault(str(tag_type), []).append(key)
    alias_dir = os.path.join(CACHE_DIR, "aliases")
    alias_count = 0
    if os.path.isdir(alias_dir):
        for name in sorted(os.listdir(alias_dir)):
            if not name.endswith(".json"):
                continue
            with open(os.path.join(alias_dir, name), encoding="utf-8") as f:
                for tag, tag_type in json.load(f) or []:
                    key = tag.lower()
                    if key in seen:
                        continue
                    seen.add(key)
                    alias_count += 1
                    by_type.setdefault(str(tag_type), []).append(key)
    os.makedirs(os.path.dirname(OUT_PATH), exist_ok=True)
    with open(OUT_PATH, "w", encoding="utf-8") as f:
        json.dump({
            "version": f"{args.cache_tag}-{len(seen)}",
            "minPosts": args.min_posts,
            "types": {k: sorted(v) for k, v in sorted(by_type.items(), key=lambda kv: int(kv[0]))},
        }, f, ensure_ascii=False, separators=(",", ":"))
    log(f"{alias_count} names added from tag aliases")
    log(f"wrote {len(seen)} tags to {os.path.normpath(OUT_PATH)} in {time.time() - started:.0f}s")
    for k in sorted(by_type, key=int):
        log(f"  type {k}: {len(by_type[k])}")


if __name__ == "__main__":
    sys.exit(main())
