/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright 2026 The Radio Covers contributors
 *
 * Tests without a player: the title rules, the lookup against a made-up iTunes / MusicBrainz,
 * and the plugin against a stand-in for Volumio's command router and state machine.
 *   node test/test.js            (add --live to also ask the real iTunes and MusicBrainz)
 */
'use strict';

const assert = require('assert');
// No pause between MusicBrainz requests, and hardly any before asking again when it is busy
process.env.ECF_MB_GAP = '0';
process.env.ECF_MB_WAITS = '1,1,1';
const { isSong, isAdBreak, splitStreamTitle, cleanForSearch } = require('../lib/meta');
const { lookupCover, lookupAlbumCover } = require('../lib/lookup');
const RadioCovers = require('../index');

let failures = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

// ---- Title rules
test('songs and not songs', () => {
	const songs = ['Ed Sheeran - Shape of You', 'Shape of You - ED SHEERAN', 'Adele - Spotlight', 'Good News - Mac Miller', 'a-ha - Take On Me'];
	const noise = ['dynamic_break_1', 'commercial-in', 'Commercial', 'Reclame', 'Qmusic', 'Qmusic - Non-stop', 'ANP - Nieuws', 'Song - Spot',
		'ADBREAK_END', 'Jingle Qmusic', 'Ed Sheeran - 2017', '-', '', 'Weather - Amsterdam', 'Just a title'];
	for (const t of songs) { assert.strictEqual(isSong(t, 'Qmusic'), true, t); }
	for (const t of noise) { assert.strictEqual(isSong(t, 'Qmusic'), false, t); }
});

test('weather, traffic and news words: not sure, the catalogue decides', () => {
	for (const t of ['Crowded House - Weather With You', 'Mac Miller - Good News', 'Traffic - Dear Mr. Fantasy', 'ANP - Nieuws']) {
		assert.strictEqual(isSong(t, 'Qmusic'), false, t);
		assert.strictEqual(isSong(t, 'Qmusic', true), true, t + ' (lenient)');
	}
	for (const t of ['Song - Spot', 'Qmusic - Reclame', 'dynamic_break_1', 'Qmusic']) { assert.strictEqual(isSong(t, 'Qmusic', true), false, t + ' (lenient)'); }
});

test('plugin: a weather, traffic or news word is a song only when the catalogue knows it', async () => {
	const catalogue = [{ artist: 'Crowded House', title: 'Weather With You', album: 'Woodface' }, { artist: 'Traffic', title: 'Dear Mr. Fantasy', album: 'Mr. Fantasy' }];
	const cr = fakeVolumio(radio('Crowded House - Weather With You'));
	const p = new RadioCovers({ coreCommand: cr, logger });
	p.config = { get: () => undefined, set() {} };
	const realFetch = globalThis.fetch;
	globalThis.fetch = fakeFetch(catalogue, []);
	const play = async (title) => { cr.state = radio(title); cr.volumioPushState(cr.stateMachine.getState()); await wait(50); return cr.pushed[cr.pushed.length - 1]; };
	try {
		await p.onStart();
		let s = await play('Crowded House - Weather With You');
		assert.strictEqual(s.albumart, caa('Woodface'), 'found: a song with its cover');
		assert.strictEqual(s.title, 'Weather With You - Crowded House');
		s = await play('Traffic - Dear Mr. Fantasy');
		assert.strictEqual(s.albumart, caa('Mr. Fantasy'), 'the band Traffic');
		const before = cr.pushed.length;
		s = await play('ANP - Nieuws');
		assert.strictEqual(s.title, 'ANP - Nieuws', 'not found: shown as the station sends it');
		assert.strictEqual(s.artist, 'Qmusic', 'the station below');
		assert.strictEqual(s.albumart, '/albumart?web=qmusic', 'station logo');
		assert.strictEqual(cr.pushed.length, before + 1, 'no second push');
		await p.onStop();
	} finally {
		globalThis.fetch = realFetch;
	}
});

test('ad breaks', () => {
	for (const t of ['dynamic_break_1', 'commercial-in', 'ADBREAK_END', 'Commercial', 'Reclame', 'Werbung', 'Qmusic - Reclame', 'Song - Spot']) { assert.strictEqual(isAdBreak(t), true, t); }
	for (const t of ['ANP - Nieuws', 'Jingle Qmusic', 'Adele - Spotlight', 'Qmusic']) { assert.strictEqual(isAdBreak(t), false, t); }
});

test('Title - ARTIST', () => {
	assert.deepStrictEqual(splitStreamTitle('Shape of You - ED SHEERAN'), { artist: 'Ed Sheeran', title: 'Shape of You', guessed: true });
	assert.deepStrictEqual(splitStreamTitle('Ed Sheeran - Shape of You'), { artist: 'Ed Sheeran', title: 'Shape of You', guessed: false });
	assert.deepStrictEqual(splitStreamTitle('ABBA - Waterloo'), { artist: 'ABBA', title: 'Waterloo', guessed: false });
	assert.strictEqual(cleanForSearch('Dance Monkey (Radio Edit) [Live]'), 'Dance Monkey');
	assert.strictEqual(cleanForSearch('Bad Habits feat. Someone'), 'Bad Habits');
});

