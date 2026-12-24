#!/usr/bin/env node
/*
 * Easynews + TorrentClaw — Best Links
 *
 * An aggregator Stremio addon: searches Easynews directly (members API) and the
 * configured TorrentClaw addon, merges the results, deduplicates identical files,
 * and ranks them "best first" (quality tier, then size).
 *
 * Config resolution order:
 *   1. URL-embedded config  (Stremio "Configure" flow -> /{json}/stream/...)
 *   2. config.json next to this file (pre-filled server defaults)
 *
 * Secrets never leave the two upstream URLs — this addon stores no credentials
 * of its own beyond what you put in config.json.
 */

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const dns = require('dns')
const { addonBuilder, serveHTTP } = require('stremio-addon-sdk')
const { easynewsStreams } = require('./easynews')
const { fetchSubtitles, rankSubtitles, parseVideoId } = require('./subdl')

// ---------------------------------------------------------------- config ----

const DEFAULTS = {
  sort: 'quality_then_size',   // or 'size_first'
  maxPerQuality: 0,            // 0 = unlimited (cap opt-in via config)
  preferOnDuplicate: 'easynews',
  timeoutMs: 12000,
  cacheTtlMin: 30,
  qualities: '',               // '2160p,1080p,720p,sd' — blank = all
  minSizeGb: 0,                // 0 = no minimum
  maxSizeGb: 0,                // 0 = no maximum
  prefLang: '',                // e.g. 'english' — matching streams float to the top
  strictMatch: true,           // drop results whose release name doesn't match the title
  subdlKey: '',                // SubDL API key — enables automatic subtitles
  subLangs: 'english',         // comma list; explicit '' disables subtitles
}

const QUALITY_ALIASES = {
  '4k': '2160p', uhd: '2160p', '2160': '2160p', '2160p': '2160p',
  '1080': '1080p', '1080p': '1080p', fhd: '1080p',
  '720': '720p', '720p': '720p', hd: '720p',
  '480p': 'sd', '576p': 'sd', sd: 'sd', cam: 'sd', ts: 'sd',
}

const LANG_PATTERNS = {
  english: /\benglish\b|\beng\b/i,
  spanish: /\bspanish\b|\besp\b|\bspa\b|\blat(?:ino)?\b/i,
  french: /\bfrench\b|\bfre\b|\bfra\b|\bvff\b|\bvostfr\b/i,
  german: /\bgerman\b|\bger\b|\bdeu\b|\bdubbed\b.*\bger|\bdl\b.*\bger/i,
  italian: /\bitalian\b|\bita\b/i,
  portuguese: /\bportuguese\b|\bpor\b|\bpob\b|\bbraz(?:ilian)?\b/i,
  japanese: /\bjapanese\b|\bjpn\b|\bjav\b/i,
  korean: /\bkorean?\b|\bkor\b/i,
  russian: /\brussian\b|\brus\b/i,
  hindi: /\bhindi\b|\bhin\b/i,
  dutch: /\bdutch\b|\bnld\b/i,
  polish: /\bpolish\b|\bpol\b/i,
  multi: /\bmulti\b|\bdual[ .-]?audio\b|\bdual\b/i,
}

function allowedQualities(qualities) {
  const set = new Set()
  for (const t of String(qualities || '').toLowerCase().split(/[,+\s]+/)) {
    const q = QUALITY_ALIASES[t]
    if (q) set.add(q)
  }
  return set.size ? set : null
}

function langMatches(text, lang) {
  const key = String(lang || '').toLowerCase().trim()
  if (!key) return false
  const direct = LANG_PATTERNS[key]
  if (direct && direct.test(text)) return true
  // also accept "multi" results for any preference — they contain your language
  return LANG_PATTERNS.multi.test(text)
}

function loadLocalConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, process.env.COMBO_CONFIG || 'config.json'), 'utf8'))
  } catch (e) {
    return {}
  }
}
const LOCAL = loadLocalConfig()

// ------------------------------------------------------ upstream URL mapping ----

/** Map friendly config fields onto upstream manifest URLs (proxy mode). */
function mapFriendlyFields(c) {
  if (!c.easynews && c.en_url && String(c.en_url).trim()) c.easynews = String(c.en_url).trim()
  if (!c.torrentclaw && c.tc_url && String(c.tc_url).trim()) c.torrentclaw = String(c.tc_url).trim()
  return c
}

/**
 * Normalize an upstream addon value into a manifest base URL. Users paste all
 * sorts of things: full URLs (with or without /manifest.json), bare TorrentClaw
 * tokens (tc_… API keys and base64url device tokens), scheme-less hostnames.
 * A value that isn't a URL makes every fetch fail with "Failed to parse URL" —
 * normalize once, here.
 */
function normalizeUpstreamUrl(v) {
  let s = String(v == null ? '' : v).trim()
  if (!s) return ''
  // bare TorrentClaw token: tc_… API keys and base64url device tokens (no dots
  // or slashes) both live at https://torrentclaw.com/api/stremio/<token>
  if (/^tc_[a-z0-9_-]+$/i.test(s) || /^[A-Za-z0-9_-]{16,}$/.test(s)) {
    s = `https://torrentclaw.com/api/stremio/${s}`
  } else if (!/^https?:\/\//i.test(s) && /^[\w.-]+\.[a-z]{2,}(?:[/?#]|$)/i.test(s)) {
    s = 'https://' + s
  }
  return s.replace(/\/+$/, '').replace(/\/manifest\.json$/, '')
}

