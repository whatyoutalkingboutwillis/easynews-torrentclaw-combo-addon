/*
 * Subtitle delivery via the SubDL API (https://subdl.com/api-doc).
 *
 * Design: real human subtitles matched to the video id, with release-name
 * matching so the timing fits the exact file being played. Files come back as
 * direct .srt URLs (season packs expand to per-episode files) and are attached
 * to streams / served from the subtitles resource.
 *
 * "AI subtitles" note: speech-to-text generation would mean decoding the media
 * and running inference per stream — not viable here. SubDL's AI *translation*
 * is a paid async job; human subs cover the common case and are what we attach.
 */

const SUBDL_API = 'https://api.subdl.com/api/v1/subtitles'
const SUBDL_DL = 'https://dl.subdl.com'
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36'

const LANG_TO_CODE = {
  english: 'EN', spanish: 'ES', french: 'FR', german: 'DE', italian: 'IT',
  portuguese: 'PT', japanese: 'JA', korean: 'KO', russian: 'RU', hindi: 'HI',
  dutch: 'NL', polish: 'PL', arabic: 'AR', chinese: 'ZH', turkish: 'TR', swedish: 'SV',
}
const CODE_TO_STREMIO = {
  EN: 'eng', ES: 'spa', FR: 'fre', DE: 'ger', IT: 'ita', PT: 'por', JA: 'jpn',
  KO: 'kor', RU: 'rus', HI: 'hin', NL: 'dut', PL: 'pol', AR: 'ara', ZH: 'chi',
  TR: 'tur', SV: 'swe',
}

/** 'tt0944947:1:2' -> { imdbId: 'tt0944947', season: 1, episode: 2 } */
function parseVideoId(videoId) {
  const m = String(videoId || '').match(/^(tt\d+)(?::(\d+):(\d+))?$/)
  if (!m) return null
  return {
    imdbId: m[1],
    season: m[2] !== undefined ? Number(m[2]) : null,
    episode: m[3] !== undefined ? Number(m[3]) : null,
  }
}

function langCodes(langs) {
  const out = []
  for (const raw of String(langs || '').toLowerCase().split(/[,+\s]+/)) {
    if (!raw) continue
    const code = LANG_TO_CODE[raw] || (/^[a-z]{2}$/.test(raw) ? raw.toUpperCase() : null)
    if (code && !out.includes(code)) out.push(code)
  }
  return out.length ? out : ['EN']
}

function norm(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}

/** How well a subtitle file matches the release being played (0..1). */
function releaseScore(filename, subName) {
  const a = new Set(norm(filename).split(' ').filter(t => t.length > 2))
  const b = new Set(norm(subName).split(' ').filter(t => t.length > 2))
  if (!a.size || !b.size) return 0
  let shared = 0
  for (const t of a) if (b.has(t)) shared++
  return shared / Math.max(a.size, b.size)
}

/**
 * Fetch subtitles for a video. Returns [{ id, url, lang, _score }] —
 * direct .srt URLs, season packs filtered to the requested episode.
 */
async function fetchSubtitles({ apiKey, imdbId, type, season, episode, langs, filename, limit = 12, timeoutMs = 10000 }) {
  if (!apiKey || !imdbId) return []
  const params = new URLSearchParams({
    api_key: apiKey,
    imdb_id: imdbId,
    type: type === 'series' ? 'tv' : 'movie',
    languages: langCodes(langs).join(','),
    unpack: '1',
    hi: '1',
    client: 'stremio',
    subs_per_page: '30',
  })
  if (type === 'series' && season != null) {
    params.set('season_number', String(season))
    params.set('episode_number', String(episode != null ? episode : 1))
  }

  const res = await fetch(`${SUBDL_API}?${params.toString()}`, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: 'application/json', 'user-agent': UA },
  })
  if (!res.ok) throw new Error(`subdl HTTP ${res.status}`)
  const body = await res.json()
  if (!body || body.status !== true || !Array.isArray(body.subtitles)) return []

  const out = []
  const seen = new Set()
  for (const sub of body.subtitles) {
    for (const f of (sub.unpack_files || [])) {
      // season packs contain every episode — keep only the one being played
      if (type === 'series' && episode != null && f.episode != null && Number(f.episode) !== Number(episode)) continue
      if (!f.url || seen.has(f.url)) continue
      seen.add(f.url)
      const subName = `${f.release_name || ''} ${f.name || ''}`
      out.push({
        id: f.name || f.release_name || 'subtitle',
        url: f.url.startsWith('http') ? f.url : SUBDL_DL + f.url,
        lang: CODE_TO_STREMIO[String(f.language || 'EN').toUpperCase()] || 'eng',
        _score: releaseScore(filename, subName),
      })
    }
  }

  out.sort((a, b) => b._score - a._score)
  return out.slice(0, limit).map(({ id, url, lang, _score }) => ({ id, url, lang, _score }))
}

/** Re-rank a fetched subtitle list against one specific stream file. */
function rankSubtitles(subs, filename) {
  return [...subs]
    .map(s => ({ ...s, _score: releaseScore(filename, `${s.id}`) || s._score }))
    .sort((a, b) => b._score - a._score)
    .map(({ id, url, lang }) => ({ id, url, lang }))
}

module.exports = { fetchSubtitles, rankSubtitles, parseVideoId, langCodes, releaseScore, LANG_TO_CODE, CODE_TO_STREMIO }
