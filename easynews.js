/*
 * Direct Easynews members API client (no third-party addon in the middle).
 *
 * Talks to members.easynews.com with HTTP Basic auth — the same API the Easynews
 * webapp and established open-source tools use:
 *   GET /2.0/search/solr-search/?gps=<query>&...   -> JSON { data[], downURL, dlFarm, dlPort }
 *   GET <downURL>/<dlFarm>/<dlPort>/<hash>.<ext>/<fn>.<ext>  -> file bytes (Basic auth)
 *
 * Playback auth travels via behaviorHints.proxyHeaders (Stremio proxies the
 * request and injects the Authorization header) so credentials never appear in
 * stream URLs.
 */

const CINEMETA = 'https://v3-cinemeta.strem.io'
const EASYNEWS = 'https://members.easynews.com'
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36'

const VIDEO_EXTS = new Set(['.mkv', '.mp4', '.avi', '.m4v', '.mov', '.ts', '.wmv', '.mpg', '.mpeg'])
const MIN_RUNTIME_S = 900          // anything shorter is a sample/clip
const MIN_SIZE = 100 * 1024 * 1024 // 100 MB

const metaCache = new Map() // id -> { ts, meta }

function basicAuth(username, password) {
  return 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64')
}

// --------------------------------------------------------------- metadata ----

async function fetchMeta(type, id) {
  const baseId = String(id).split(':')[0]
  const key = `${type}/${baseId}`
  const hit = metaCache.get(key)
  if (hit && Date.now() - hit.ts < 24 * 3600 * 1000) return hit.meta

  const urlType = type === 'series' ? 'series' : 'movie'
  let lastErr
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(`${CINEMETA}/meta/${urlType}/${baseId}.json`, {
        signal: AbortSignal.timeout(8000),
        headers: { accept: 'application/json' },
      })
      if (res.ok) {
        const body = await res.json()
        const meta = body && body.meta ? body.meta : null
        metaCache.set(key, { ts: Date.now(), meta })
        if (metaCache.size > 2000) metaCache.delete(metaCache.keys().next().value)
        return meta
      }
      lastErr = new Error(`cinemeta HTTP ${res.status}`)
      if (res.status === 404) break // genuinely unknown id — don't retry
    } catch (e) {
      lastErr = e
    }
    await new Promise(r => setTimeout(r, 300 * (attempt + 1)))
  }
  throw lastErr
}

// --------------------------------------------------------------- queries ----

const pad2 = n => String(n).padStart(2, '0')

