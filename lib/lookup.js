/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright 2026 The Radio Covers contributors
 *
 * The album cover of a song, from the iTunes catalogue and then MusicBrainz with its Cover Art
 * Archive (no account or key needed for either). iTunes first: its covers are the labels' full
 * artwork. MusicBrainz is open data kept by a foundation, and marks compilations and DJ mixes,
 * so the song's own single or album is found instead of a compilation. Only artist and title
 * (or album) are sent. A result counts only when its artist and title both match the song, in
 * either order, so a wrong guess of the order is corrected and an unrelated album is never shown.
 */
'use strict';

const TIMEOUT_MS = 6000;
// For comparing: letters and digits of any script, without accents; letters that have no accent to
// take off by their usual spelling (BLØF = BLOF), and Xmas = Christmas
const PLAIN = { ø: 'o', æ: 'ae', œ: 'oe', ß: 'ss', đ: 'd', ð: 'd', ł: 'l', þ: 'th', ı: 'i' };
const norm = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
	.replace(/[øæœßđðłþı]/g, (c) => PLAIN[c]).replace(/\bx-?mas\b/g, 'christmas').replace(/&/g, 'and').replace(/[^\p{L}\p{N}]/gu, '');
const like = (x, y) => !!x && !!y && (x === y || (Math.min(x.length, y.length) >= 4 && (x.includes(y) || y.includes(x))));