/** Merge URL config over local config over defaults. */
function resolveConfig(urlCfg) {
  const c = { ...DEFAULTS, ...LOCAL, ...(urlCfg || {}) }
  // explicit user config beats server defaults even when the key names differ
  // (tc_url / en_username+en_password vs direct easynews / torrentclaw)
  const explicit = mapFriendlyFields({ ...(urlCfg || {}) })
  for (const key of ['easynews', 'torrentclaw']) {
    if (explicit[key]) c[key] = explicit[key]
  }
  // normalize upstream URLs (full URL / bare tc_… token / scheme-less host)
  for (const key of ['easynews', 'torrentclaw']) {
    if (typeof c[key] === 'string') c[key] = normalizeUpstreamUrl(c[key])
  }
  c.maxPerQuality = Number.isFinite(+c.maxPerQuality) ? +c.maxPerQuality : DEFAULTS.maxPerQuality
  c.timeoutMs = Number.isFinite(+c.timeoutMs) ? +c.timeoutMs : DEFAULTS.timeoutMs
  c.cacheTtlMin = Number.isFinite(+c.cacheTtlMin) ? +c.cacheTtlMin : DEFAULTS.cacheTtlMin
  c.minSizeGb = Number.isFinite(+c.minSizeGb) ? +c.minSizeGb : 0
  c.maxSizeGb = Number.isFinite(+c.maxSizeGb) ? +c.maxSizeGb : 0
  // checkbox values: only explicit falsy strings disable strict matching
  c.strictMatch = !([false, 'false', 'off', '0'].includes(c.strictMatch))
  c.qualitySet = allowedQualities(c.qualities)
  return c
}

// --------------------------------------------------------------- parsing ----

const QUALITY_PATTERNS = [
  { re: /\b(2160p|4k|uhd)\b/i, tier: 5, label: '2160p' },
  { re: /\b(1080p|1080i|fhd|fullhd)\b/i, tier: 4, label: '1080p' },
  { re: /\b(720p|720i)\b/i, tier: 3, label: '720p' },
  { re: /\b(576p|480p|sd)\b/i, tier: 2, label: '480p' },
]
const JUNK_RE = /\b(?:cam|hdcam|telesync|hdts|ts)\b/i
// a ".ts" *file extension* is a legit transport-stream capture, not a telesync
// tag — strip extensions at end-of-line before the junk test
const VIDEO_EXT_AT_EOL_RE = /\.(?:mkv|mp4|avi|m4v|mov|ts|wmv|mpg|mpeg|flv|webm)\s*$/gim

function streamText(s) {
  return [s.name, s.description, (s.behaviorHints || {}).filename].filter(Boolean).join('\n')
}

function junkText(s) {
  return streamText(s).replace(VIDEO_EXT_AT_EOL_RE, ' ')
}

function qualityTier(s) {
  const txt = streamText(s)
  if (JUNK_RE.test(junkText(s))) return 0
  for (const q of QUALITY_PATTERNS) if (q.re.test(txt)) return q.tier
  return 1 // unknown resolution sorts above cam/ts but below everything known
}

function qualityLabel(s) {
  const txt = streamText(s)
  for (const q of QUALITY_PATTERNS) if (q.re.test(txt)) return q.label
  return ''
}

const SIZE_UNITS = { b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12, kib: 1024, mib: 1048576, gib: 1073741824, tib: 1099511627776 }

function parseSize(s) {
  const bh = s.behaviorHints || {}
  if (Number.isFinite(bh.videoSize) && bh.videoSize > 0) return bh.videoSize
  const txt = streamText(s)
  // "📦 12.4 GB" (upstream addon descriptions) or plain "12.4GB"
  const m = txt.match(/(?:📦\s*)?([\d.]+)\s*(TB|GB|MB|KB|TiB|GiB|MiB|KiB)\b/i)
  if (m) return Math.round(parseFloat(m[1]) * SIZE_UNITS[m[2].toLowerCase()])
  return 0
}

function filenameOf(s) {
  const bh = s.behaviorHints || {}
  if (bh.filename) return bh.filename
  // some upstream addons put the filename as the first line of the description
  const firstLine = String(s.description || '').split('\n')[0].trim()
  if (/\.(mkv|mp4|avi|m4v|mov|ts)$/i.test(firstLine)) return firstLine
  return ''
}

// true when the release name carries episode info that contradicts the request
// (e.g. S13E01 returned for tt…:1:1). Names without S/E info are kept — can't judge.
function episodeMismatch(s, type, id) {
  const text = [filenameOf(s), (s && s.description) || ''].join(' ')
  // seasons are 1-2 digits and episodes 1-3, so a resolution like "1920x1080"
  // can never be misread as an episode tag
  const se = text.match(/(?:^|[^a-z0-9])s0*(\d{1,2})[ ._-]?e0*(\d{1,3})(?!\d)/i) || text.match(/(?:^|[^0-9])(\d{1,2})x0*(\d{1,3})(?:[^0-9]|$)/)
  if (type !== 'series') {
    // movie request: episode-tagged releases are TV files
    // (e.g. "The.Batman.S04E03.Clayface" must never answer a Clayface movie)
    return !!se
  }
  const m = String(id).match(/^tt\d+:(\d+):(\d+)$/)
  if (!m) return false
  const wantS = Number(m[1]); const wantE = Number(m[2])
  if (!se) return false
  return !(Number(se[1]) === wantS && Number(se[2]) === wantE)
}