// Easynews' search backend chokes on some punctuation: a ":" (or [ ] { } / \ ~ ^ ?
// | < > — –) makes it return an EMPTY body, which silently kills every result for
// titles like "Avengers: Endgame" (0-byte response), and "?" / dash titles come
// back as bogus zero-result sets ("What If...?"). The search is token-based, so
// squashing these to spaces keeps word matching intact.
const QUERY_BAD_CHARS = /[:\[\]{}\/\\~^?|<>\u2013\u2014`]/g
function sanitizeQueryName(s) {
  return String(s || '')
    .replace(/[\u00a0\u2000-\u200f\u2028\u2029]/g, ' ') // exotic whitespace
    .replace(QUERY_BAD_CHARS, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function buildQueries(type, id, meta) {
  const name = sanitizeQueryName(meta && meta.name)
  if (!name) return []
  const yearMatch = String((meta && (meta.releaseInfo || meta.year)) || '').match(/(\d{4})/)
  const year = yearMatch ? yearMatch[1] : ''

  if (type === 'series') {
    const m = String(id).match(/^tt\d+:(\d+):(\d+)$/)
    if (!m) return []
    const s = Number(m[1]); const e = Number(m[2])
    return [`${name} S${pad2(s)}E${pad2(e)}`, `${name} ${s}x${pad2(e)}`]
  }
  return year ? [`${name} ${year}`, name] : [name]
}

// --------------------------------------------------------------- matching ----

function matchesRequest(fn, type, id, meta, strict = true) {
  const name = (((meta && meta.name) || '')).toLowerCase()
  const file = String(fn || '').toLowerCase()
  if (!file) return false

  // sample / clip junk
  if (/\bsample\b/.test(file)) return false

  if (strict && name) {
    // 1) token-boundary title match: "79cdf061c3feed14.mkv" must NOT match "feed",
    //    and "game of thrones" must not match "game of leopard thrones"
    const words = name.replace(/[^a-z0-9 ]+/gi, ' ').toLowerCase().split(/\s+/).filter(Boolean)
    if (!words.length) return false
    const sep = '[ ._-]+'
    const body = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join(sep)
    const titleRe = new RegExp('(?:^|[^a-z0-9]{1,3})' + body + '(?![a-z0-9])')
    const m = file.match(titleRe)
    if (!m) return false
    // 2) the title must sit near the START of the release name (scene convention
    //    "Title.Year.Quality"; small site prefixes tolerated) — this rejects
    //    broadcast "feeds" ("The.98th.Academy.Awards...Feed...") for the movie "Feed"
    if (m.index > 25) return false
    // 3) the token after the title must be a year or release/quality token —
    //    not more title words ("Feed.And.Breed" is not the movie "Feed")
    const rest = file.slice(m.index + m[0].length)
    const nxt = (rest.match(/^[ ._-]*([a-z0-9]+)/i) || [])[1] || ''
    const okFollower = !nxt || /^\d{4}$/.test(nxt) ||
      /^s\d{1,2}[ ._-]?e\d{1,3}$/i.test(nxt) || /^\d{1,2}x\d{2,3}$/i.test(nxt) || /^(part|pt|cd|disc)$/.test(nxt) ||
      /^(1080p?|2160p?|720p?|480p?|576p?|4k|uhd|web|webrip|web-?dl|bluray|brrip|bdrip|hdtv|dvdrip|remux|hdrip|hc|cam|hdts|aac|ac3|eac3|ddp?|dts|truehd|atmos|h2?6[45]|hevc|x26[45]|av1|10bit|8bit|hdr10?|dv|dovi|multi|dual|sub[sz]?|subbed|dubbed|eng|ita|spa|fra|ger|rus|proper|repack|extended|unrated|imax|hybrid|internal|complete|mkv|mp4|avi)$/.test(nxt)
    if (!okFollower) return false
    // 4) wrong-year releases never match (a missing year is fine). For a series
    //    every year inside the show's releaseInfo range is valid — episode
    //    releases carry the season's air year, not the show's first year.
    const yrText = String((meta && (meta.year || meta.releaseInfo)) || '')
    const range = yrText.match(/((?:19|20)\d{2})\s*[-–—]\s*((?:19|20)\d{2})/)
    let allowedYears = null
    if (range) {
      allowedYears = []
      for (let y = Number(range[1]); y <= Number(range[2]); y++) allowedYears.push(String(y))
    } else {
      const my = yrText.match(/(?:19|20)\d{2}/)
      allowedYears = my ? [my[0]] : null
    }
    const fileYears = [...file.matchAll(/\b(?:19|20)\d{2}\b/g)].map((x) => x[0])
    if (allowedYears && fileYears.length && !fileYears.some((y) => allowedYears.includes(y))) return false
  }

  if (type === 'series') {
    const m = String(id).match(/^tt\d+:(\d+):(\d+)$/)
    if (!m) return false
    const s = Number(m[1]); const e = Number(m[2])
    const epRe = new RegExp(`(?:s0*${s}e0*${e}|[^0-9]${s}x0*${e})(?![0-9])`, 'i')
    return epRe.test(file)
  }
  return true
}

// ---------------------------------------------------------------- search ----

async function searchEasynews({ username, password, query, perPage = 150, timeoutMs = 15000 }) {
  const params = new URLSearchParams({
    fly: '2', sb: '1', pno: '1', pby: String(perPage), u: '1', chxu: '1', chxgx: '1',
    st: 'basic', gps: query, vv: '1', safeO: '0', s1: 'relevance', s1d: '-', 'fty[]': 'VIDEO',
  })
  let lastErr
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(`${EASYNEWS}/2.0/search/solr-search/?${params.toString()}`, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          Authorization: basicAuth(username, password),
          Accept: 'application/json',
          'User-Agent': UA,
        },
      })
      if (res.status === 401 || res.status === 403) {
        throw new Error('easynews auth failed — check username/password')
      }
      if (!res.ok) throw new Error(`easynews search HTTP ${res.status}`)
      const text = await res.text()
      let body
      try {
        body = JSON.parse(text)
      } catch {
        throw new Error(`easynews bad response (${text.length} bytes)`)
      }
      return {
        items: Array.isArray(body.data) ? body.data : [],
        dl: { downURL: body.downURL, dlFarm: body.dlFarm, dlPort: body.dlPort },
      }
    } catch (err) {
      lastErr = err
      // auth errors are real — never retry them; transient network/body errors get one retry
      if (/auth failed/.test(String(err.message))) throw err
      if (attempt === 1) break
      // rate limiting wants a longer pause than a transient blip
      await new Promise(r => setTimeout(r, /HTTP 429/.test(String(err.message)) ? 1500 : 400))
    }
  }
  // 'fetch failed' alone hides the cause (DNS / refused / TLS) — surface it
  const c = lastErr && lastErr.cause
  if (c && /fetch failed/.test(String(lastErr.message))) {
    lastErr = new Error(`fetch failed (${c.code || c.message || 'unknown'})`)
  }
  throw lastErr
}

// ---------------------------------------------------------------- streams ----

function humanAge(ts) {
  if (!ts) return ''
  const days = Math.max(0, Math.round((Date.now() / 1000 - Number(ts)) / 86400))
  return days < 1 ? 'today' : `${days}d`
}

function humanRuntime(sec) {
  if (!sec) return ''
  const h = Math.floor(sec / 3600); const m = Math.round((sec % 3600) / 60)
  return h > 0 ? `${h}h:${m}m` : `${m}m`
}

function humanSize(bytes) {
  if (!bytes) return ''
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${(bytes / 1e6).toFixed(0)} MB`
}

