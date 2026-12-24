// Unit tests for the merge/rank core — no network needed.
const assert = require('assert')
const { mergeStreams, parseSize, qualityTier, dedupeKey, resolveConfig, isAdult } = require('./addon')

const cfg = resolveConfig({})

const mk = (name, size, extra = {}) => ({
  name,
  description: `${extra.filename || name}\n📦 ${(size / 1e9).toFixed(1)} GB`,
  url: `https://example.com/${encodeURIComponent(name)}`,
  behaviorHints: { filename: extra.filename || name, ...(extra.bh || {}) },
})

// 1. quality tier parsing
assert.strictEqual(qualityTier(mk('X', 1e9, { filename: 'Movie.2024.2160p.mkv' })), 5)
assert.strictEqual(qualityTier(mk('X', 1e9, { filename: 'Movie.2024.4K.mkv' })), 5)
assert.strictEqual(qualityTier(mk('X', 1e9, { filename: 'Movie.2024.1080p.mkv' })), 4)
assert.strictEqual(qualityTier(mk('X', 1e9, { filename: 'Movie.2024.720p.mkv' })), 3)
assert.strictEqual(qualityTier(mk('X', 1e9, { filename: 'Movie.2024.CAM.mkv' })), 0)

// 2. size parsing: behaviorHints wins, 📦 description is the fallback
assert.strictEqual(parseSize(mk('X', 5e9)), 5e9)
assert.strictEqual(parseSize({ name: 'X', description: 'file.mkv\n📦 12.4 GB' }), 12400000000)

// 3. dedupe: same filename + size from both sources -> one survives, easynews preferred
const shared = 'Movie.2024.1080p.BluRay.X264-GRP.mkv'
const groups = [
  { source: 'torrentclaw', streams: [mk('TC', 8e9, { filename: shared }), mk('TC-only', 2e9, { filename: 'Other.2024.720p.mkv' })] },
  { source: 'easynews', streams: [mk('EN', 8e9, { filename: shared }), mk('EN-only', 6e9, { filename: 'Another.2024.2160p.mkv' })] },
]
const out = mergeStreams(groups, cfg)
assert.strictEqual(out.length, 3, `expected 3 unique streams, got ${out.length}`)
assert.ok(out.some(s => (s.behaviorHints.filename === shared)), 'shared file kept')
// easynews wins the duplicate
const dupes = out.filter(s => s.behaviorHints.filename === shared)
assert.strictEqual(dupes.length, 1, 'duplicate collapsed')
assert.strictEqual(dupes[0].name, 'EN', 'easynews preferred on duplicate')

// 4. ranking: 2160p first, then 1080p, then 720p
assert.strictEqual(out[0].behaviorHints.filename, 'Another.2024.2160p.mkv')
assert.strictEqual(out[1].behaviorHints.filename, shared)
assert.strictEqual(out[2].behaviorHints.filename, 'Other.2024.720p.mkv')

// 5. videoSize injected when upstream didn't set it
assert.strictEqual(out[0].behaviorHints.videoSize, 6e9)

// 6. bingeGroup set per tier
assert.strictEqual(out[0].behaviorHints.bingeGroup, 'combo-2160p')
assert.strictEqual(out[2].behaviorHints.bingeGroup, 'combo-720p')

// 6b. tolerant dedupe: same release + byte-level skew between indexers -> one stream
const skewed = mergeStreams([
  { source: 'torrentclaw', streams: [mk('TC', 14302241096, { filename: 'Avengers.Endgame.2019.2160p.UHD.BluRay.x265-TERMINAL.mkv' })] },
  { source: 'easynews', streams: [mk('EN', 14302907442, { filename: 'Avengers.Endgame.2019.2160p.UHD.BluRay.x265-TERMINAL.mkv' })] },
], cfg)
assert.strictEqual(skewed.length, 1, 'byte-level skew still collapses to one stream')
assert.strictEqual(skewed[0].name, 'EN', 'preferred source wins on a tolerant dupe')