// ---- Lookup against a made-up iTunes / MusicBrainz
// A cover in the made-up Cover Art Archive: the release group's id is the album's name
const caa = (album) => 'https://coverartarchive.org/release-group/' + encodeURIComponent(album) + '/front-500';
// MusicBrainz: songs { artist, title, album, type ('Album'), secondary ([]), cover (true) }
function fakeFetch(catalogue, log) {
	return async (url, opts) => {
		log.push(url);
		const u = new URL(url);
		if (u.hostname === 'musicbrainz.org') {
			const q = u.searchParams.get('query').toLowerCase();
			const hits = catalogue.filter((s) => q.includes(s.artist.toLowerCase()) || q.includes(s.title.toLowerCase().replace(/\s*\(.*\)$/, '')));
			const rg = (s) => ({ id: encodeURIComponent(s.album), title: s.album, 'primary-type': s.type || 'Album', 'secondary-types': s.secondary || [] });
			if (u.pathname.endsWith('/release-group')) {
				return { ok: true, status: 200, json: async () => ({ 'release-groups': hits.map((s) => Object.assign(rg(s), { 'artist-credit': [{ name: s.artist }] })) }) };
			}
			return { ok: true, status: 200, json: async () => ({ recordings: hits.map((s) => ({ title: s.title, score: 100, 'artist-credit': [{ name: s.artist }], releases: [{ status: 'Official', 'release-group': rg(s) }] })) }) };
		}
		if (u.hostname === 'coverartarchive.org') {
			const album = decodeURIComponent(u.pathname.split('/')[2]);
			const has = catalogue.some((s) => s.album === album && s.cover !== false);
			return { ok: has, status: has ? 307 : 404 };
		}
		if (u.hostname === 'itunes.apple.com') {
			return { ok: true, status: 200, json: async () => ({ results: [] }) };
		}
		return { ok: false, status: 404, json: async () => null };
	};
}
const CATALOGUE = [
	{ artist: 'Ed Sheeran', title: 'Shape of You', album: 'Divide' },
	{ artist: 'Progressive Breaks', title: 'Breaks Essentials', album: 'Progressive Breaks Essentials' },
];

test('lookup: right order', async () => {
	const hit = await lookupCover('Ed Sheeran', 'Shape of You', { fetch: fakeFetch(CATALOGUE, []) });
	assert.strictEqual(hit.album, 'Divide');
	assert.strictEqual(hit.source, 'MusicBrainz');
	assert.strictEqual(hit.url, caa('Divide'));
});

test('lookup: wrong guess of the order is corrected', async () => {
	const hit = await lookupCover('Shape of You', 'Ed Sheeran', { fetch: fakeFetch(CATALOGUE, []) });
	assert.strictEqual(hit && hit.album, 'Divide');
	assert.strictEqual(hit.artist, 'Ed Sheeran');
});

test('lookup: iTunes first, the song\'s own album before a compilation', async () => {
	const fetchFn = async (url) => {
		const u = new URL(url);
		if (u.hostname === 'itunes.apple.com') {
			return { ok: true, json: async () => ({ results: [
				{ artistName: 'U2', trackName: 'With or Without You', collectionName: 'The Best of 1980-1990', artworkUrl100: 'https://is1.example/best/100x100bb.jpg' },
				{ artistName: 'U2', trackName: 'With or Without You', collectionName: 'The Joshua Tree', artworkUrl100: 'https://is1.example/jt/100x100bb.jpg' },
			] }) };
		}
		throw new Error('MusicBrainz should not be asked');
	};
	const hit = await lookupCover('U2', 'With or Without You', { fetch: fetchFn });
	assert.strictEqual(hit.source, 'iTunes');
	assert.strictEqual(hit.album, 'The Joshua Tree');
	assert.strictEqual(hit.url, 'https://is1.example/jt/1000x1000bb.jpg');
});

test('shown names: catalogue order and spelling, never its longer or shorter names', () => {
	const shown = RadioCovers.shownNames;
	assert.deepStrictEqual(shown({ title: 'Mas Que Nada', artist: 'Sergio Mendes' }, { title: 'Mas Que Nada (feat. The Black Eyed Peas)', artist: 'Sergio Mendes' }),
		{ title: 'Mas Que Nada', artist: 'Sergio Mendes' });
	assert.deepStrictEqual(shown({ title: 'Ik Zing', artist: 'Zoë Livay & Snelle' }, { title: 'Ik Zing (feat. Snelle)', artist: 'Zoë Livay' }),
		{ title: 'Ik Zing', artist: 'Zoë Livay & Snelle' });
	assert.deepStrictEqual(shown({ title: 'Ed Sheeran', artist: 'Shape of You' }, { title: 'Shape of You', artist: 'Ed Sheeran' }),
		{ title: 'Shape of You', artist: 'Ed Sheeran' }, 'wrong guess of the order corrected');
});

test('names in capitals: McCartney and O\'Connor, Macklemore stays', () => {
	const { niceCase } = require('../lib/meta');
	assert.strictEqual(niceCase('PAUL MCCARTNEY'), 'Paul McCartney');
	assert.strictEqual(niceCase("SINEAD O'CONNOR"), "Sinead O'Connor");
	assert.strictEqual(niceCase('MACKLEMORE'), 'Macklemore');
	assert.strictEqual(niceCase('FLEETWOOD MAC'), 'Fleetwood Mac');
});

test('lookup: the artist\'s own recording before a duet on a compilation', async () => {
	const fetchFn = async (url) => {
		const u = new URL(url);
		if (u.hostname !== 'itunes.apple.com') { throw new Error('MusicBrainz should not be asked'); }
		return { ok: true, json: async () => ({ results: [
			{ artistName: 'Paul McCartney', trackName: 'Wonderful Christmastime (Full Length Version)', collectionName: 'McCartney II (Archive Collection)', artworkUrl100: 'https://is1.example/m2/100x100bb.jpg' },
			{ artistName: 'Paul McCartney, Jimmy Fallon & The Roots', trackName: 'Wonderful Christmastime', collectionName: 'Holidays Rule (Vol. 2)', collectionArtistName: 'Various Artists', artworkUrl100: 'https://is1.example/hr/100x100bb.jpg' },
		] }) };
	};
	const hit = await lookupCover('Paul Mccartney', 'Wonderful Christmastime', { fetch: fetchFn });
	assert.strictEqual(hit.album, 'McCartney II (Archive Collection)');
	assert.deepStrictEqual(RadioCovers.shownNames({ title: 'Wonderful Christmastime', artist: 'Paul Mccartney' }, hit),
		{ title: 'Wonderful Christmastime', artist: 'Paul McCartney' }, 'the catalogue\'s spelling, the stream\'s title');
});

test('lookup: the store of the listener\'s country, and MusicBrainz when iTunes has only a live version', async () => {
	const urls = [];
	const fetchFn = async (url) => {
		urls.push(url);
		const u = new URL(url);
		if (u.hostname === 'itunes.apple.com') {
			return { ok: true, json: async () => ({ results: [
				{ artistName: 'BLØF', trackName: 'Harder Dan Ik Hebben Kan (Live op Concert at SEA 2023)', collectionName: 'Live Op Concert At Sea 2023', artworkUrl100: 'https://is1.example/live/100x100bb.jpg' },
			] }) };
		}
		return fakeFetch([{ artist: 'BLØF', title: 'Harder Dan Ik Hebben Kan', album: 'Boven' }], [])(url);
	};
	const hit = await lookupCover('BLØF', 'Harder Dan Ik Hebben Kan', { fetch: fetchFn, country: 'NL' });
	assert.ok(urls[0].includes('country=NL'), 'Dutch iTunes store');
	assert.strictEqual(hit.source, 'MusicBrainz');
	assert.strictEqual(hit.album, 'Boven', 'the studio album, not the live one');
});