/**
 * Convert raw search items into Stremio Stream objects.
 * Auth is delivered via proxyHeaders — nothing secret in the URL.
 */
function itemsToStreams(items, dl, auth, { type, id, meta, limit = 40, strict = true } = {}) {
  const seen = new Set()
  const out = []

  for (const it of items) {
    const fn = `${it.fn || ''}${it.extension || ''}`
    const size = Number(it.size) || 0
    const runtime = Number(it.runtime) || 0
    const ext = String(it.extension || '').toLowerCase()

    if (!fn || !VIDEO_EXTS.has(ext)) continue
    if (!it.hash) continue // no download hash -> the URL would be unplayable
    if (size < MIN_SIZE || (runtime && runtime < MIN_RUNTIME_S)) continue
    if (it.passwd && it.passwd !== '0') continue
    if (!matchesRequest(it.fn, type, id, meta, strict)) continue

    const dedupe = fn.toLowerCase()
    if (seen.has(dedupe)) continue
    seen.add(dedupe)

    const height = Number(it.height) || 0
    // label from the release name first (what users recognize), probe height as fallback
    const fnQuality = fn.match(/\b(2160p|4k|uhd|1080p|720p|480p|576p)\b/i)
    const label = fnQuality
      ? (fnQuality[1].toLowerCase() === '4k' || fnQuality[1].toLowerCase() === 'uhd' ? '2160p' : fnQuality[1].toLowerCase())
      : height >= 2000 ? '2160p' : height >= 1000 ? '1080p' : height >= 700 ? '720p' : height ? '480p' : ''
    const langs = [...new Set([...(it.alangs || []), ...(it.slangs || [])])].slice(0, 4).join(', ')
    const detail = [
      `${humanRuntime(runtime)}`.trim(),
      `📦 ${humanSize(size)}`,
      `📅 ${humanAge(it.timestamp)}`,
      langs ? `🌐 ${langs}` : '',
      it.vcodec ? `🎞 ${it.vcodec}${it.acodec ? ' · ' + it.acodec : ''}` : '',
    ].filter(Boolean).join('  ')

    const fileUrl = `${dl.downURL}/${dl.dlFarm}/${dl.dlPort}/${it.hash}${it.extension}/${encodeURIComponent(fn)}`

    out.push({
      name: `Easynews${label ? '\n' + label : ''}`,
      description: `${fn}\n${detail}`,
      url: fileUrl,
      behaviorHints: {
        notWebReady: true,
        proxyHeaders: { request: { Authorization: auth } },
        filename: fn,
        videoSize: size,
      },
    })
    if (out.length >= limit) break
  }
  return out
}

/**
 * One entry point: fetch metadata, build queries, search (in parallel), merge,
 * filter and map to streams. Returns [] on soft failures.
 */
async function easynewsStreams({ username, password, type, id, timeoutMs, strict = true }) {
  const meta = await fetchMeta(type, id)
  const queries = buildQueries(type, id, meta)
  if (!queries.length) return []

  const results = await Promise.allSettled(queries.map(q =>
    searchEasynews({ username, password, query: q, timeoutMs })))
  const ok = results.filter(r => r.status === 'fulfilled')
  if (!ok.length) throw results[0].reason

  const dl = ok[0].value.dl
  const items = ok.flatMap(r => r.value.items)
  return itemsToStreams(items, dl, basicAuth(username, password), { type, id, meta, strict })
}

module.exports = {
  searchEasynews, itemsToStreams, buildQueries, matchesRequest, fetchMeta, easynewsStreams, basicAuth,
  sanitizeQueryName,
}