// 6c. same generic name, very different sizes -> genuinely different files, both kept
const diffFiles = mergeStreams([
  { source: 'torrentclaw', streams: [mk('TC', 8.7e9, { filename: 'avengers.endgame.2019.mp4' })] },
  { source: 'easynews', streams: [mk('EN', 4.1e9, { filename: 'avengers.endgame.2019.mp4' })] },
], cfg)
assert.strictEqual(diffFiles.length, 2, 'same name + different sizes stays two streams')

// 6d. same name, one size unknown -> not merged (cannot confirm it is the same file)
const unknownSize = mergeStreams([
  { source: 'torrentclaw', streams: [{ name: 'TC', url: 'https://example.com/x', behaviorHints: { filename: 'Some.Movie.2020.mkv' } }] },
  { source: 'easynews', streams: [{ name: 'EN', url: 'https://example.com/y', description: 'Some.Movie.2020.mkv\n📦 2.0 GB', behaviorHints: { filename: 'Some.Movie.2020.mkv' } }] },
], cfg)
assert.strictEqual(unknownSize.length, 2, 'unknown size is not enough to merge')

// 7. maxPerQuality cap
const many = [{ source: 'easynews', streams: Array.from({ length: 10 }, (_, i) => mk(`s${i}`, (i + 1) * 1e9, { filename: `F${i}.2160p.mkv` })) }]
const capped = mergeStreams(many, resolveConfig({ maxPerQuality: 3 }))
assert.strictEqual(capped.length, 3, 'per-tier cap applied')
assert.strictEqual(capped[0].behaviorHints.videoSize, 10e9, 'cap keeps the biggest first')

// 8. friendly config -> upstream URLs (proxy mode mapping)
const friendly = resolveConfig({ en_username: 'alice', en_password: 's3cret', tc_url: 'https://tc.example/abc/manifest.json' })
assert.strictEqual(friendly.torrentclaw, 'https://tc.example/abc')
assert.strictEqual(friendly.en_username, 'alice', 'credentials preserved for the direct API path')
assert.strictEqual(friendly.en_password, 's3cret')

// 9. en_url (legacy/advanced) maps to the proxy upstream
const override = resolveConfig({ en_url: 'https://my-own.example/cfg/manifest.json' })
assert.strictEqual(override.easynews, 'https://my-own.example/cfg', 'en_url -> proxy upstream, /manifest.json stripped')

// 10. legacy keys still work (personal instance config.json style)
const legacy = resolveConfig({ easynews: 'https://en.example/a/manifest.json', torrentclaw: 'https://tc.example/b/manifest.json' })
assert.strictEqual(legacy.easynews, 'https://en.example/a')
assert.strictEqual(legacy.torrentclaw, 'https://tc.example/b')

// ---- direct Easynews API unit tests ----
const { buildQueries, matchesRequest, itemsToStreams, sanitizeQueryName } = require('./easynews')

// 11. query building
assert.deepStrictEqual(buildQueries('series', 'tt0944947:1:2', { name: 'Game of Thrones' }),
  ['Game of Thrones S01E02', 'Game of Thrones 1x02'])
assert.deepStrictEqual(buildQueries('movie', 'tt1375666', { name: 'Inception', releaseInfo: '(2010)' }),
  ['Inception 2010', 'Inception'])
assert.deepStrictEqual(buildQueries('movie', 'tt1', { name: '' }), [], 'no title -> no queries')

// 11b. query sanitization — ":" & friends make Easynews return an empty 0-byte body
assert.deepStrictEqual(buildQueries('movie', 'tt4154796', { name: 'Avengers: Endgame', releaseInfo: '(2019)' }),
  ['Avengers Endgame 2019', 'Avengers Endgame'], 'colon stripped from movie query')
assert.deepStrictEqual(buildQueries('series', 'tt7631058:3:1', { name: 'The Lord of the Rings: The Rings of Power' }),
  ['The Lord of the Rings The Rings of Power S03E01', 'The Lord of the Rings The Rings of Power 3x01'])