// user-facing naming rule: "Easynews" is the usenet service — the private addon's
// name must never surface, even when proxying its configured URL (personal mode)
function scrubName(s) {
  if (!s) return s
  for (const key of ['name', 'description']) {
    if (typeof s[key] === 'string' && /easynews\+\+/i.test(s[key])) {
      s[key] = s[key].replace(/easynews\+\+/gi, 'Easynews')
    }
  }
  return s
}

// ----------------------------------------------------------- adult filter ----
// PUBLISHED addon: adult streams must NEVER reach a client, whatever title was searched.
// A stream is blocked if ANY signal fires:
//   SCENE    adult-site naming: dotted dates (site.21.07.06.performer) and explicit 18+.
//   COMPACT  distinctive terms found in separator-stripped text ("BreedersXXX",
//            "Breeders_XXX", "jayspov" all hit). Only terms that never occur inside
//            ordinary English words.
//   WORD     generic terms that must be a whole word after camelCase and separator
//            splitting ("analAF" -> "anal"; "Canal", "Analyze", "Milford" do not hit).
//   POV/STEP whole-word POV site tags and step-family tags.
// Mainstream titles that contain a flagged word are exempt on that word alone
// ("xXx: Return of Xander Cage", "Sex Education", "Sex and the City").
const ADULT_COMPACT = [
  'pornhub', 'xvideos', 'xhamster', 'redtube', 'youporn', 'onlyfans', 'brazzers', 'bangbros',
  'naughtyamerica', 'realitykings', 'digitalplayground', 'evilangel', 'nubiles', 'tushy', 'tushyraw',
  'blackedraw', 'julesjordan', 'girlsway', 'wickedpictures', 'mofos', 'teamskeet', 'fakehub',
  'pornpros', 'bangpov', 'jayspov', 'exploitedteens', 'stepsiblings', 'milfhunter', 'analfuck',
  'porn', 'hentai', 'nsfw', 'xxx', 'orgasm', 'bukkake', 'creampie', 'cumshot', 'gangbang',
  'deepthroat', 'cuckold', 'blowjob', 'handjob', 'threesome', 'interracial', 'bdsm', 'shemale',
  'tranny', 'squirt',
]
const ADULT_WORD_RE = /\b(anal|milf|pov|sex|nude|adult|erotic|erotica|vixen|fetish|facial|orgy|naughty|fuck|fucked|fucking|fuckin|cum|slut|tits|boobs|bbw)\b/g
const ADULT_STEP_RE = /\bstep ?(sis|sister|bro|brother|mom|mother|daughter)\b/
const ADULT_POV_SITE_RE = /\b[a-z]{2,}pov\b/
const ADULT_SCENE_DATE_RE = /\b\d{2}[._-]\d{2}[._-]\d{2}\b/
const ADULT_18_RE = /\b18\s?(?:\+|plus)/i
const XXX_TITLE_EXEMPT = ['xxxreturnofxandercage', 'xxxstateoftheunion']
const SEX_TITLE_EXEMPT_RE = /\bsex (?:education|and the city|lies|drive|machine|pistols)\b/

// Returns '' when clean, otherwise a short reason.
function adultReason(raw) {
  if (ADULT_SCENE_DATE_RE.test(raw)) return 'scene-date'
  if (ADULT_18_RE.test(raw)) return '18+'
  const spaced = raw.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
  let compact = spaced.replace(/[^a-z0-9]/g, '')
  for (const ok of XXX_TITLE_EXEMPT) compact = compact.split(ok).join('')
  if (ADULT_COMPACT.some((t) => compact.includes(t))) return 'term'
  const tokens = ' ' + spaced.replace(/[^a-z0-9]+/g, ' ').trim() + ' '
  if (ADULT_STEP_RE.test(tokens)) return 'step-family'
  if (ADULT_POV_SITE_RE.test(tokens)) return 'pov-site'
  const words = new Set([...tokens.matchAll(ADULT_WORD_RE)].map((m) => m[1]))
  if (words.has('sex') && SEX_TITLE_EXEMPT_RE.test(tokens)) words.delete('sex')
  return words.size ? 'word' : ''
}
function isAdult(stream) {
  if (!stream) return false
  const raw = streamText(stream)
  return raw ? adultReason(raw) !== '' : false
}

// release-name key: identical filenames identify the same file
function fnKey(s) {
  return filenameOf(s).toLowerCase().replace(/[^a-z0-9.]+/g, '')
}

// Indexers can report byte counts a little differently for the SAME release
// (14,302,907,442 vs 14,302,241,096 bytes = one file), while two genuinely
// different encodes can share a generic name (4.1GB vs 8.7GB "avengers.endgame.2019.mp4").
// So a merge needs matching names AND sizes within this tolerance.
const SIZE_TOLERANCE = 0.02

function dedupeKey(s) {
  const fn = fnKey(s)
  const size = parseSize(s)
  if (fn) return `fn:${fn}|sz:${size > 0 ? Math.round(size / 1e6) : 0}` // size rounded to MB
  if (s.infoHash) return `ih:${String(s.infoHash).toLowerCase()}`
  return `na:${(s.name || '')}|${(s.description || '').slice(0, 80)}`
}

// --------------------------------------------------------------- fetching ----

const cache = new Map() // key -> { ts, streams }
const inflight = new Map() // cacheKey -> in-flight promise (dedupes simultaneous requests)

