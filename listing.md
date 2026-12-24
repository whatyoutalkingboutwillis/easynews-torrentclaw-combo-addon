# stremio-addons.net — rich listing for "Easynews + TorrentClaw Combo"

**Current version: 1.2.10**

Ready-to-paste submission content. Edit freely — the listing is updatable later.

## Form fields

- **Manifest URL:** `https://combo.day-one-gear.com/manifest.json`
- **Name:** `Easynews + TorrentClaw Combo`
- **Logo:** `https://combo.day-one-gear.com/static/logo.png`
- **Language:** English (Multilingual streams supported)
- **Categories to tick:** movies · tv shows · usenet · torrents · debrid support · subtitles · http streams

## Short description (the one-liner field, if separate)

Usenet, torrents and debrid in one ranked stream list — best links first. Combines Easynews
with TorrentClaw (30+ sources + bring your own RealDebrid / AllDebrid / TorBox / Premiumize):
merged, deduplicated and ranked by quality then size. Quality/size/language filters, strict
title matching and release-matched subtitles built in. Your config lives in your install URL
and is never stored.

## Documentation (the long-form field)

```markdown
![Easynews + TorrentClaw Combo](https://combo.day-one-gear.com/static/logo.png)

# Easynews + TorrentClaw Combo

Usenet, torrents and debrid in one ranked stream list — best links first. Combines
Easynews with TorrentClaw (30+ sources + bring your own RealDebrid / AllDebrid /
TorBox / Premiumize): merged, deduplicated and ranked by quality then size.
Quality/size/language filters, strict title matching and release-matched subtitles
built in. Your config lives in your install URL and is never stored.

## ✨ What is it?

You already have the two best kinds of sources: **Usenet** (Easynews) and
**torrents + debrid** (TorrentClaw). But Stremio shows each addon as its own
separate stream list — so you compare two lists by hand every single time.

This addon does the comparison for you. It queries **Easynews directly** (their
own members API — no third-party addon in the middle) and **your TorrentClaw
install**, then hands you **one merged, deduplicated, best-first list**.

## 🥇 Best links first — always

Every result is scored and sorted the way you actually choose: **quality tier
first** (2160p → 1080p → 720p → SD), **file size second**. The 85 GB remux sits
at the top, the 700 MB WEB-DL is there when you want it. Flip to size-first any
time in the config.

## 🧹 Strict matching — no junk

Results must actually be what you asked for: the title has to appear as one
contiguous run at the start of the release name, and episodes must carry the
exact `SxxEyy` marker. Wrong-episode releases, lookalike-show documentaries and
samples never make the list.

## 🎛️ Stream options that mean something

- **Qualities to show** — check the tiers you want (e.g. 4K + 1080p only)
- **Min / max file size (GB)** — stay out of 80 GB remuxes on a slow connection
- **Preferred audio language** — your language and multi-audio releases float to
  the top (12 languages)
- **Max results per quality tier** — tight lists when you want them

## 💬 Subtitles that actually match

Optional and automatic: real **human subtitles**, matched to the exact release
you're playing (so the timing lines up), with season packs sliced to the right
episode and hearing-impaired included. Bring a free SubDL API key and pick your
languages — done.

> About "AI subtitles": generating subs from audio would mean decoding every
> video — not viable in a streaming addon. Human subs cover almost everything;
> SubDL can AI-translate a missing language when you need one.

## 🔐 Privacy by design

Your Easynews login and TorrentClaw URL are embedded in **your personal install
URL** — they go from your device to Easynews / TorrentClaw and are **never stored
on our server**. Per-user caches are fully isolated. Don't share your install URL.

## 🚀 Getting Started

1. You need: an [Easynews](https://www.easynews.com) account and/or a
   [TorrentClaw](https://torrentclaw.com/api/stremio/configure) install
   (connect RealDebrid / AllDebrid / TorBox / Premiumize there for instant cached
   playback).
2. Click **Install** — the config screen explains exactly what to paste, with
   links to where you find each thing.
3. Open any movie or episode: one merged list, best links first, subtitles ready.

## ❓ FAQ

**Do I need both accounts?** No — one is enough. Blank fields are skipped.

**What if a source is down?** The other source's results are still returned.

**Does it cost anything?** The addon is free — you bring your own accounts.

**Where are my credentials?** In your install URL only. We store nothing.
```


## Changelog (for the listing's "whats new" / update note)

### 1.2.10
- Deduplication: the same release reported with slightly different byte counts by different indexers now merges into one stream (2% tolerance); same-name files with clearly different sizes are still kept as separate options

### 1.2.9
- Config page: the personal-instance settings editor is detected reliably at every URL shape, and its Save button no longer turns into the install link after editing a field
- Performance: simultaneous identical requests now share one upstream fetch (no duplicate Easynews/TorrentClaw queries when a client double-fires)

### 1.2.8
- Reliability: results without a download hash are skipped (no unplayable URLs); Easynews rate-limit responses get a longer retry pause
- Subtitles: a failing SubDL key or outage cools down for 10 minutes instead of re-querying every title

### 1.2.7
- Security: per-user response caches are now scoped to credentials as well (the public instance never serves one user's cached streams — including their auth headers — to another)
- Security: user-supplied upstream URLs can no longer reach loopback/private addresses (SSRF guard, checked per redirect hop)
- Matching: resolutions like 1920x1080 are no longer misread as episode tags; episode air-years inside a show's run are accepted
- Polish: .ts captures rank by resolution, 1080i recognized, year cache bounded, name scrub covers descriptions

### 1.2.6
- Fixed: titles with ":" and other punctuation ("Avengers: Endgame", "Star Wars: Episode V", "Spider-Man: No Way Home") returned no Easynews results — search queries are now sanitized
- Clearer upstream error logs (misconfigured URLs are called out)

### 1.2.5
- Bare TorrentClaw tokens (API keys / device tokens) now work pasted directly into the config
- Upstream fetches retry with backoff; transient failures recover in 60 s instead of 30 min

### 1.2.3–1.2.4
- Strict movie release-year matching
- Adult-content filter hardened

### 1.2.2
- Fixed: movie requests no longer match TV episodes (e.g. "The.Batman.S04E03.Clayface" no longer answers a Clayface movie request)
- Fixed: episode-tag detection now recognizes underscore formats (The_Batman_S01E13_...)
- Source naming enforced: all streams present as "Easynews" (the usenet service) and "TorrentClaw"
- Strict title matching and release-matched subtitles (unchanged)

### 1.2.1
- Episode enforcement: S/E contradictions rejected (S1 requests never return S13 releases)
- Quality/size/language stream options