assert.strictEqual(sanitizeQueryName('Face/Off'), 'Face Off')
assert.strictEqual(sanitizeQueryName('What If...?'), 'What If...')
assert.strictEqual(sanitizeQueryName('[REC]'), 'REC')
assert.strictEqual(sanitizeQueryName('Inception \u2013 2010'), 'Inception 2010')
assert.strictEqual(sanitizeQueryName('Nine\u00a0\u00a0Lives'), 'Nine Lives')
console.log('query sanitization: 7 cases ok')

// 12. strict matching: wrong episode must not pass
const meta = { name: 'Game of Thrones' }
assert.ok(matchesRequest('Game.of.Thrones.S01E02.1080p.BluRay', 'series', 'tt0944947:1:2', meta))
assert.ok(!matchesRequest('Game.of.Thrones.S01E07.German.1080p.BluRay', 'series', 'tt0944947:1:2', meta), 'wrong episode filtered')
assert.ok(matchesRequest('game.of.thrones.1x02.720p', 'series', 'tt0944947:1:2', meta), '1x02 form accepted')
assert.ok(matchesRequest('www.UIndex.org - Game.of.Thrones.S01E02.1080p', 'series', 'tt0944947:1:2', meta), 'site prefix tolerated')
assert.ok(!matchesRequest('Game.of.Leopard.Thrones.S01E02.GERMAN.DOKU', 'series', 'tt0944947:1:2', meta), 'different show filtered (contiguity)')
assert.ok(!matchesRequest('The.Kingdom.The.Worlds.Most.Powerful.Prince.S01E02.Game.of.Thrones.1080p', 'series', 'tt0944947:1:2', meta), 'title buried in the middle filtered (position)')
assert.ok(matchesRequest('Inception.2010.1080p.BluRay', 'movie', 'tt1375666', { name: 'Inception' }))
assert.ok(!matchesRequest('Inception.2010.Sample.mkv', 'movie', 'tt1375666', { name: 'Inception' }), 'samples filtered')

// 13. items -> streams: auth via proxyHeaders, never in the URL
const mkItem = (fn, over = {}) => ({
  fn, extension: '.mkv', hash: 'abc123', id: '0001', size: 5e9, runtime: 7200,
  height: '1080', width: '1920', vcodec: 'HEVC', acodec: 'EAC3', timestamp: Math.floor(Date.now() / 1000) - 86400,
  alangs: ['eng'], slangs: ['eng'], passwd: '', ...over,
})
const streams = itemsToStreams(
  [mkItem('Inception.2010.1080p.BluRay'), mkItem('Inception.2010.Sample.mkv'), mkItem('Other.Movie.2019')],
  { downURL: 'https://members.easynews.com/dl', dlFarm: 'auto', dlPort: 443 },
  'Basic dXNlcjpwYXNz',
  { type: 'movie', id: 'tt1375666', meta: { name: 'Inception' } })
assert.strictEqual(streams.length, 1, 'sample and wrong-title filtered')
const s0 = streams[0]
assert.strictEqual(s0.behaviorHints.videoSize, 5e9)
assert.strictEqual(s0.behaviorHints.notWebReady, true)
assert.strictEqual(s0.behaviorHints.proxyHeaders.request.Authorization, 'Basic dXNlcjpwYXNz')
assert.ok(!s0.url.includes('Basic'), 'no auth material in the URL')
assert.ok(s0.url.includes('members.easynews.com/dl/auto/443/abc123.mkv'))
assert.strictEqual(s0.behaviorHints.filename, 'Inception.2010.1080p.BluRay.mkv')
assert.strictEqual(itemsToStreams(
  [{ ...mkItem('Inception.2010.1080p'), hash: undefined }],
  { downURL: 'https://members.easynews.com/dl', dlFarm: 'auto', dlPort: 443 },
  'Basic dXNlcjpwYXNz',
  { type: 'movie', id: 'tt1375666', meta: { name: 'Inception' } }).length, 0, 'no download hash -> dropped')