// Simultaneous identical requests (Stremio clients double-fire, and the first
// fetch of a hot title arrives in bursts) share ONE upstream fetch instead of
// each hammering Easynews/TorrentClaw in parallel.
async function withInflight(key, fn) {
  const existing = inflight.get(key)
  if (existing) return existing
  const p = (async () => fn())()
  inflight.set(key, p)
  // consume rejections on a side channel so nothing goes unhandled
  p.then(() => {}, () => {}).finally(() => { if (inflight.get(key) === p) inflight.delete(key) })
  return p
}

// The cache MUST be scoped to everything that changes the response bytes for a
// user: upstream URLs, Easynews credentials (every stream carries the user's
// Authorization header in behaviorHints.proxyHeaders!) and SubDL settings.
// A public instance serves many users — two Easynews-only users both have an
// empty upstream URL, so without the credentials in scope user B would receive
// user A's cached streams and could read A's Authorization header.
function cacheScope(cfg) {
  return crypto.createHash('sha1')
    .update(JSON.stringify([cfg.easynews, cfg.torrentclaw, cfg.en_username, cfg.en_password, cfg.subdlKey, cfg.subLangs]))
    .digest('hex').slice(0, 12)
}

// --------------------------------------------------- upstream URL safety ----
// The public instance fetches URLs supplied by users (BYO config). A URL that
// points at loopback or a private network turns those fetches into an SSRF
// bridge into the host — e.g. http://127.0.0.1:7010 answers the personal
// instance (whose gate trusts loopback) and hands back the owner's streams with
// his Easynews Authorization header inside. Block private targets: literal IPs,
// DNS-resolved addresses, and every redirect hop.
const PRIVATE_HOST_RE = /^(?:localhost|.*\.local|.*\.internal|.*\.lan|.*\.home\.arpa)$/i

function isPrivateIp(raw) {
  let ip = String(raw || '').trim().toLowerCase()
  if (!ip) return true
  if (ip.startsWith('::ffff:')) {
    ip = ip.slice(7)
    if (ip.includes(':')) return true // IPv4-mapped in hex notation — treat as private
  }
  if (ip === '::1' || ip === '::' || ip === '0.0.0.0') return true
  if (/^127\./.test(ip)) return true
  if (/^10\./.test(ip)) return true
  if (/^192\.168\./.test(ip)) return true
  if (/^172\.(?:1[6-9]|2\d|3[01])\./.test(ip)) return true
  if (/^169\.254\./.test(ip)) return true
  if (/^f[cd][0-9a-f]{2}:/.test(ip)) return true // IPv6 ULA fc00::/7
  if (/^fe80:/.test(ip)) return true             // IPv6 link-local
  return false
}

/** '' when the URL is a public http(s) target, otherwise the block reason. */
function upstreamBlockReason(rawUrl) {
  let u
  try { u = new URL(String(rawUrl)) } catch { return 'not a valid URL' }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return `scheme ${u.protocol} not allowed`
  const host = u.hostname.replace(/^\[|\]$/g, '')
  if (PRIVATE_HOST_RE.test(host)) return 'private host'
  if ((/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':')) && isPrivateIp(host)) return 'private address'
  return ''
}

/** Throw unless the target is public — resolves DNS too, to defeat rebinding. */
async function assertPublicUpstream(rawUrl) {
  const reason = upstreamBlockReason(rawUrl)
  if (reason) {
    throw Object.assign(new Error(`upstream URL blocked: ${reason}`), { code: 'EUPSTREAMBLOCK' })
  }
  const host = new URL(String(rawUrl)).hostname.replace(/^\[|\]$/g, '')
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':')) return // literal IP, already vetted
  let addrs
  try {
    addrs = await dns.promises.lookup(host, { all: true })
  } catch (e) {
    throw Object.assign(new Error(`upstream DNS lookup failed (${e.code || e.message})`), { code: 'EUPSTREAMBLOCK' })
  }
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) {
    throw Object.assign(new Error('upstream URL resolves to a private address'), { code: 'EUPSTREAMBLOCK' })
  }
}

async function fetchUpstream(base, type, id, extra, timeoutMs) {
  if (!base) return []
  const qs = new URLSearchParams(extra || {}).toString()
  let url = `${base}/stream/${type}/${encodeURIComponent(id)}.json${qs ? '?' + qs : ''}`
  let lastErr
  for (let attempt = 0; attempt < 3; attempt++) {
    let retryable = true
    try {
      let res
      // follow redirects by hand so every hop passes the private-target guard
      for (let hop = 0; hop < 3; hop++) {
        await assertPublicUpstream(url)
        res = await fetch(url, {
          signal: AbortSignal.timeout(timeoutMs),
          headers: { accept: 'application/json' },
          redirect: 'manual',
        })
        if (res.status < 300 || res.status >= 400) break
        const loc = res.headers.get('location')
        if (!loc) throw new Error(`upstream redirect ${res.status} without location`)
        url = new URL(loc, url).toString()
      }
      if (res.status >= 300 && res.status < 400) throw new Error('upstream redirect loop')
      if (!res.ok) {
        // 4xx won't fix on retry (403 = expired/limited, 404 = no such id)
        retryable = res.status >= 500
        throw new Error(`upstream HTTP ${res.status}`)
      }
      const text = await res.text()
      let body
      try {
        body = JSON.parse(text)
      } catch {
        const html = /^\s*</.test(text) ? ', HTML — the configured URL looks like a web/configure page, not an addon manifest' : ''
        throw new Error(`upstream bad response (${text.length} bytes${html})`)
      }
      return Array.isArray(body.streams) ? body.streams : []
    } catch (err) {
      // 'fetch failed' alone hides the cause (DNS / refused / TLS) — surface it
      const c = err && err.cause
      lastErr = c && /fetch failed/.test(String(err.message))
        ? new Error(`fetch failed (${c.code || c.message || 'unknown'})`)
        : err
      if (err && err.code === 'EUPSTREAMBLOCK') retryable = false
      if (!retryable || attempt === 2) break
      await new Promise(r => setTimeout(r, 350 * (attempt + 1)))
    }
  }
  throw lastErr
}