// The answer, null for none, or BUSY when the service says it is too busy now (503)
const BUSY = {};
async function getJson(url, fetchFn, headers, timeout) {
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), timeout || TIMEOUT_MS);
	try {
		const r = await fetchFn(url, { signal: ctrl.signal, headers: Object.assign({ 'Accept': 'application/json' }, headers) });
		if (r.status === 503) { return BUSY; }
		return r.ok ? await r.json() : null;
	} catch (e) {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

// The best result whose artist and title match the song: the given order first, then the
// other way round (the order of a stream title is sometimes a guess)
// The hit carries its rank (0 = the song itself on its own album; higher = a live version, a
// remix, a compilation ...), so the caller can ask another catalogue for something better
function best(results, artist, title) {
	return matches(results, artist, title)[0] || null;
}

// All results whose artist and title match, best first, each with its rank
function matches(results, artist, title) {
	const pick = (a, t) => ranked(results, t, a).filter((x) => like(norm(x.artist), norm(a)) && like(norm(x.title), norm(t)))
		.map((x) => Object.assign({}, x, { rank: rank(x, t, a) }));
	const asGiven = pick(artist, title);
	return asGiven.length ? asGiven : pick(title, artist);
}

// MusicBrainz asks for at most one request a second and a name with a contact: the plugin's
// own address, never the listener's
const MB = 'https://musicbrainz.org/ws/2/';
const MB_HEADERS = { 'User-Agent': 'ExtendedCoverFinder/' + require('../package.json').version + ' ( https://github.com/Perjan-smul/volumio-radio-covers )' };
let mbNext = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// MusicBrainz is often too busy to search, and slow: patient asks again twice, well apart, not to
// add to its load (a song lasts minutes, so its cover may come late); otherwise there is one try
async function mbJson(path, fetchFn, patient) {
	const waits = patient ? (process.env.ECF_MB_WAITS || '10000,60000').split(',').map(Number) : [];
	for (const wait of [0].concat(waits)) {
		if (wait) { await sleep(wait); }
		const now = Date.now();
		const at = Math.max(now, mbNext);
		mbNext = at + Number(process.env.ECF_MB_GAP || 1100);
		if (at > now) { await sleep(at - now); }
		const j = await getJson(MB + path, fetchFn, MB_HEADERS, 15000);
		if (j !== BUSY) { return j; }
	}
	return null;
}
const mbQuote = (s) => '"' + String(s).replace(/["\\]/g, ' ') + '"';
const credit = (ac) => (Array.isArray(ac) ? ac.map((c) => (c.name || '') + (c.joinphrase || '')).join('') : '');

// The cover of a release group, when the Cover Art Archive has one (it redirects to the image)
const caaUrl = (id) => 'https://coverartarchive.org/release-group/' + id + '/front-500';
async function hasCover(id, fetchFn) {
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
	try {
		const r = await fetchFn(caaUrl(id), { method: 'HEAD', redirect: 'manual', signal: ctrl.signal });
		return r.status >= 200 && r.status < 400;
	} catch (e) {
		return false;
	} finally {
		clearTimeout(timer);
	}
}
async function firstWithCover(hits, fetchFn) {
	const seen = new Set();
	for (const hit of hits) {
		if (seen.has(hit.id)) { continue; }
		seen.add(hit.id);
		if (seen.size > 3) { break; }
		if (await hasCover(hit.id, fetchFn)) { return Object.assign(hit, { url: caaUrl(hit.id), source: 'MusicBrainz' }); }
	}
	return null;
}

// The song on an official single, EP or album of its own: never a compilation, DJ mix or
// soundtrack of others, which MusicBrainz marks (other catalogues do not)
// One request for all: the artists as sent or only the first, and the other way round
async function musicbrainz(names, title, fetchFn, patient) {
	const pairs = names.map((n) => [n, title]).concat([[title, names[0]]]);
	const query = pairs.map(([a, t]) => '(artist:' + mbQuote(a) + ' AND recording:' + mbQuote(t) + ')').join(' OR ');
	const j = await mbJson('recording?fmt=json&limit=50&query=' + encodeURIComponent(query), fetchFn, patient);
	const seen = [];
	for (const rec of (j && Array.isArray(j.recordings) ? j.recordings : [])) {
		for (const rel of (rec.releases || [])) {
			const rg = rel['release-group'] || {};
			const own = ['Album', 'Single', 'EP'].includes(rg['primary-type']) && !(rg['secondary-types'] || []).length;
			if (rg.id && own && (!rel.status || rel.status === 'Official')) { seen.push({ artist: credit(rec['artist-credit']), title: rec.title, album: rg.title, id: rg.id }); }
		}
	}
	for (const name of names) {
		const hit = await firstWithCover(matches(seen, name, title), fetchFn);
		if (hit) { return hit; }
	}
	return null;
}

// From this rank on, a hit is another recording than the song asked for (see rank())
// (3 is the song itself with more artists named: "HUGEL, Topic & Arash" for Hugel)
const OTHER_RECORDING = 4;

// Lower is better: the song itself (not a live version or remix) by the artist alone (not a
// duet or a cover with others), on its own album (not a singles collection, best-of or
// compilation; a plain album before a deluxe edition)
function rank(r, title, artist) {
	let n = 0;
	if (norm(plainTitle(r.title)) !== norm(plainTitle(title))) { n += 4; }
	if (artist && norm(r.artist) !== norm(artist) && norm(r.artist) !== norm(firstArtist(artist))) { n += 3; }
	if (/\b(singles|best of|greatest|hits|collection|anthology|essentials?|top \d+|live)\b/i.test(r.album || '') || r.compilation) { n += 2; }
	if (/\b(deluxe|anniversary|remaster(ed)?|expanded|edition)\b/i.test(r.album || '')) { n += 1; }
	return n;
}
// Equal ranks: the catalogue's own order (its relevance, i.e. the best-known version)
const ranked = (results, title, artist) => results.map((r, i) => [rank(r, title, artist), i, r]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((x) => x[2]);

// The title without a featured artist or a neutral version note: "(Full Length Version)",
// "(Edited Version)", "(Single Version)", "(Radio Edit)", "(Remastered 2009)", "- 2011 Remaster".
// Live versions, remixes and acoustic versions stay different songs.
const plainTitle = (t) => withoutFeat(t)
	.replace(/\s*[([]([^)\]]*\b(version|edit|remaster(ed)?|mono|stereo)\b[^)\]]*)[)\]]/ig, (m, inner) => (/\b(live|remix|acoustic|demo|instrumental|mix)\b/i.test(inner) ? m : ''))
	.replace(/\s+-\s+[^-]*\b(remaster(ed)?|version|edit|mono|stereo)\b[^-]*$/i, (m) => (/\b(live|remix|acoustic|demo|instrumental|mix)\b/i.test(m) ? m : ''))
	.trim();

// A title without a featured artist: "Mas Que Nada (feat. The Black Eyed Peas)" -> "Mas Que Nada"
const withoutFeat = (t) => String(t || '').replace(/\s*[([](feat\.?|ft\.?|featuring|with)\s[^)\]]*[)\]]/ig, '').replace(/\s+(feat\.?|ft\.?|featuring)\s.*$/i, '').trim();