// ---- stream options ----
const { mergeStreams: ms } = require('./addon')
const mkStream = (name, size, extra = {}) => ({
  name,
  description: `${extra.filename || name}\n📦 ${(size / 1e9).toFixed(1)} GB  🌐 ${extra.lang || 'eng'}`,
  url: 'https://example.com/x',
  behaviorHints: { filename: extra.filename || name },
})
const optGroups = [{ source: 'easynews', streams: [
  mkStream('A 2160p', 80e9, { filename: 'A.2024.2160p.mkv', lang: 'eng' }),
  mkStream('B 1080p', 20e9, { filename: 'B.2024.1080p.mkv', lang: 'ger' }),
  mkStream('C 720p', 4e9, { filename: 'C.2024.720p.mkv', lang: 'ger' }),
  mkStream('D 1080p', 2e9, { filename: 'D.2024.1080p.mkv', lang: 'multi' }),
] }]

// 14. quality filter
const q1 = ms(optGroups, resolveConfig({ qualities: '1080p' }))
assert.strictEqual(q1.length, 2, 'quality filter keeps only 1080p tier')
assert.ok(q1.every(s => s.behaviorHints.filename.includes('1080p')))

// 15. size bounds
const q2 = ms(optGroups, resolveConfig({ maxSizeGb: 10 }))
assert.strictEqual(q2.length, 2, 'max size drops the big files')
const q3 = ms(optGroups, resolveConfig({ minSizeGb: 10 }))
assert.strictEqual(q3.length, 2, 'min size drops the small files')

// 16. preferred language floats up (multi counts as a match)
const q4 = ms(optGroups, resolveConfig({ prefLang: 'english' }))
assert.deepStrictEqual(q4.map(s => s.behaviorHints.filename),
  ['A.2024.2160p.mkv', 'D.2024.1080p.mkv', 'B.2024.1080p.mkv', 'C.2024.720p.mkv'],
  'english + multi float above german; then quality order inside each group')

// 17. strict-match flag survives resolveConfig
assert.strictEqual(resolveConfig({}).strictMatch, true, 'strict on by default')
assert.strictEqual(resolveConfig({ strictMatch: false }).strictMatch, false, 'explicit false honored')
assert.strictEqual(resolveConfig({ strictMatch: 'off' }).strictMatch, false, 'checkbox-style off honored')

// ---- subtitles ----
const { parseVideoId, langCodes, rankSubtitles } = require('./subdl')

// 18. video id parsing
assert.deepStrictEqual(parseVideoId('tt0944947:1:2'), { imdbId: 'tt0944947', season: 1, episode: 2 })
assert.deepStrictEqual(parseVideoId('tt1375666'), { imdbId: 'tt1375666', season: null, episode: null })
assert.strictEqual(parseVideoId('not-an-id'), null)

// 19. language mapping
assert.deepStrictEqual(langCodes('english,spanish'), ['EN', 'ES'])
assert.deepStrictEqual(langCodes(''), ['EN'], 'empty falls back to EN')

// 20. release-matched subtitles rank first
const subs = [
  { id: 'Inception.2010.DVDRip.XviD-ViSiON.srt', url: 'https://dl.subdl.com/a', lang: 'eng' },
  { id: 'Inception.2010.1080p.BluRay.x264-GROUP.srt', url: 'https://dl.subdl.com/b', lang: 'eng' },
]
const ranked = rankSubtitles(subs, 'Inception.2010.1080p.BluRay.x264-GROUP.mkv')
assert.strictEqual(ranked[0].url, 'https://dl.subdl.com/b', 'exact-release subtitle ranks first')
assert.deepStrictEqual(Object.keys(ranked[0]).sort(), ['id', 'lang', 'url'], 'no internal fields leak')

console.log('all merge/rank tests passed')

// 25. Adult-content filter — PUBLISHED addon must never serve XXX releases.
//     The horror movie "Breeders" is a known false-positive magnet for XXX releases.

// legit horror "Breeders" releases — must NOT be flagged
assert.strictEqual(isAdult(mkStream('Breeders.2026.1080p.WEB-DL.x264-GRP.mkv', 5e9)), false)
assert.strictEqual(isAdult(mkStream('Breeders.2026.2160p.BluRay.Remux.HEVC.Atmos', 8e9)), false, 'legit release')
assert.strictEqual(isAdult(mkStream('Breeders.S01E03.720p.WEB-DL.x264', 2e9)), false, 'legit series episode')