// ------------------------------------------------------------- release year ----
// Movie streams must carry the release year in their name, within one year either way
// (release sites often differ by a year). A file with no year in its name cannot be judged,
// and adult files usually carry none, so it is dropped. A movie with NO known release year
// gets no streams at all (fail closed) until a year is set in YEAR_OVERRIDES.
const CINEMETA_MOVIE_META = 'https://v3-cinemeta.strem.io/meta/movie'
const YEAR_OVERRIDES = {
  // Owner-confirmed 2026 (new horror film). Cinemeta and TMDB list no year for this ID.
  tt43702865: 2026,
}
const yearCache = new Map() // imdb id -> { ts, year }
const YEAR_CACHE_OK_MS = 24 * 3600 * 1000   // resolved year: stable for a day
const YEAR_CACHE_MISS_MS = 30 * 60 * 1000   // "no year in meta": recheck in 30 min

function setYearCache(key, year) {
  yearCache.set(key, { ts: Date.now(), year })
  if (yearCache.size > 5000) yearCache.delete(yearCache.keys().next().value) // bound the map
}

async function movieYear(id) {
  const key = String(id).split(':')[0]
  if (YEAR_OVERRIDES[key]) return YEAR_OVERRIDES[key]
  const hit = yearCache.get(key)
  if (hit && Date.now() - hit.ts < (hit.year ? YEAR_CACHE_OK_MS : YEAR_CACHE_MISS_MS)) return hit.year
  let lastErr
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(`${CINEMETA_MOVIE_META}/${encodeURIComponent(key)}.json`, {
        signal: AbortSignal.timeout(8000),
        headers: { accept: 'application/json' },
      })
      if (res.status === 404) { // genuinely unknown id — cache the miss, don't hammer
        setYearCache(key, null)
        return null
      }
      if (!res.ok) throw new Error(`cinemeta HTTP ${res.status}`)
      const meta = ((await res.json()) || {}).meta || {}
      const m = String(meta.releaseInfo || meta.year || '').match(/\b(?:19|20)\d{2}\b/)
      const year = m ? Number(m[0]) : null
      setYearCache(key, year)
      return year
    } catch (err) {
      lastErr = err
      await new Promise(r => setTimeout(r, 200 * (attempt + 1)))
    }
  }
  // transient failure — do NOT cache, so the next request gets another chance
  console.error(`[year] cinemeta lookup failed for ${key}: ${lastErr && lastErr.message}`)
  return null
}

function yearMatches(stream, req) {
  if (!req || !req.year) return true
  if (String(stream.name || '').startsWith('⚙')) return true // informational status entries, not files
  const text = streamText(stream)
  return [req.year - 1, req.year, req.year + 1].some((y) => new RegExp('(?<!\\d)' + y + '(?!\\d)').test(text))
}

// ---------------------------------------------------------------- merging ----

