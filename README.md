<p align="center"><img src="static/logo.png" width="140" alt="Easynews + TorrentClaw Combo"></p>

# Easynews + TorrentClaw — Best Links

![Stremio addon](https://img.shields.io/badge/Stremio-addon-7B5BF5)
![version](https://img.shields.io/badge/version-1.2.10-blue)
![license](https://img.shields.io/badge/license-PolyForm%20Noncommercial-blue)

A Stremio **stream aggregator**. It searches **Easynews** (Usenet) directly via the
members API and queries the configured **TorrentClaw** (torrents) addon in parallel on
every stream request, then merges the results into a single list: deduplicated and
ranked **best first**.

## What it does

- **Easynews**: searches the Easynews members API **directly** (HTTP Basic auth, the same
  API the Easynews webapp uses) — no third-party addon in the middle. Playback URLs point
  at `members.easynews.com` and auth travels via `behaviorHints.proxyHeaders`, so
  credentials never appear in stream URLs.
- **TorrentClaw**: proxies the user's own configured TorrentClaw addon (BYO URL).
- **Ranking**: quality tier first (2160p → 1080p → 720p → 480p → unknown → CAM/TS), then
  file size descending within a tier. (`sort=size_first` flips this.)
- **Dedupes** identical files that appear in both sources (same filename + size): keeps
  one entry, preferring Easynews (direct usenet, no swarm) by default.
- **Strict matching**: results must contain the title as a contiguous run near the start
  of the release name and (for series) the exact `SxxEyy`/`1xNN` marker — wrong-episode
  and same-word-order-but-different-show results are dropped, as are samples and clips.
- **Subtitle-safe**: passes `filename`, `videoSize`, `videoHash` through untouched and
  injects `videoSize` when the upstream omits it.
- Adds `behaviorHints.bingeGroup` (`combo-2160p`, …) so episode auto-selection stays on
  the same quality tier.
- **Automatic subtitles** (via SubDL API, `subdl.js`): real human subs attached to every
  stream and served from a `subtitles` resource — release-matched so timing fits the file,
  season packs filtered to the right episode, per-language selection, 24h cache. Subs are
  release-ranked per stream. AI generation is deliberately not used (would require
  decoding the media); SubDL's AI translation covers genuinely missing languages.
- **Fault tolerant**: if one source times out (12 s) or errors, the other's results are
  still returned. 30-minute per-user cache, `Cache-Control` 1 h.

## Run

```bash
cd ~/stremio-addons/easynews-torrentclaw-combo
node addon.js            # serves http://127.0.0.1:7010
```

## Install in Stremio

**Local** — open `http://127.0.0.1:7010/manifest.json` (loopback needs no token) or add it
manually in Stremio → Addons → Add addon.

**From anywhere** — the addon is exposed through Cloudflare Tunnel at
`https://stremio.day-one-gear.com` with a secret path (any request without the token
404s, so your Easynews/TorrentClaw accounts aren't open to whoever finds the URL).
The install URL is at the bottom of this README. The hostname routes through the
existing always-on `cloudflared` tunnel (public hostname → `http://localhost:7010`).

## Running as a service

`stremio-combo.service` (systemd user unit, linger enabled) runs the addon at boot:

```bash
systemctl --user status stremio-combo.service
journalctl --user -u stremio-combo.service -f
```

## Security model

- `config.json` holds `pathToken` + your upstream URLs (credentials) — chmod 600.
- Requests from loopback without tunnel headers are served bare (keeps local installs
  working); anything arriving via the tunnel (`CF-Connecting-IP` present) or from a
  non-loopback address must use `https://host/<pathToken>/manifest.json`.
- Rotate the token by changing `pathToken` in `config.json` and restarting the service —
  every device then needs the new URL.

## Configuration

`config.json` (chmod 600 — it contains your upstream URLs, i.e. your credentials) is the
server default. Every field can be overridden per-install via Stremio's *Configure* button
(config travels in the URL path, standard Stremio flow).

| key | default | meaning |
|---|---|---|
| `easynews` | — | personal instance: an Easynews-compatible addon URL (configured upstream addon) |
| `torrentclaw` | — | personal instance: your TorrentClaw manifest URL (configured instance) |
| `en_username` / `en_password` | — | public form: Easynews login — searched directly via the Easynews members API |
| `tc_url` | — | public form: the user's TorrentClaw addon URL |
| `qualities` | — | quality tiers to show: `2160p,1080p,720p,sd`; blank = all |
| `minSizeGb` / `maxSizeGb` | `0` | file size bounds, `0` = no limit |
| `prefLang` | — | preferred audio language (floats matching streams up) |
| `strictMatch` | `true` | drop results whose release name doesn't match the title |
| `subdlKey` | — | SubDL API key — enables automatic subtitles (free at subdl.com/panel/api) |
| `subLangs` | `english` | comma list of subtitle languages; explicit `''` disables |
| `sort` | `quality_then_size` | or `size_first` |
| `maxPerQuality` | `0` | cap per quality tier, `0` = unlimited |
| `preferOnDuplicate` | `easynews` | which source wins when the same file exists in both |
| `timeoutMs` | `12000` | per-upstream timeout |
| `cacheTtlMin` | `30` | in-memory cache TTL |
| `pathToken` | — | secret URL path segment; required for non-local access |
| `customPage` | `false` | serve `page/configure.html` instead of the SDK landing page |
| `requireUserConfig` | `false` | public mode: `configurationRequired` + BYO config |

Explicit URL-config (the `:config` path segment) always beats server defaults, even when
key names differ. The public configure page (`page/configure.html`) walks users through
finding their TorrentClaw addon URL and takes Easynews as plain username/password.

## Files

- `addon.js` — the addon (SDK-based; `stream` resource, `movie` + `series`, `tt` ids)
- `config.json` — personal instance config: upstream URLs + `pathToken` (not for sharing)
- `config.public.json` — public instance config: BYO-config mode, no credentials
- `static/` — catalog logo (256×256) + background (1280×786)
- `test.js` — unit tests for the merge/rank core (`node test.js`)

## Two deployments, one codebase

| | personal | public |
|---|---|---|
| unit | `stremio-combo.service` | `stremio-combo-public.service` |
| config | `config.json` (creds, `pathToken`) | `config.public.json` (`requireUserConfig`) |
| port | 7010 | 7020 |
| access | `https://stremio.day-one-gear.com/<pathToken>/` | `https://combo.day-one-gear.com/` (BYO config) |

The public instance stores no credentials: users add their own Easynews login and
TorrentClaw addon URL in the config screen, and that config travels in the install URL.
Cache entries are scoped per user-config (sha1 of upstream URLs) so users never see each
other's streams. Run tests before every deploy: `node test.js`.

## Notes

- Quality/size parsing is best-effort from `behaviorHints` + release names; easy to extend
  in `parseSize()` / `QUALITY_PATTERNS` in `addon.js`.
- Direct-Easynews results are strictly title/episode matched; TorrentClaw results are
  passed through as-is (their matching is part of their own product).

## Install URL

```
https://combo.day-one-gear.com/manifest.json                     # hosted public instance — bring your own config
https://stremio.day-one-gear.com/<your-pathToken>/manifest.json  # personal instance — the path token is your secret; never share it
```

## License

[PolyForm Noncommercial 1.0.0](LICENSE) — free to read, learn from, and use for **noncommercial** purposes. **Commercial use is not permitted** without a separate license from the author.