// adult releases that matched "Breeders" — must ALL be blocked
assert.strictEqual(isAdult(mkStream('Breeders.2026.XXX.1080p.MP4-KTR', 5e9)), true, 'xxx tag')
assert.strictEqual(isAdult(mkStream('Breeders.Milf.Brazzers.1080p', 5e9)), true, 'milf + brazzers')
assert.strictEqual(isAdult(mkStream('Breeders.Step-Sister.Pornhub.XXX', 5e9)), true, 'step-sis + pornhub')
assert.strictEqual(isAdult(mkStream('Breeders.Bangbros.21.07.06.480p', 5e9)), true, 'bangbros')
assert.strictEqual(isAdult(mkStream('Breeders.Hentai.1080p', 5e9)), true, 'hentai')
assert.strictEqual(isAdult(mkStream('Some.Movie.18+.Uncensored.720p', 5e9)), true, '18+')
assert.strictEqual(isAdult(mkStream('Movie.NSFW.WEB-DL', 5e9)), true, 'nsfw')

// sanity: common mainstream titles must not trip the filter
for (const safe of ['Inception.2010.1080p', 'Dune.2021.4K.BluRay', 'The.Batman.2022.2160p.Remux', 'Silo.S02E10.1080p']) {
  assert.strictEqual(isAdult(mkStream(safe, 5e9)), false, 'must not flag ' + safe)
}

// 26. Adult filter v2 — real leaks seen on the live addon, plus false-positive guards.
const ADULT_MUST_BLOCK = [
  'Breeders_XXX_1080p',
  'BreedersXXX.1080p.WEB',
  'exploitedteens.21.07.06.river.mp4',
  'jayspov.21.07.06.mia.river.mp4',
  'bangpov.21.07.06.mia.river.mp4',
  'SEX THERAPIST LONDON RIVER.mp4',
  'analAF - London River.mkv',
  'anal Breeders.avi 480p',
  'Breeders.Porn.720p',
  'Breeders.Pornstar.1080p',
  'River.Blowjob.1080p',
  'River.Milf.1080p',
  'Breeders.Stepsis.2026.1080p',
  'Breeders.Vixen.2026.1080p',
  'Breeders.Mofos.1080p',
  'Breeders.Anal.2026.1080p',
]
const ADULT_MUST_PASS = [
  'Breeders.2026.1080p.WEB-DL.x264-GRP.mkv',
  'River.2026.1080p.WEB-DL.x264',
  'London.River.2009.1080p.BluRay.x264',
  'Canal.Street.2010.1080p',
  'Analyze.This.1999.1080p',
  'Milford.Sound.2010.1080p',
  'Poverty.Line.2020.1080p',
  'The.Naked.Gun.2025.1080p',
  'Hardcore.Henry.2015.1080p',
  'BBC.Planet.Earth.S01E01.1080p',
  'Sex.Education.S04E01.1080p.WEB',
  'Sex.and.the.City.2008.1080p',
  'xXx.Return.of.Xander.Cage.2017.1080p',
  'Step.Brothers.2008.1080p',
  'Stepfather.2009.1080p',
  'Mystic.River.2003.1080p',
  'Breeders.1986.DVDRip.XviD',
]
for (const n of ADULT_MUST_BLOCK) assert.strictEqual(isAdult(mkStream(n, 1e9)), true, 'must block: ' + n)
for (const n of ADULT_MUST_PASS) assert.strictEqual(isAdult(mkStream(n, 1e9)), false, 'must pass: ' + n)
console.log('adult filter v2: ' + (ADULT_MUST_BLOCK.length + ADULT_MUST_PASS.length) + ' cases ok')