test('lookup: MusicBrainz never gives a compilation or DJ mix for a song', async () => {
	const log = [];
	const catalogue = [{ artist: 'ATC', title: 'Around the World', album: 'Sun Factory 2', secondary: ['Compilation', 'DJ-mix'] }];
	const hit = await lookupCover('ATC', 'Around the World', { fetch: fakeFetch(catalogue, log) });
	assert.strictEqual(hit, null, 'no cover rather than a wrong one');
	assert.ok(!log.some((u) => u.includes('coverartarchive')), 'the compilation\'s cover not even asked');
});

test('lookup: MusicBrainz release without a cover: the next one', async () => {
	const catalogue = [{ artist: 'Kensington', title: 'Carry On', album: 'Carry On', type: 'Single', cover: false },
		{ artist: 'Kensington', title: 'Carry On', album: 'Rivals' }];
	const hit = await lookupCover('Kensington', 'Carry On', { fetch: fakeFetch(catalogue, []) });
	assert.strictEqual(hit && hit.url, caa('Rivals'));
});

test('lookup: own album at MusicBrainz when iTunes lacks it, a compilation too', async () => {
	const catalogue = [{ artist: 'Various Artists', title: 'x', album: 'Top 2000 Editie 2024', secondary: ['Compilation'] }];
	const hit = await lookupAlbumCover('Various Artists', 'Top 2000 Editie 2024', { fetch: fakeFetch(catalogue, []) });
	assert.strictEqual(hit && hit.url, caa('Top 2000 Editie 2024'), 'the album the listener has');
	assert.strictEqual(hit.source, 'MusicBrainz');
});

test('lookup: MusicBrainz asked politely: its pace, a contact, again when busy', async () => {
	const times = [];
	const agents = [];
	let busy = 3;
	const base = fakeFetch(CATALOGUE, []);
	const fetchFn = async (url, opts) => {
		if (url.includes('musicbrainz.org')) {
			times.push(Date.now());
			agents.push(opts && opts.headers && opts.headers['User-Agent']);
			if (busy-- > 0) { return { ok: false, status: 503, json: async () => null }; }
		}
		return base(url, opts);
	};
	process.env.ECF_MB_GAP = '40';
	try {
		const [a, b] = await Promise.all([lookupCover('Ed Sheeran', 'Shape of You', { fetch: fetchFn }), lookupCover('Nobody', 'Nothing', { fetch: fetchFn })]);
		assert.strictEqual(a && a.album, 'Divide', 'found after busy answers');
		assert.strictEqual(b, null);
		assert.ok(times.length >= 3);
		const starts = times.slice().sort((x, y) => x - y);
		assert.ok(starts[1] - starts[0] >= 0 && Math.max(...times) - Math.min(...times) >= 35, 'not all at once');
		assert.ok(agents.every((x) => /^ExtendedCoverFinder\/\S+ \( https:\/\/github\.com\/Perjan-smul\/volumio-radio-covers \)$/.test(x)), 'the plugin\'s name and address only: ' + agents[0]);
	} finally {
		process.env.ECF_MB_GAP = '0';
	}
});

test('lookup: several artists sent, the catalogue names them otherwise: by the first', async () => {
	const catalogue = [{ artist: 'HUGEL, Topic & Arash', title: 'I Adore You (feat. Daecolm)', album: 'I Adore You', type: 'Single' }];
	const hit = await lookupCover('Hugel & Topic & Arash & Daecolm', 'I Adore You', { fetch: fakeFetch(catalogue, []) });
	assert.strictEqual(hit && hit.url, caa('I Adore You'));
	assert.strictEqual(await lookupCover('Hugel & Topic', 'Another Song', { fetch: fakeFetch(catalogue, []) }), null, 'the title still has to match');
});

test('lookup: a busy MusicBrainz: patient when iTunes has nothing, one try when it has something', async () => {
	let asked = 0;
	const itunes = [];
	const fetchFn = async (url) => {
		if (url.includes('itunes.apple.com')) { return { ok: true, status: 200, json: async () => ({ results: itunes }) }; }
		asked++;
		return { ok: false, status: 503, json: async () => null };
	};
	assert.strictEqual(await lookupCover('Hugel & Topic', 'I Adore You', { fetch: fetchFn }), null, 'gives up in the end');
	assert.strictEqual(asked, 4, 'one request and three more, for all names together');
	asked = 0;
	itunes.push({ artistName: 'HUGEL, Topic & Arash', trackName: 'I Adore You', collectionName: 'I Adore You - Single', artworkUrl100: 'https://is1.example/h/100x100bb.jpg' });
	const hit = await lookupCover('Hugel', 'I Adore You', { fetch: fetchFn });
	assert.strictEqual(hit && hit.source, 'iTunes');
	assert.strictEqual(asked, 0, 'the song itself, only more artists named: MusicBrainz not needed');
	itunes[0].trackName = 'I Adore You (Live)';
	assert.ok(await lookupCover('Hugel', 'I Adore You', { fetch: fetchFn }));
	assert.strictEqual(asked, 1, 'a live version: one try, the cover at hand is not held up');
});

test('lookup: several artists sent, iTunes names the first: the song itself, MusicBrainz not asked', async () => {
	const fetchFn = async (url) => {
		if (!url.includes('itunes.apple.com')) { throw new Error('MusicBrainz should not be asked'); }
		return { ok: true, status: 200, json: async () => ({ results: [{ artistName: 'Robin Thicke', trackName: 'Blurred Lines (feat. T.I. & Pharrell)', collectionName: 'Blurred Lines (Deluxe Version)', artworkUrl100: 'https://is1.example/bl/100x100bb.jpg' }] }) };
	};
	const hit = await lookupCover('Robin Thicke & Pharrell & T.I.', 'Blurred Lines', { fetch: fetchFn });
	assert.strictEqual(hit && hit.rank, 1);
});