function mergeStreams(groups, cfg, req = {}) {
  // groups: [{ source: 'easynews'|'torrentclaw', streams: [] }]
  const priority = [cfg.preferOnDuplicate, ...['easynews', 'torrentclaw'].filter(s => s !== cfg.preferOnDuplicate)]
  const qSet = cfg.qualitySet
  const annotated = []

  for (const g of groups) {
    for (const s of g.streams) {
      if (!s || (!s.url && !s.infoHash && !s.ytId && !s.externalUrl && !s.nzbUrl)) continue
      if (isAdult(s)) continue
      if (episodeMismatch(s, req.type, req.id)) continue
      if (!yearMatches(s, req)) continue
      const tier = qualityTier(s)
      const size = parseSize(s)

      // stream options: quality filter + size bounds (unknown sizes are kept)
      const label = qualityLabel(s) || 'sd'
      if (qSet && !qSet.has(label)) continue
      if (cfg.minSizeGb > 0 && size > 0 && size < cfg.minSizeGb * 1e9) continue
      if (cfg.maxSizeGb > 0 && size > cfg.maxSizeGb * 1e9) continue

      annotated.push({
        source: g.source,
        tier,
        size,
        langMatch: cfg.prefLang && langMatches(streamText(s), cfg.prefLang) ? 1 : 0,
        key: dedupeKey(s),
        stream: s,
      })
    }
  }

  // dedupe: same file from both sources -> keep preferred source. Names must
  // match and sizes must agree within SIZE_TOLERANCE (or both be unknown);
  // one unknown size is NOT enough to merge — different files share names.
  const byKey = new Map()
  const sameFile = (a, prev) => {
    if (!a.fnKey || a.fnKey !== prev.fnKey) return false
    if (a.size === 0 && prev.size === 0) return true
    if (a.size === 0 || prev.size === 0) return false
    return Math.abs(a.size - prev.size) / Math.max(a.size, prev.size) <= SIZE_TOLERANCE
  }
  for (const a of annotated) {
    a.fnKey = fnKey(a.stream)
    const aRank = priority.indexOf(a.source)
    let match = null
    if (a.fnKey) {
      for (const prev of byKey.values()) if (sameFile(a, prev)) { match = prev; break }
    } else {
      match = byKey.get(a.key) || null
    }
    if (!match) { byKey.set(a.key, a); continue }
    const pRank = priority.indexOf(match.source)
    // prefer source priority; on same source keep the larger known size
    if (aRank < pRank || (aRank === pRank && a.size > match.size)) {
      byKey.delete(match.key)
      byKey.set(a.key, a)
    }
  }
  const unique = [...byKey.values()]

  // sort: preferred language floats up (⭐ style), then quality tier desc -> size desc
  unique.sort((a, b) => {
    if (b.langMatch !== a.langMatch) return b.langMatch - a.langMatch
    if (cfg.sort === 'size_first') {
      if (b.size !== a.size) return b.size - a.size
      if (b.tier !== a.tier) return b.tier - a.tier
    } else {
      if (b.tier !== a.tier) return b.tier - a.tier
      if (b.size !== a.size) return b.size - a.size
    }
    return priority.indexOf(a.source) - priority.indexOf(b.source)
  })

  // cap per quality tier
  let picked = unique
  if (cfg.maxPerQuality > 0) {
    const seen = new Map()
    picked = unique.filter(a => {
      const n = (seen.get(a.tier) || 0) + 1
      seen.set(a.tier, n)
      return n <= cfg.maxPerQuality
    })
  }

  // output: preserve upstream fields exactly (filename/videoSize/videoHash keep
  // subtitle matching alive) — only bingeGroup is set so episode auto-select
  // stays on the same quality tier across sources.
  return picked.map(a => {
    const s = JSON.parse(JSON.stringify(a.stream))
    delete s._temp // upstream scratch data, not a protocol field
    s.behaviorHints = s.behaviorHints || {}
    // subtitle addons match on filename/videoSize/videoHash — fill videoSize
    // from the parsed 📦 value when the upstream didn't set it
    if (!s.behaviorHints.videoSize && a.size > 0) s.behaviorHints.videoSize = a.size
    const label = qualityLabel(s)
    s.behaviorHints.bingeGroup = `combo-${label || 'sd'}`
    return s
  })
}

// ------------------------------------------------------------- subtitles ----

const subCache = new Map() // scope -> { ts, subs }

/** Fetch subtitles for a video id ('tt…' or 'tt…:s:e'), cached 24h. Null = disabled/failed. */
async function subsFor(cfg, type, videoId) {
  const vid = parseVideoId(videoId)
  const langs = Array.isArray(cfg.subLangs) ? cfg.subLangs.join(',') : String(cfg.subLangs || '')
  if (!cfg.subdlKey || !vid || !langs.trim()) return null

  const scope = crypto.createHash('sha1')
    .update(`${cfg.subdlKey}|${vid.imdbId}|${vid.season}|${vid.episode}|${langs}`).digest('hex').slice(0, 12)
  const hit = subCache.get(scope)
  if (hit && Date.now() - hit.ts < (hit.subs ? 24 * 3600 * 1000 : 10 * 60 * 1000)) return hit.subs

  try {
    const subs = await fetchSubtitles({
      apiKey: cfg.subdlKey,
      imdbId: vid.imdbId,
      type,
      season: vid.season,
      episode: vid.episode,
      langs,
    })
    subCache.set(scope, { ts: Date.now(), subs })
    if (subCache.size > 2000) subCache.delete(subCache.keys().next().value)
    return subs
  } catch (e) {
    console.error(`[subtitles] ${videoId}: ${e.message}`)
    // short cooldown: a bad key or a SubDL outage must not re-hit it for every title
    subCache.set(scope, { ts: Date.now(), subs: null })
    if (subCache.size > 2000) subCache.delete(subCache.keys().next().value)
    return null
  }
}

// ---------------------------------------------------------------- handler ----

// manifest identity is config-driven so one codebase can run a locked personal
// instance and a public BYO-config instance (requireUserConfig)
const PUBLIC_MODE = !!LOCAL.requireUserConfig

const manifest = {
  id: LOCAL.manifestId || 'com.whatyoutalkingboutwillis.easynews-torrentclaw',
  version: LOCAL.version || '1.2.10',
  name: LOCAL.name || 'Easynews + TorrentClaw',
  description: LOCAL.description ||
    'Combines Easynews (Usenet) and TorrentClaw (torrents) into one list — merged, deduplicated, best links first.',
  resources: [
    { name: 'stream', types: ['movie', 'series'], idPrefixes: ['tt'] },
    { name: 'subtitles', types: ['movie', 'series'] },
  ],
  types: ['movie', 'series'],
  catalogs: [],
  behaviorHints: { configurable: true, ...(PUBLIC_MODE ? { configurationRequired: true } : {}) },
  contactEmail: LOCAL.contactEmail || undefined,
  stremioAddonsConfig: LOCAL.stremioAddonsConfig || undefined,
  logo: LOCAL.logo || undefined,
  background: LOCAL.background || undefined,
  config: [
    { key: 'en_username', type: 'text', title: 'Easynews username (your usenet account — leave blank if unused)' },
    { key: 'en_password', type: 'password', title: 'Easynews password' },
    { key: 'tc_url', type: 'text', title: 'TorrentClaw addon URL — copy it on torrentclaw.com (leave blank if unused)' },
    { key: 'qualities', type: 'text', title: 'Qualities to show: 2160p,1080p,720p,sd (blank = all)' },
    { key: 'minSizeGb', type: 'number', title: 'Min file size in GB (0 = no minimum)', default: '0' },
    { key: 'maxSizeGb', type: 'number', title: 'Max file size in GB (0 = unlimited)', default: '0' },
    { key: 'prefLang', type: 'text', title: 'Preferred audio language (e.g. english — floats matching streams up)' },
    { key: 'strictMatch', type: 'checkbox', title: 'Strict title matching (drop off-title results)', default: 'true' },
    { key: 'subdlKey', type: 'password', title: 'SubDL API key for automatic subtitles (free at subdl.com/panel/api)' },
    { key: 'subLangs', type: 'text', title: 'Subtitle languages: english,spanish,… (blank = off)', default: 'english' },
    { key: 'sort', type: 'select', title: 'Sort order', options: ['quality_then_size', 'size_first'], default: 'quality_then_size' },
    { key: 'maxPerQuality', type: 'number', title: 'Max results per quality tier (0 = all)', default: '0' },
    { key: 'preferOnDuplicate', type: 'select', title: 'When the same file exists in both sources', options: ['easynews', 'torrentclaw'], default: 'easynews' },
  ],
}
Object.keys(manifest).forEach(k => manifest[k] === undefined && delete manifest[k])
const builder = new addonBuilder(manifest)