async function itunes(artist, title, fetchFn, country) {
	const store = /^[A-Z]{2}$/.test(country || '') ? '&country=' + country : '';
	const j = await getJson('https://itunes.apple.com/search?media=music&entity=song&limit=10' + store + '&term=' + encodeURIComponent(artist + ' ' + title), fetchFn);
	const results = (j && Array.isArray(j.results) ? j.results : []).filter((x) => x.artworkUrl100)
		.map((x) => ({ artist: x.artistName, title: x.trackName, album: x.collectionName, url: x.artworkUrl100.replace(/\/\d+x\d+bb\./, '/1000x1000bb.'),
			compilation: !!x.collectionArtistName && x.collectionArtistName !== x.artistName}));
	const hit = best(results, artist, title);
	return hit ? Object.assign(hit, { source: 'iTunes' }) : null;
}

// The first of several artists: "Robin Thicke & Pharrell" -> "Robin Thicke"
const firstArtist = (a) => String(a).split(/\s+(?:&|and|x|vs\.?|feat\.?|ft\.?|featuring|with)\s+|\s*,\s*/i)[0].trim();

// { url, artist, title, album, source } or null
async function lookupCover(artist, title, opts) {
	const fetchFn = (opts && opts.fetch) || globalThis.fetch;
	if (!artist || !title || typeof fetchFn !== 'function') { return null; }
	// Several artists ("Hugel & Topic & Arash & Daecolm") also by the first alone: the catalogues
	// often name them otherwise
	const first = firstArtist(artist);
	const names = first.length > 1 && first !== artist ? [artist, first] : [artist];
	// iTunes first (the labels' full artwork), in the store of the listener's country, where the
	// catalogue of that country's artists is complete (the US store lacks many Dutch songs). When
	// iTunes has nothing, or only another recording (a live version, a remix),
	// MusicBrainz may have the song itself. Not for a mere album kind (a deluxe edition, a
	// "collection"): iTunes' own album is as good there.
	let it = null;
	for (const name of names) {
		it = it || await itunes(name, title, fetchFn, opts && opts.country);
	}
	if (it && it.rank < OTHER_RECORDING) { return it; }
	const mb = await musicbrainz(names, title, fetchFn, !it);
	if (!it) { return mb; }
	return mb && mb.rank < it.rank ? mb : it;
}

// The cover of an album (own music files): by artist and album, iTunes first in the listener's
// store, then MusicBrainz. A result counts only when its artist and album both match; an album with
// exactly that name wins over a deluxe edition or a reissue with a longer name.
async function lookupAlbumCover(artist, album, opts) {
	const fetchFn = (opts && opts.fetch) || globalThis.fetch;
	if (!artist || !album || typeof fetchFn !== 'function') { return null; }
	const country = opts && opts.country;
	const store = /^[A-Z]{2}$/.test(country || '') ? '&country=' + country : '';
	const j = await getJson('https://itunes.apple.com/search?media=music&entity=album&limit=10' + store + '&term=' + encodeURIComponent(artist + ' ' + album), fetchFn);
	const fromItunes = (j && Array.isArray(j.results) ? j.results : []).filter((x) => x.artworkUrl100)
		.map((x) => ({ artist: x.artistName, album: x.collectionName, url: x.artworkUrl100.replace(/\/\d+x\d+bb\./, '/1000x1000bb.'), source: 'iTunes' }));
	const hit = bestAlbum(fromItunes, artist, album);
	if (hit) { return hit; }
	// MusicBrainz: any kind of album here, a compilation too: it is the album the listener has
	const m = await mbJson('release-group?fmt=json&limit=10&query=' + encodeURIComponent('artist:' + mbQuote(artist) + ' AND releasegroup:' + mbQuote(album)), fetchFn, true);
	const fromMb = (m && Array.isArray(m['release-groups']) ? m['release-groups'] : [])
		.map((x) => ({ artist: credit(x['artist-credit']), album: x.title, id: x.id }));
	return firstWithCover(albumFits(fromMb, artist, album), fetchFn);
}

function bestAlbum(results, artist, album) {
	return albumFits(results, artist, album)[0] || null;
}

// Results whose artist and album match: an album of exactly that name first
function albumFits(results, artist, album) {
	const na = norm(artist), nb = norm(plainTitle(album));
	const fits = results.filter((x) => like(norm(x.artist), na) && like(norm(plainTitle(x.album)), nb));
	return fits.filter((x) => norm(plainTitle(x.album)) === nb).concat(fits.filter((x) => norm(plainTitle(x.album)) !== nb));
}

module.exports = { lookupCover, lookupAlbumCover, norm };