test('lookup: other spellings and scripts of the same name', async () => {
	for (const [sent, title, artist, song] of [['Blof', 'Dansen Aan Zee', 'BLØF', 'Dansen Aan Zee'], ['Slade', 'Merry Christmas Everybody', 'Slade', 'Merry Xmas Everybody'],
		['Кино', 'Группа крови', 'КИНО', 'Группа крови']]) {
		const fetchFn = async () => ({ ok: true, status: 200, json: async () => ({ results: [
			{ artistName: 'Мумий Тролль', trackName: 'Утекай', collectionName: 'Other', artworkUrl100: 'https://is1.example/other/100x100bb.jpg' },
			{ artistName: artist, trackName: song, collectionName: 'Own', artworkUrl100: 'https://is1.example/own/100x100bb.jpg' },
		] }) });
		const hit = await lookupCover(sent, title, { fetch: fetchFn });
		assert.strictEqual(hit && hit.album, 'Own', artist);
	}
});

test('lookup: no unrelated album', async () => {
	const hit = await lookupCover('Some Artist', 'Breaks', { fetch: fakeFetch(CATALOGUE, []) });
	assert.strictEqual(hit, null);
});

// ---- The plugin in a stand-in for Volumio
function fakeVolumio(state) {
	const pushed = [];
	const cr = {
		state,
		pushed,
		pluginManager: { getConfigurationFile: () => '/dev/null' },
		sharedVars: { get: () => 'en' },
		pushToastMessage: () => {},
		stateMachine: { pushState() { cr.volumioPushState(cr.stateMachine.getState()); return { fail() {} }; }, getState: () => Object.assign({}, cr.state) },
	};
	Object.setPrototypeOf(cr, {
		volumioPushState(s) { pushed.push(s); return Promise.resolve(); },
		volumioGetState() { return Object.assign({}, cr.state); },
	});
	return cr;
}
const logger = { info() {}, error(m) { console.log('  log error: ' + m); } };
const radio = (title) => ({ status: 'play', service: 'webradio', trackType: 'webradio', title, artist: 'Qmusic', album: '', albumart: '/albumart?web=qmusic', uri: 'http://stream.example/qmusic', duration: 0, volatile: false });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('plugin: split at once, cover when found, logo for ads, restored on stop', async () => {
	const cr = fakeVolumio(radio('Shape of You - ED SHEERAN'));
	const p = new RadioCovers({ coreCommand: cr, logger });
	p.config = { get: () => undefined, set() {} };
	const log = [];
	const realFetch = globalThis.fetch;
	globalThis.fetch = fakeFetch(CATALOGUE, log);
	try {
		await p.onStart();
		cr.volumioPushState(cr.stateMachine.getState());
		let s = cr.pushed[0];
		assert.strictEqual(s.title, 'Shape of You - Ed Sheeran', '"Title - Artist"');
		assert.strictEqual(s.artist, 'Qmusic', 'the station on the line below');
		assert.strictEqual(s.albumart, '/albumart?web=qmusic', 'logo until the cover is found');
		await wait(50);
		s = cr.pushed[cr.pushed.length - 1];
		assert.strictEqual(cr.pushed.length, 2, 'pushed again when found');
		assert.strictEqual(s.albumart, caa('Divide'));
		assert.strictEqual(cr.volumioGetState().albumart, caa('Divide'), 'getState too');
		const calls = log.length;
		cr.volumioPushState(cr.stateMachine.getState());
		await wait(20);
		assert.strictEqual(log.length, calls, 'found once, then from the cache');

		cr.state = radio('dynamic_break_1');
		cr.volumioPushState(cr.stateMachine.getState());
		s = cr.pushed[cr.pushed.length - 1];
		assert.strictEqual(s.title, 'Ad break', 'cue name: "Ad break" as title');
		assert.strictEqual(s.artist, 'Qmusic', 'the station stays below');
		assert.strictEqual(s.albumart, '/albumart?web=qmusic', 'ad break: station logo');
		await wait(20);
		assert.strictEqual(log.length, calls, 'no lookup for a cue name');

		const file = { status: 'play', service: 'mpd', trackType: 'flac', title: 'Shape of You - ED SHEERAN', artist: 'X', albumart: '/a', uri: 'NAS/x.flac', duration: 200 };
		cr.state = file;
		cr.volumioPushState(cr.stateMachine.getState());
		assert.deepStrictEqual(cr.pushed[cr.pushed.length - 1], file, 'not web radio: unchanged');

		await p.onStop();
		assert.ok(!Object.prototype.hasOwnProperty.call(cr, 'volumioPushState'), 'Volumio\'s own push again');
		assert.ok(!Object.prototype.hasOwnProperty.call(cr, 'volumioGetState'), 'Volumio\'s own getState again');
	} finally {
		globalThis.fetch = realFetch;
	}
});