// 27. Adult filter v2.1 — studio prefixes seen in the live sweep + false-positive guards.
const ADULT_MUST_BLOCK_2 = [
  'Naughty.Office.London.River.2160p.mkv',   // live leak: studio word glued to a title
  'NaughtyOffice - London River.mp4',
  'Breeders.BBW.1080p',
  'River.Fucking.1080p',
  'Breeders.Tits.720p',
  'Breeders.Cum.1080p',
  'analfuck.river.mp4',
  'MILFHunter.River.1080p',
  'BlackedRaw.River.2021.1080p',
  'TushyRaw.River.2021.1080p',
]
const ADULT_MUST_PASS_2 = [
  'The.Hustler.1961.1080p',
  'Wicked.2024.1080p.WEB-DL',
  'Pussy.Riot.A.Punk.Prayer.2013.1080p',
  'Lesbian.Vampire.Killers.2009.1080p',
  'Blacked.Out.2008.1080p',                  // 'blacked' alone is not a studio term
]
for (const n of ADULT_MUST_BLOCK_2) assert.strictEqual(isAdult(mkStream(n, 1e9)), true, 'must block: ' + n)
for (const n of ADULT_MUST_PASS_2) assert.strictEqual(isAdult(mkStream(n, 1e9)), false, 'must pass: ' + n)
console.log('adult filter v2.1: ' + (ADULT_MUST_BLOCK_2.length + ADULT_MUST_PASS_2.length) + ' cases ok')

// 28. Year rule — movie streams must carry the release year (one year either way).
const { yearMatches: yearMatchesFn } = require('./addon')
assert.strictEqual(yearMatchesFn(mkStream('Dune.2021.1080p.BluRay', 1e9), { year: 2021 }), true)
assert.strictEqual(yearMatchesFn(mkStream('Dune.1080p.BluRay', 1e9), { year: 2021 }), false, 'no year in name')
assert.strictEqual(yearMatchesFn(mkStream('Hardcore.Henry.2015.1080p', 1e9), { year: 2016 }), true, 'release-year slack')
assert.strictEqual(yearMatchesFn(mkStream('River.2027.WEB-DL', 1e9), { year: 2027 }), true)
assert.strictEqual(yearMatchesFn(mkStream('Breeders.1986.DVDRip', 1e9), { year: 2026 }), false, 'wrong year')
assert.strictEqual(yearMatchesFn(mkStream('Breeders.2014.XviD', 1e9), { year: 1986 }), false, 'wrong year')
assert.strictEqual(yearMatchesFn(mkStream('⚙️ status', 1e9), { year: 2026 }), true, 'status entries exempt')
assert.strictEqual(yearMatchesFn(mkStream('Dune 1080p', 1e9), {}), true, 'no year requested: rule off')
console.log('year rule: 8 cases ok')

// 29. Upstream URL normalization — bare TorrentClaw tokens + scheme-less hosts
const { normalizeUpstreamUrl } = require('./addon')
assert.strictEqual(normalizeUpstreamUrl('tc_deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'), 'https://torrentclaw.com/api/stremio/tc_deadbeefdeadbeefdeadbeefdeadbeefdeadbeef')
assert.strictEqual(normalizeUpstreamUrl('https://torrentclaw.com/api/stremio/tc_abc123/'), 'https://torrentclaw.com/api/stremio/tc_abc123')
assert.strictEqual(normalizeUpstreamUrl('https://addon.torrentclaw.com/xyz/manifest.json'), 'https://addon.torrentclaw.com/xyz')
assert.strictEqual(normalizeUpstreamUrl('addon.torrentclaw.com/xyz'), 'https://addon.torrentclaw.com/xyz')
assert.strictEqual(normalizeUpstreamUrl('http://127.0.0.1:7020'), 'http://127.0.0.1:7020')
assert.strictEqual(normalizeUpstreamUrl('EXAMPLEtoken-1234567890_abcdefghij'), 'https://torrentclaw.com/api/stremio/EXAMPLEtoken-1234567890_abcdefghij')
assert.strictEqual(normalizeUpstreamUrl(''), '')
console.log('url normalization: 7 cases ok')