builder.defineStreamHandler(async ({ type, id, extra, config }) => {
  // we declare idPrefixes:['tt'] — some clients still call us with foreign id
  // schemes (pornhub:…, xxxclub:…, tmdb:…); answer empty, don't process them
  if (!/^tt\d+/.test(String(id))) return { streams: [], cacheMaxAge: 3600 }
  const cfg = resolveConfig(config)
  const year = type === 'movie' ? await movieYear(id) : null
  if (type === 'movie' && !year) {
    console.error(`[year] ${type}/${id}: no release year known, streams withheld`)
    return { streams: [], cacheMaxAge: 60, staleRevalidate: 60, staleError: 60 }
  }
  // cache MUST be scoped per user config — cached streams embed per-account
  // resolve URLs AND auth headers (see cacheScope)
  const userScope = cacheScope(cfg)
  const cacheKey = `${userScope}/${type}/${id}/${cfg.sort}/${cfg.maxPerQuality}/${cfg.preferOnDuplicate}` +
    `/${cfg.qualities}/${cfg.minSizeGb}/${cfg.maxSizeGb}/${cfg.prefLang}/${cfg.strictMatch}`

  const hit = cache.get(cacheKey)
  if (hit && Date.now() - hit.ts < (hit.ttlMs || cfg.cacheTtlMin * 60 * 1000)) {
    return { streams: hit.streams, cacheMaxAge: hit.cacheMaxAge || 600, staleRevalidate: 3600, staleError: 3600 }
  }

  return withInflight(cacheKey, async () => {
  // Easynews: direct members-API search when the user gave credentials,
  // otherwise proxy whatever addon URL is configured (personal/advanced mode).
  // An explicit URL always wins over credentials.
  const enTask = (!cfg.easynews && cfg.en_username && cfg.en_password)
    ? easynewsStreams({
        username: String(cfg.en_username).trim(),
        password: cfg.en_password,
        type, id,
        timeoutMs: cfg.timeoutMs,
        strict: cfg.strictMatch,
      })
    : fetchUpstream(cfg.easynews, type, id, extra, cfg.timeoutMs)

  const [enRes, tcRes] = await Promise.allSettled([
    enTask,
    fetchUpstream(cfg.torrentclaw, type, id, extra, cfg.timeoutMs),
  ])

  const groups = []
  if (enRes.status === 'fulfilled') {
    const filtered = (enRes.value || []).filter((s) => !isAdult(s))
    if (filtered.length) groups.push({ source: 'easynews', streams: filtered })
    const blocked = (enRes.value || []).length - filtered.length
    if (blocked > 0) console.error(`[easynews] ${type}/${id}: blocked ${blocked} adult stream(s)`)
  } else console.error(`[easynews] ${type}/${id}: ${enRes.reason && enRes.reason.message}`)
  if (tcRes.status === 'fulfilled') {
    const filtered = (tcRes.value || []).filter((s) => !isAdult(s))
    if (filtered.length) groups.push({ source: 'torrentclaw', streams: filtered })
    const blocked = (tcRes.value || []).length - filtered.length
    if (blocked > 0) console.error(`[torrentclaw] ${type}/${id}: blocked ${blocked} adult stream(s)`)
  } else console.error(`[torrentclaw] ${type}/${id}: ${tcRes.reason && tcRes.reason.message}`)

  const streams = mergeStreams(groups, cfg, { type, id, year }).map(scrubName)

  // automatic subtitles: attach to every stream, ranked per stream release name
  const subs = await subsFor(cfg, type, id)
  if (subs && subs.length) {
    for (const s of streams) {
      const fn = (s.behaviorHints && s.behaviorHints.filename) || s.name || ''
      s.subtitles = rankSubtitles(subs, fn).slice(0, 8)
    }
  }

  // A transient upstream failure must not be frozen for the full TTL: if any
  // configured source errored, keep this result only 60s so the next request
  // retries and recovers (an empty/partial list cached for 30 min is what a
  // "no streams!?" report looks like).
  const anyFailed = enRes.status === 'rejected' || tcRes.status === 'rejected'
  const respCacheMaxAge = anyFailed ? 60 : 600
  cache.set(cacheKey, { ts: Date.now(), streams, ttlMs: (anyFailed ? 1 : cfg.cacheTtlMin) * 60 * 1000, cacheMaxAge: respCacheMaxAge })
  if (cache.size > 500) cache.delete(cache.keys().next().value)

  // report the play to Stremio Profiles (per-profile history rows) — fire and forget
  if (LOCAL.profilesTrackUrl && streams.length) {
    fetch(`${LOCAL.profilesTrackUrl}/api/watched`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-auth-key': LOCAL.profilesTrackAuth || '' },
      body: JSON.stringify({ videoId: id, type }),
      signal: AbortSignal.timeout(3000),
    }).catch(() => {})
  }

  return { streams, cacheMaxAge: respCacheMaxAge, staleRevalidate: 3600, staleError: 3600 }
  })
})