test('plugin: station name from the queue; below or as album; ad breaks keep it', async () => {
	const cr = fakeVolumio(Object.assign(radio('Qmusic Non-Stop'), { artist: undefined }));
	const p = new RadioCovers({ coreCommand: cr, logger });
	let place = 'below';
	p.config = { get: (k) => (k === 'station_place' ? place : undefined), set() {} };
	const realFetch = globalThis.fetch;
	globalThis.fetch = fakeFetch(CATALOGUE, []);
	const last = () => cr.pushed[cr.pushed.length - 1];
	try {
		await p.onStart();
		// First state: Volumio still has the station's name from the queue as title
		cr.volumioPushState(cr.stateMachine.getState());
		assert.strictEqual(cr.pushed[0].title, 'Qmusic Non-Stop');
		cr.state = Object.assign(radio('Blue Moon - ZARA LARSSON'), { artist: undefined });
		cr.volumioPushState(cr.stateMachine.getState());
		assert.strictEqual(last().title, 'Blue Moon - Zara Larsson');
		assert.strictEqual(last().artist, 'Qmusic Non-Stop', 'below: the station on the artist line');
		place = 'split';
		cr.volumioPushState(cr.stateMachine.getState());
		assert.strictEqual(last().title, 'Blue Moon');
		assert.strictEqual(last().artist, 'Zara Larsson');
		assert.strictEqual(last().album, 'Qmusic Non-Stop');
		// An ad title later on is not taken as the station's name
		cr.state = Object.assign(radio('Reclame'), { artist: undefined });
		cr.volumioPushState(cr.stateMachine.getState());
		cr.state = Object.assign(radio('dynamic_break_1'), { artist: undefined });
		cr.volumioPushState(cr.stateMachine.getState());
		assert.strictEqual(last().title, 'Ad break', 'split: "Ad break" as title');
		assert.strictEqual(last().album, 'Qmusic Non-Stop', 'split: the station stays as album');
		assert.strictEqual(last().albumart, '/albumart?web=qmusic');
		// News and other segments: their own title, the station in its place
		place = 'below';
		cr.state = Object.assign(radio('ANP - Nieuws'), { artist: undefined });
		cr.volumioPushState(cr.stateMachine.getState());
		assert.strictEqual(last().title, 'ANP - Nieuws');
		assert.strictEqual(last().artist, 'Qmusic Non-Stop');
		// Also in a Dutch Volumio: "Ad break", as Volumio itself
		cr.sharedVars = { get: () => 'nl' };
		cr.state = Object.assign(radio('commercial-in'), { artist: undefined });
		cr.volumioPushState(cr.stateMachine.getState());
		assert.strictEqual(last().title, 'Ad break');
		await p.onStop();
	} finally {
		globalThis.fetch = realFetch;
	}
});

test('plugin: started while a song plays: station from icy-name or unknown', async () => {
	const cr = fakeVolumio(radio('Blue Moon - ZARA LARSSON'));
	const p = new RadioCovers({ coreCommand: cr, logger });
	p.config = { get: () => undefined, set() {} };
	const realFetch = globalThis.fetch;
	globalThis.fetch = fakeFetch(CATALOGUE, []);
	try {
		await p.onStart();
		cr.volumioPushState(cr.stateMachine.getState());
		assert.strictEqual(cr.pushed[0].artist, 'Qmusic', 'icy-name');
		cr.state = Object.assign(radio('Reclame'), { artist: undefined });
		cr.volumioPushState(cr.stateMachine.getState());
		cr.state = Object.assign(radio('Blue Moon - ZARA LARSSON'), { artist: undefined });
		cr.volumioPushState(cr.stateMachine.getState());
		assert.strictEqual(cr.pushed[cr.pushed.length - 1].artist, '', 'no name rather than "Reclame"');
		await p.onStop();
	} finally {
		globalThis.fetch = realFetch;
	}
});

test('plugin: station name from Volumio\'s queue (consume mode), also when started during an ad break', async () => {
	const uri = 'https://stream.qmusic.nl/nonstop/mp3/?source=tunein';
	const cr = fakeVolumio(Object.assign(radio('Ad break'), { artist: null, album: null, uri, consume: true }));
	cr.stateMachine.playQueue = { arrayQueue: [{ service: 'webradio', name: 'Qmusic Non-stop', uri }] };
	const p = new RadioCovers({ coreCommand: cr, logger });
	p.config = { get: () => undefined, set() {} };
	const realFetch = globalThis.fetch;
	globalThis.fetch = fakeFetch(CATALOGUE, []);
	try {
		await p.onStart();
		cr.volumioPushState(cr.stateMachine.getState());
		assert.strictEqual(cr.pushed[0].title, 'Ad break');
		assert.strictEqual(cr.pushed[0].artist, 'Qmusic Non-stop', 'the station below "Ad break"');
		cr.state = Object.assign(radio('Ik Zing - ZOË LIVAY & SNELLE'), { artist: null, uri });
		cr.volumioPushState(cr.stateMachine.getState());
		const s = cr.pushed[cr.pushed.length - 1];
		assert.strictEqual(s.title, 'Ik Zing - Zoë Livay & Snelle');
		assert.strictEqual(s.artist, 'Qmusic Non-stop');
		await p.onStop();
	} finally {
		globalThis.fetch = realFetch;
	}
});