// 30. Security: the response cache is scoped per user — cached streams embed
//     the user's Easynews Authorization header, so credentials must be in scope
const { cacheScope, upstreamBlockReason, scrubName } = require('./addon')
const scopeA = cacheScope(resolveConfig({ en_username: 'alice', en_password: 'pwA' }))
assert.notStrictEqual(scopeA, cacheScope(resolveConfig({ en_username: 'bob', en_password: 'pwB' })), 'different Easynews creds never share a cache entry')
assert.strictEqual(scopeA, cacheScope(resolveConfig({ en_username: 'alice', en_password: 'pwA' })), 'same config -> same scope')
assert.notStrictEqual(scopeA, cacheScope(resolveConfig({ en_username: 'alice', en_password: 'pwA', subdlKey: 'k1' })), 'subtitle settings are part of the scope')
console.log('cache scoping: 3 cases ok')

// 31. Security: user-supplied upstream URLs must never reach loopback/private hosts
const BLOCKED = ['http://127.0.0.1:7010', 'http://localhost:3000/x', 'http://192.168.1.10', 'http://10.0.0.5:8080', 'http://172.16.4.2', 'http://169.254.1.1', 'http://[::1]:8080', 'http://myaddon.internal', 'file:///etc/passwd', 'ftp://example.com/x', 'not a url']
const ALLOWED = ['https://torrentclaw.com/api/stremio/tc_deadbeef', 'https://combo.day-one-gear.com', 'http://example.com/addon', 'https://8.8.8.8/x']
for (const u of BLOCKED) assert.notStrictEqual(upstreamBlockReason(u), '', 'must block ' + u)
for (const u of ALLOWED) assert.strictEqual(upstreamBlockReason(u), '', 'must allow ' + u)
console.log('upstream URL guard: ' + (BLOCKED.length + ALLOWED.length) + ' cases ok')

// 32. Resolutions like 1920x1080 are not episode tags
const dimStream = { name: 'X', description: 'Movie.2020.1920x1080.mp4', url: 'https://example.com/d', behaviorHints: { filename: 'Movie.2020.1920x1080.mp4' } }
assert.strictEqual(ms([{ source: 'torrentclaw', streams: [dimStream] }], resolveConfig({}), { type: 'movie', id: 'tt7654321', year: 2020 }).length, 1, 'WxH resolution kept')
const tvStream = { name: 'X', description: 'Movie.2020.S04E03.1080p.mkv', url: 'https://example.com/t', behaviorHints: { filename: 'Movie.2020.S04E03.1080p.mkv' } }
assert.strictEqual(ms([{ source: 'torrentclaw', streams: [tvStream] }], resolveConfig({}), { type: 'movie', id: 'tt7654321', year: 2020 }).length, 0, 'episode file still dropped for a movie')
console.log('episode-vs-resolution: 2 cases ok')

// 33. ".ts" capture files are not telesync junk; a TS tag still ranks as junk
assert.strictEqual(qualityTier(mk('X', 1e9, { filename: 'Show.2019.1080i.HDTV.ts' })), 4, '.ts extension ranks by resolution')
assert.strictEqual(qualityTier(mk('X', 1e9, { filename: 'Movie.2026.TS.XviD.avi' })), 0, 'telesync tag still ranks last')
console.log('ts handling: 2 cases ok')

// 34. the upstream private-name scrub covers the description too
const scrubbed = scrubName({ name: 'Easynews++ 1080p', description: 'via Easynews++ upstream' })
assert.ok(!/easynews\+\+/i.test(scrubbed.name) && !/easynews\+\+/i.test(scrubbed.description), 'no Easynews++ anywhere user-facing')
console.log('name scrub: 1 case ok')

// 35. series year handling: an episode's air year inside the show's range is valid
assert.ok(matchesRequest('Breaking.Bad.S05E14.2013.1080p.BluRay', 'series', 'tt0903747:5:14', { name: 'Breaking Bad', releaseInfo: '2008–2013' }), 'in-range air year passes')
assert.ok(!matchesRequest('Breaking.Bad.S05E14.2021.1080p.BluRay', 'series', 'tt0903747:5:14', { name: 'Breaking Bad', releaseInfo: '2008–2013' }), 'out-of-range year still rejected')
console.log('series year range: 2 cases ok')