// also serve subtitles for anything being played (the id is a file hash —
// the real video id arrives as extra.videoID), so our subs work app-wide
builder.defineSubtitlesHandler(async ({ type, id, extra, config }) => {
  const cfg = resolveConfig(config)
  const subs = await subsFor(cfg, type, (extra && extra.videoID) || id)
  return {
    subtitles: subs ? subs.map(({ id: subId, url, lang }) => ({ id: subId, url, lang })) : [],
  }
})

if (require.main === module) {
  const port = Number(process.env.PORT || LOCAL.port || 7010)
  const token = LOCAL.pathToken

  if (!token && LOCAL.customPage) {
    // public mode: own landing/configure page (the stock SDK template overlaps
    // text over the background image and can't carry real form help)
    const express = require('express')
    const sdk = require('stremio-addon-sdk')
    const getRouter = sdk.getRouter || require('stremio-addon-sdk/src/getRouter')
    const app = express()
    app.use(getRouter(builder.getInterface()))
    if (LOCAL.staticDir) {
      app.use(LOCAL.staticDir, express.static(path.join(__dirname, LOCAL.staticDir.replace(/^\//, ''))))
    }
    const page = fs.readFileSync(path.join(__dirname, 'page', 'configure.html'), 'utf8')
    const sendPage = (_, res) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.end(page)
    }
    app.get('/', sendPage)
    app.get('/configure', sendPage)
    app.listen(port, () => {
      console.log(`Easynews + TorrentClaw combo addon (public mode) on http://127.0.0.1:${port}`)
    })
  } else if (!token) {
    // plain mode: SDK serveHTTP with landing page (+ static assets if configured)
    serveHTTP(builder.getInterface(), {
      port,
      cacheMaxAge: 3600,
      static: LOCAL.staticDir || undefined,
    })
    console.log(`Easynews + TorrentClaw combo addon (${PUBLIC_MODE ? 'public' : 'local'} mode) on http://127.0.0.1:${port}`)
  } else {
    // exposed mode: addon lives under /<pathToken>/, everything else 404s.
    // Loopback bypasses the token ONLY when the request is not tunnel traffic
    // (cloudflared connects to the origin over localhost and adds CF-Connecting-IP).
    const express = require('express')
    const sdk = require('stremio-addon-sdk')
    const getRouter = sdk.getRouter || require('stremio-addon-sdk/src/getRouter')

    const app = express()
    app.use((req, res, next) => {
      const loopback = !req.headers['cf-connecting-ip'] &&
        ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)
      if (loopback) return next()
      const prefix = '/' + token
      if (req.path === prefix || req.path.startsWith(prefix + '/')) {
        req.url = req.url.slice(prefix.length) || '/'
        return next()
      }
      res.status(404).end()
    })
    app.use(getRouter(builder.getInterface()))
    // instance settings: the real configure page, editing server-side config
    const configurePage = fs.readFileSync(path.join(__dirname, 'page', 'configure.html'), 'utf8')
    const sendConfigure = (_, res) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      res.end(configurePage)
    }
    const CONFIG_PATH = path.join(__dirname, 'config.json')
    app.get('/', sendConfigure)
    app.get('/configure', sendConfigure)
    app.get('/settings.json', (_, res) => {
      try {
        const cur = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))
        delete cur.pathToken
        res.json(cur)
      } catch (e) { res.status(500).json({ error: e.message }) }
    })
    app.post('/settings', express.json({ limit: '256kb' }), (req, res) => {
      try {
        const cur = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))
        const body = req.body || {}
        // friendly fields are stored as-is (resolveConfig gives them priority);
        // clear the canonical twin so a cleared field doesn't linger
        if ('en_username' in body || 'en_password' in body) delete cur.easynews
        if ('tc_url' in body) delete cur.torrentclaw
        const next = { ...cur, ...body }
        next.pathToken = cur.pathToken // never let a save touch the auth token
        fs.writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2))
        fs.chmodSync(CONFIG_PATH, 0o600)
        res.json({ ok: true })
        // reload with the new config
        setTimeout(() => process.exit(0), 400)
      } catch (e) {
        res.status(400).json({ ok: false, error: e.message })
      }
    })

    app.listen(port, () => {
      console.log(`Easynews + TorrentClaw combo addon (token mode) on http://127.0.0.1:${port}/${token}/manifest.json`)
    })
  }
}

module.exports = {
  yearMatches, movieYear, mergeStreams, parseSize, qualityTier, dedupeKey, resolveConfig, mapFriendlyFields, isAdult, normalizeUpstreamUrl,
  cacheScope, upstreamBlockReason, scrubName }