test('plugin: after an update, switching it off and on runs the new code', async () => {
	const fs = require('fs');
	const os = require('os');
	const path = require('path');
	// A copy of the plugin, as Volumio has it installed
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-plugin-'));
	const root = path.join(__dirname, '..');
	for (const f of ['index.js', 'package.json']) { fs.copyFileSync(path.join(root, f), path.join(dir, f)); }
	fs.mkdirSync(path.join(dir, 'lib'));
	for (const f of fs.readdirSync(path.join(root, 'lib'))) { fs.copyFileSync(path.join(root, 'lib', f), path.join(dir, 'lib', f)); }
	fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'));
	try {
		const Plugin = require(path.join(dir, 'index.js'));
		const cr = fakeVolumio(radio('dynamic_break_1'));
		const p = new Plugin({ coreCommand: cr, logger });
		p.config = { get: () => undefined, set() {} };
		await p.onStart();
		cr.volumioPushState(cr.stateMachine.getState());
		assert.strictEqual(cr.pushed[0].title, 'Ad break');
		// The update: new files on disk, index.js stays loaded
		const core = path.join(dir, 'lib', 'core.js');
		fs.writeFileSync(core, fs.readFileSync(core, 'utf8').replace("const AD_BREAK = 'Ad break';", "const AD_BREAK = 'Commercial break';"));
		await p.onStop();
		await p.onStart();
		cr.volumioPushState(cr.stateMachine.getState());
		assert.strictEqual(cr.pushed[cr.pushed.length - 1].title, 'Commercial break', 'the new lib/core.js runs');
		await p.onStop();
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('plugin: AirPlay (e.g. from Music Assistant): cover by artist and title, names tidied', async () => {
	const air = (title, artist) => ({ status: 'play', service: 'airplay_emulation', trackType: 'airplay', title, artist, album: '', albumart: '/albumart?web=x', uri: '', duration: 0, volatile: true });
	const cr = fakeVolumio(air('SHAPE OF YOU', 'ED SHEERAN'));
	const p = new RadioCovers({ coreCommand: cr, logger });
	p.config = { get: () => undefined, set() {} };
	const realFetch = globalThis.fetch;
	globalThis.fetch = fakeFetch(CATALOGUE, []);
	try {
		await p.onStart();
		cr.volumioPushState(cr.stateMachine.getState());
		let s = cr.pushed[0];
		assert.strictEqual(s.artist, 'Ed Sheeran');
		assert.strictEqual(s.albumart, '/albumart?web=x', 'Volumio\'s cover until one is found');
		await wait(50);
		s = cr.pushed[cr.pushed.length - 1];
		assert.strictEqual(s.albumart, caa('Divide'), 'pushed again with the cover');
		assert.strictEqual(s.title, 'Shape of You', 'catalogue spelling');
		// Music Assistant with Qmusic: "Title - ARTIST" split the wrong way round
		cr.state = Object.assign(air('ED SHEERAN', 'Shape of You'), { album: 'Qmusic non stop' });
		cr.volumioPushState(cr.stateMachine.getState());
		s = cr.pushed[cr.pushed.length - 1];
		assert.strictEqual(s.title, 'Shape of You', 'swapped back: title');
		assert.strictEqual(s.artist, 'Ed Sheeran', 'swapped back: artist');
		assert.strictEqual(s.album, 'Qmusic non stop', 'the station stays as album');
		assert.strictEqual(s.albumart, caa('Divide'), 'same song: cover from the cache');
		cr.state = air('Unknown Song', 'Nobody');
		cr.volumioPushState(cr.stateMachine.getState());
		await wait(50);
		assert.strictEqual(cr.pushed[cr.pushed.length - 1].albumart, '/albumart?web=x', 'none found: Volumio\'s own cover stays');
		await p.onStop();
	} finally {
		globalThis.fetch = realFetch;
	}
});

test('plugin: learns a station\'s order ("Title - Artist" without capitals) and keeps it', async () => {
	const catalogue = [
		{ artist: 'Ed Sheeran', title: 'Shape of You', album: 'Divide' },
		{ artist: 'Adele', title: 'Hello', album: '25' },
		{ artist: 'Coldplay', title: 'Yellow', album: 'Parachutes' },
	];
	const store = {};
	const config = { get: (k) => store[k], set: (k, v) => { store[k] = v; } };
	const cr = fakeVolumio(radio('x'));
	const p = new RadioCovers({ coreCommand: cr, logger });
	p.config = config;
	const realFetch = globalThis.fetch;
	globalThis.fetch = fakeFetch(catalogue, []);
	const play = async (title) => { cr.state = radio(title); cr.volumioPushState(cr.stateMachine.getState()); await wait(30); return cr.pushed[cr.pushed.length - 1]; };
	try {
		await p.onStart();
		// Before it knows: "Title - Artist" taken as "Artist - Title", the catalogue corrects each found song
		let s = await play('Unknown Tune - Some Band');
		assert.strictEqual(s.title, 'Some Band - Unknown Tune', 'not known yet, not found: first part taken as artist (wrong for this station)');
		for (const t of ['Shape of You - Ed Sheeran', 'Hello - Adele', 'Yellow - Coldplay']) {
			s = await play(t);
			assert.strictEqual(s.title, t, 'found: shown in the right order (' + t + ')');
		}
		assert.strictEqual(p.learnedOrder('radio:Qmusic'), 'reversed', 'three found the other way round: learned');
		// Once known, more songs of the station write nothing to the player's storage
		let writes = 0;
		const set = config.set;
		config.set = (k, v) => { writes++; set(k, v); };
		for (const t of ['Hello - Adele', 'Yellow - Coldplay', 'Shape of You - Ed Sheeran']) { p.cache.clear(); await play(t); }
		assert.strictEqual(writes, 0, 'no writes once the order is known');
		config.set = set;
		// Now a song it cannot find is put in the station's order too
		s = await play('Brand New Song - Unknown Band');
		assert.strictEqual(s.title, 'Brand New Song - Unknown Band', '"Title - Artist" kept as the station sends it');
		assert.ok(JSON.parse(store.station_orders)['radio:Qmusic'].reversed >= 3, 'saved in the settings');
		await p.onStop();
		// After a restart of Volumio: a new plugin instance reads it back
		const p2 = new RadioCovers({ coreCommand: cr, logger });
		p2.config = config;
		await p2.onStart();
		assert.strictEqual(p2.learnedOrder('radio:Qmusic'), 'reversed', 'kept over a restart');
		await p2.onStop();
	} finally {
		globalThis.fetch = realFetch;
	}
});

test('plugin: radio over AirPlay (station as album) shown as web radio; a real album left alone', async () => {
	const catalogue = [
		{ artist: 'Ed Sheeran', title: 'Shape of You', album: 'Divide' },
		{ artist: 'Adele', title: 'Hello', album: '25' },
		{ artist: 'Coldplay', title: 'Yellow', album: 'Parachutes' },
	];
	const air = (title, artist, album) => ({ status: 'play', service: 'airplay_emulation', trackType: 'airplay', title, artist, album, albumart: '/albumart', uri: '', duration: 200, volatile: true });
	const store = {};
	const cr = fakeVolumio(air('x', 'y', 'z'));
	const p = new RadioCovers({ coreCommand: cr, logger });
	p.config = { get: (k) => store[k], set: (k, v) => { store[k] = v; } };
	const realFetch = globalThis.fetch;
	globalThis.fetch = fakeFetch(catalogue, []);
	const play = async (st) => { cr.state = st; cr.volumioPushState(cr.stateMachine.getState()); await wait(30); return cr.pushed[cr.pushed.length - 1]; };
	try {
		await p.onStart();
		// Music Assistant: the station as album, the songs from other albums
		let s = await play(air('ED SHEERAN', 'Shape of You', 'Qmusic non stop'));
		assert.strictEqual(s.title, 'Shape of You', 'not known yet as a station: AirPlay fields');
		await play(air('ADELE', 'Hello', 'Qmusic non stop'));
		await play(air('COLDPLAY', 'Yellow', 'Qmusic non stop'));
		s = await play(air('ED SHEERAN', 'Shape of You', 'Qmusic non stop'));
		assert.strictEqual(s.title, 'Shape of You - Ed Sheeran', 'known as a station: "Title - Artist"');
		assert.strictEqual(s.artist, 'Qmusic non stop', 'the station on the line below');
		assert.strictEqual(s.album, '', 'no album next to it');
		// An iPhone playing the real album: left as AirPlay sends it
		await play(air('Hello', 'Adele', '25'));
		await play(air('Hello', 'Adele', '25'));
		s = await play(air('Hello', 'Adele', '25'));
		assert.strictEqual(s.title, 'Hello');
		assert.strictEqual(s.artist, 'Adele');
		assert.strictEqual(s.album, '25');
		await p.onStop();
	} finally {
		globalThis.fetch = realFetch;
	}
});

test('plugin: AirPlay album that stays while artists change is a station, also with nothing found', async () => {
	const air = (title, artist, album) => ({ status: 'play', service: 'airplay_emulation', trackType: 'airplay', title, artist, album, albumart: '/albumart', uri: '', duration: 200, volatile: true });
	const store = {};
	const cr = fakeVolumio(air('x', 'y', 'z'));
	const p = new RadioCovers({ coreCommand: cr, logger });
	p.config = { get: (k) => store[k], set: (k, v) => { store[k] = v; } };
	const realFetch = globalThis.fetch;
	globalThis.fetch = fakeFetch([], []); // the catalogue finds nothing
	const play = async (st) => { cr.state = st; cr.volumioPushState(cr.stateMachine.getState()); await wait(20); return cr.pushed[cr.pushed.length - 1]; };
	try {
		await p.onStart();
		await play(air('BAND ONE', 'Song A', 'Radio X'));
		await play(air('BAND TWO', 'Song B', 'Radio X'));
		const s = await play(air('BAND THREE', 'Song C', 'Radio X'));
		assert.strictEqual(s.title, 'Song C - Band Three', 'three artists under one "album": a station');
		assert.strictEqual(s.artist, 'Radio X');
		// Ad break: the cue name as title and the previous song's artist
		const ad = await play(air('dynamic_break_1', 'Song C', 'Radio X'));
		assert.strictEqual(ad.title, 'Ad break', 'ad break: "Ad break"');
		assert.strictEqual(ad.artist, 'Radio X', 'the station below, no stale artist');
		assert.strictEqual(ad.album, '');
		// One artist's own album, track after track: stays an album
		for (const t of ['One', 'Two', 'Three', 'Four']) { await play(air(t, 'Adele', '25')); }
		assert.strictEqual(cr.pushed[cr.pushed.length - 1].album, '25');
		assert.strictEqual(cr.pushed[cr.pushed.length - 1].artist, 'Adele');
		await p.onStop();
	} finally {
		globalThis.fetch = realFetch;
	}
});

test('plugin: a song not found is looked up again when it comes by again, not while it plays', async () => {
	const log = [];
	let catalogue = [];
	const cr = fakeVolumio(radio('Brand New - Some Artist'));
	const p = new RadioCovers({ coreCommand: cr, logger });
	p.config = { get: () => undefined, set() {} };
	const realFetch = globalThis.fetch;
	globalThis.fetch = (url, o) => fakeFetch(catalogue, log)(url, o);
	const play = async (title) => { cr.state = radio(title); cr.volumioPushState(cr.stateMachine.getState()); await wait(30); return cr.pushed[cr.pushed.length - 1]; };
	try {
		await p.onStart();
		await play('Brand New - Some Artist');
		const asked = log.length;
		assert.ok(asked > 0, 'looked up');
		await play('Brand New - Some Artist');
		await play('Brand New - Some Artist');
		assert.strictEqual(log.length, asked, 'not again while it plays');
		await play('Shape of You - Ed Sheeran');
		// Meanwhile the catalogue got the song
		catalogue = [{ artist: 'Some Artist', title: 'Brand New', album: 'Fresh' }];
		const s = await play('Brand New - Some Artist');
		assert.strictEqual(s.albumart, caa('Fresh'), 'next time it comes by: looked up again and found');
		await p.onStop();
	} finally {
		globalThis.fetch = realFetch;
	}
});

test('extended: own files without a cover get the album\'s cover; Volumio\'s own cover is never replaced', async () => {
	const DEFAULT = Buffer.from('volumio-default-picture');
	const asked = [];
	const fetchFn = async (url) => {
		const u = new URL(url);
		asked.push(u.hostname + u.pathname + (u.searchParams.get('entity') ? '?' + u.searchParams.get('entity') : ''));
		if (u.hostname === '127.0.0.1') {
			// Volumio's albumart service: a real cover for the album with a cover.jpg, the default for the other
			const has = decodeURIComponent(url).includes('With Cover');
			const body = has ? Buffer.from('a-real-cover') : DEFAULT;
			return { ok: true, arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.length) };
		}
		if (u.hostname === 'itunes.apple.com' && u.searchParams.get('entity') === 'album') {
			return { ok: true, json: async () => ({ results: [
				{ artistName: 'Adele', collectionName: '25 (Deluxe Edition)', artworkUrl100: 'https://is1.example/25deluxe/100x100bb.jpg' },
				{ artistName: 'Adele', collectionName: '25', artworkUrl100: 'https://is1.example/25/100x100bb.jpg' },
			] }) };
		}
		if (u.hostname === 'itunes.apple.com') {
			return { ok: true, json: async () => ({ results: [{ artistName: 'Some Band', trackName: 'Some Song', collectionName: 'Some Album', artworkUrl100: 'https://is1.example/bt/100x100bb.jpg' }] }) };
		}
		return { ok: true, json: async () => ({ data: [] }) };
	};
	const own = (title, album, albumart) => ({ status: 'play', service: 'mpd', trackType: 'flac', title, artist: 'Adele', album, albumart, uri: 'NAS/Music/Adele/' + album + '/' + title + '.flac', duration: 300, volatile: false });
	const cr = fakeVolumio(own('Hello', '25', '/albumart?web=Adele/25/extralarge&path=NAS%2FMusic%2FAdele%2F25'));
	const p = new RadioCovers({ coreCommand: cr, logger });
	p.config = { get: () => undefined, set() {} };
	const realFetch = globalThis.fetch;
	globalThis.fetch = fetchFn;
	const play = async (st) => { cr.state = st; cr.volumioPushState(cr.stateMachine.getState()); await wait(40); return cr.pushed[cr.pushed.length - 1]; };
	try {
		await p.onStart();
		p.defaultArtBytes = DEFAULT;
		let s = await play(own('Hello', '25', '/albumart?web=Adele/25/extralarge&path=NAS%2FMusic%2FAdele%2F25'));
		assert.strictEqual(s.albumart, 'https://is1.example/25/1000x1000bb.jpg', 'filled in by artist + album, the album of exactly that name');
		assert.strictEqual(s.title, 'Hello', 'title unchanged');
		assert.strictEqual(s.artist, 'Adele');
		const albumLookups = asked.filter((a) => a.endsWith('?album')).length;
		s = await play(own('Send My Love', '25', '/albumart?web=Adele/25/extralarge&path=NAS%2FMusic%2FAdele%2F25'));
		assert.strictEqual(s.albumart, 'https://is1.example/25/1000x1000bb.jpg', 'the next track of the album: same cover');
		assert.strictEqual(asked.filter((a) => a.endsWith('?album')).length, albumLookups, 'no new lookup for the same album');
		// An album Volumio has a cover for: left alone
		const withCover = '/albumart?web=Adele/With Cover/extralarge&path=NAS%2FMusic%2FAdele%2FWith Cover';
		s = await play(own('Rolling', 'With Cover', withCover));
		assert.strictEqual(s.albumart, withCover, 'Volumio\'s own cover is never replaced');
		// A service's own cover (Spotify etc.): left alone, not even checked
		const spotify = { status: 'play', service: 'spop', trackType: 'spotify', title: 'Hello', artist: 'Adele', album: '25', albumart: 'https://i.scdn.co/image/abc', uri: 'spotify:track:1', duration: 300, volatile: true };
		s = await play(spotify);
		assert.strictEqual(s.albumart, 'https://i.scdn.co/image/abc');
		// Another source with only an icon (e.g. Bluetooth): filled in by artist + title
		const bt = { status: 'play', service: 'bluetooth', trackType: 'bluetooth', title: 'Some Song', artist: 'Some Band', album: '', albumart: '/albumart?sourceicon=music_service/bluetooth/icon.png', uri: '', duration: 0, volatile: true };
		s = await play(bt);
		assert.strictEqual(s.albumart, 'https://is1.example/bt/1000x1000bb.jpg', 'other source: by artist + title');
		// An own file whose album is not found (missing or wrong in the tags): by artist + title
		const wrong = { status: 'play', service: 'mpd', trackType: 'mp3', title: 'Some Song', artist: 'Some Band', album: 'Unknown Album', albumart: '/albumart?web=Some Band/Unknown Album/extralarge', uri: 'NAS/Music/x.mp3', duration: 200, volatile: false };
		p.cache.clear();
		await play(wrong);
		await wait(40);
		s = cr.pushed[cr.pushed.length - 1];
		assert.strictEqual(s.albumart, 'https://is1.example/bt/1000x1000bb.jpg', 'album not found: by artist + title');
		await p.onStop();
	} finally {
		globalThis.fetch = realFetch;
	}
});

test('plugin: another plugin wrapping the same functions, in either order', async () => {
	const realFetch = globalThis.fetch;
	globalThis.fetch = fakeFetch(CATALOGUE, []);
	const other = (cr) => { const push = cr.volumioPushState; const get = cr.volumioGetState;
		cr.volumioPushState = function (s) { return push.call(cr, Object.assign({}, s, { other: true })); };
		cr.volumioGetState = function () { return Object.assign(get.call(cr), { other: true }); }; };
	try {
		// Ours first, then the other one, ours stopped and started again while the other stays
		let cr = fakeVolumio(radio('Shape of You - ED SHEERAN'));
		let p = new RadioCovers({ coreCommand: cr, logger });
		p.config = { get: () => undefined, set() {} };
		await p.onStart();
		other(cr);
		await p.onStop();
		cr.volumioPushState(cr.stateMachine.getState());
		let s = cr.pushed[cr.pushed.length - 1];
		assert.strictEqual(s.title, 'Shape of You - ED SHEERAN', 'stopped: passed on unchanged');
		assert.strictEqual(s.other, true, 'the other plugin still works');
		assert.strictEqual(cr.volumioGetState().other, true);
		await p.onStart();
		cr.volumioPushState(cr.stateMachine.getState());
		s = cr.pushed[cr.pushed.length - 1];
		assert.strictEqual(s.title, 'Shape of You - Ed Sheeran', 'started again: ours again, once');
		assert.strictEqual(s.other, true);
		await p.onStop();
		// The other one first, then ours: stopping ours gives back the other one's
		cr = fakeVolumio(radio('Shape of You - ED SHEERAN'));
		other(cr);
		const theirs = cr.volumioPushState;
		p = new RadioCovers({ coreCommand: cr, logger });
		p.config = { get: () => undefined, set() {} };
		await p.onStart();
		await p.onStop();
		assert.strictEqual(cr.volumioPushState, theirs, 'the other plugin\'s function back');
		await wait(50);
	} finally {
		globalThis.fetch = realFetch;
	}
});

test('plugin: settings off', async () => {
	const cr = fakeVolumio(radio('Ed Sheeran - Shape of You'));
	const p = new RadioCovers({ coreCommand: cr, logger });
	p.config = { get: () => false, set() {} };
	const log = [];
	const realFetch = globalThis.fetch;
	globalThis.fetch = fakeFetch(CATALOGUE, log);
	try {
		await p.onStart();
		cr.volumioPushState(cr.stateMachine.getState());
		await wait(20);
		assert.strictEqual(cr.pushed[0].title, 'Ed Sheeran - Shape of You');
		assert.strictEqual(log.length, 0, 'nothing looked up');
		await p.onStop();
	} finally {
		globalThis.fetch = realFetch;
	}
});

if (process.argv.includes('--live')) {
	test('live: iTunes / MusicBrainz', async () => {
		const hit = await lookupCover('Shape of You', 'Ed Sheeran');
		console.log('  ' + JSON.stringify(hit));
		assert.ok(hit && /ed sheeran/i.test(hit.artist));
	});
}

(async () => {
	for (const [name, fn] of tests) {
		try { await fn(); console.log('ok   ' + name); } catch (e) { failures++; console.log('FAIL ' + name + ': ' + e.message); }
	}
	console.log(failures ? failures + ' failed' : 'all passed');
	process.exit(failures ? 1 : 0);
})();
