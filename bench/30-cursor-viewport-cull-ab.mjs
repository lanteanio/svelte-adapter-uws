// Cursor viewport-culling perf gate. Three scenarios:
//
//   1. Cull reduction at scale. 5000 movers spread on a large board; 100
//      subscribers each report a 1920x1080 viewport at a random position
//      (the board is sized so a viewport holds ~100 movers). A = culling
//      off (every subscriber receives the full coalesced frame, the way the
//      shared C++ fan-out delivers it); B = culling on (each subscriber
//      receives only the movers inside its viewport). Reports the per-
//      subscriber entry-count and wire-byte reduction.
//
//   2. INDEX_CROSSOVER sweep. The same per-subscriber slice computed two
//      ways at a range of mover counts: a flat bounds scan over every mover
//      vs. building a transient cell index and walking only the viewport's
//      cells. Reports the crossover mover-count where the index starts to
//      win, which fixes the INDEX_CROSSOVER constant in server.js.
//
//   3. Lazy reporter gate. Enabling culling on a topic whose clients do NOT
//      report a viewport must NOT regress to one send per subscriber: the
//      flush stays on the shared C++ fan-out until a reporter exists. This
//      confirms the gate keeps "enable culling everywhere" free on the topics
//      that have no reporters.
//
// Pure JS, no uWS, no real WS. Scenario 1 drives the real tick scheduler so
// the 5000 movers coalesce into one flush (a short await lets the timer
// fire); scenario 2 is a synchronous micro-benchmark. Run scenario 3 on its
// own with --lazy-gate. The board data uses a seeded PRNG.

import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { createCursor } from '../src/plugins/cursor/server.js';
import { createViewportCuller, INDEX_CROSSOVER } from '../src/plugins/cursor/viewport-grid.js';

const CURSOR = '__cursor:board';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Deterministic PRNG (mulberry32) so the bench is reproducible run to run.
function rng(seed) {
	let a = seed >>> 0;
	return () => {
		a |= 0; a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function mockWs(userData) {
	return { getUserData: () => userData };
}

// Walk-capable mock platform that accounts the position-frame entries and
// wire bytes on both the shared (publish) and per-subscriber (send) paths.
function walkPlatform(positionsOnly = false) {
	const subscribers = new Map();
	const p = {
		entries: 0,
		bytes: 0,
		frames: 0,
		walks: 0,
		account(topic, event, data) {
			if (positionsOnly && event !== 'update' && event !== 'bulk') return;
			p.frames++;
			p.entries += Array.isArray(data) ? data.length : 1;
			try { p.bytes += Buffer.byteLength(JSON.stringify({ topic, event, data })); } catch { /* ignore */ }
		},
		publish(topic, event, data) { p.account(topic, event, data); return true; },
		send(ws, topic, event, data) { p.account(topic, event, data); return 1; },
		forEachSubscriber(fullTopic, fn) {
			p.walks++;
			const set = subscribers.get(fullTopic);
			if (set) for (const ws of set) fn(ws, ws.getUserData());
		},
		bufferedAmount() { return 0; },
		addSubscriber(ws, fullTopic) {
			let set = subscribers.get(fullTopic);
			if (!set) { set = new Set(); subscribers.set(fullTopic, set); }
			set.add(ws);
		},
		reset() { p.entries = 0; p.bytes = 0; p.frames = 0; p.walks = 0; }
	};
	return p;
}

function median(xs) {
	const s = [...xs].sort((a, b) => a - b);
	const n = s.length;
	return n % 2 ? s[(n - 1) >> 1] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

// ----------------------------------------------------------------------
// Scenario 1: cull reduction at scale
// ----------------------------------------------------------------------

async function runReductionScenario() {
	const MOVERS = 5000;
	const SUBSCRIBERS = 100;
	const BOARD = 10000; // square board; a 1920x1080 view holds ~100 movers
	const VW = 1920, VH = 1080;

	async function flushOnce(cullOn) {
		const cursors = createCursor({
			throttle: 0,
			topicThrottle: 16,
			viewport: cullOn ? { enabled: true } : undefined,
			select: (ud) => ({ id: ud.id })
		});
		const p = walkPlatform();
		const rand = rng(1234);

		for (let i = 0; i < SUBSCRIBERS; i++) {
			const ws = mockWs({ id: 's' + i });
			p.addSubscriber(ws, CURSOR);
			if (cullOn) {
				const x = rand() * (BOARD - VW);
				const y = rand() * (BOARD - VH);
				cursors.viewport(ws, 'board', { x, y, w: VW, h: VH, zoom: 1 });
			}
		}
		for (let i = 0; i < MOVERS; i++) {
			cursors.update(mockWs({ id: 'm' + i }), 'board', { x: rand() * BOARD, y: rand() * BOARD }, p);
		}
		// Drop the join frames; measure only the coalesced position flush.
		p.reset();
		await wait(40); // let the topicThrottle tick fire the single big flush
		const stats = cursors.stats();
		cursors.clear();
		return { entries: p.entries, bytes: p.bytes, frames: p.frames, stats };
	}

	const off = await flushOnce(false);
	const on = await flushOnce(true);

	// A delivers the shared frame to every subscriber, so the per-subscriber-
	// equivalent volume is one frame x SUBSCRIBERS.
	const offEntries = off.entries * SUBSCRIBERS;
	const offBytes = off.bytes * SUBSCRIBERS;

	console.log('\nScenario 1: ' + MOVERS + ' movers, ' + SUBSCRIBERS + ' subscribers, ' + VW + 'x' + VH + ' viewports on a ' + BOARD + 'x' + BOARD + ' board');
	console.log('  culling off  entries ' + String(offEntries).padStart(8) + '  bytes ' + String(offBytes).padStart(9) + '  (one ' + off.entries + '-entry frame x ' + SUBSCRIBERS + ')');
	console.log('  culling on   entries ' + String(on.entries).padStart(8) + '  bytes ' + String(on.bytes).padStart(9) + '  (' + on.frames + ' per-subscriber frames)');
	console.log('  reduction    entries ' + (offEntries / Math.max(1, on.entries)).toFixed(1) + 'x  bytes ' + (offBytes / Math.max(1, on.bytes)).toFixed(1) + 'x');
	console.log('  mean entries/subscriber-frame ' + (on.entries / Math.max(1, on.frames)).toFixed(1) + '  culledEntriesDropped ' + on.stats.culledEntriesDropped);
}

// ----------------------------------------------------------------------
// Scenario 2: INDEX_CROSSOVER sweep (shipped direct vs indexed + control)
// ----------------------------------------------------------------------

function runCrossoverSweep() {
	// The index is built ONCE per flush and queried by every reporting
	// subscriber, so the meaningful comparison is the whole-flush cost at a
	// realistic subscriber count: direct = N flat scans; indexed = one build,
	// N cell-walk queries, and pool release; control = identical direct arm so
	// run-to-run noise is visible beside the indexed delta.
	const VW = 1920, VH = 1080;
	const N = 100; // reporting subscribers per flush
	const BOARD = 8000; // fixed, so the viewport always fits and density grows with M
	const Ms = [16, 32, 48, 64, 96, 128, 192, 256, 512, 1000];
	const ROUNDS = 200;
	const culler = createViewportCuller(256, 256);
	let sink = 0;

	console.log('\nScenario 2: shipped culler per-flush cost at N=' + N + ' subscribers on an ' + BOARD + 'x' + BOARD + ' board, ns/flush (median of ' + ROUNDS + ')');
	console.log('  movers     direct   control (noise)    indexed (vs direct)   winner');
	let crossover = null;
	for (const M of Ms) {
		const rand = rng(7 + M);
		culler.flushItems.length = 0;
		culler.flushAt.length = 0;
		culler.alwaysVisible.length = 0;
		const rects = [];
		for (let i = 0; i < M; i++) {
			const pos = { x: rand() * BOARD, y: rand() * BOARD };
			culler.flushItems.push({ key: 'm' + i, data: pos });
			// A step of a hand since the flush before.
			culler.flushAt.push(pos.x, pos.y, pos.x + rand() * 20, pos.y + rand() * 20);
		}
		for (let s = 0; s < N; s++) {
			rects.push({ x: rand() * (BOARD - VW), y: rand() * (BOARD - VH), w: VW, h: VH, zoom: 1 });
		}

		const runDirect = () => {
			for (let k = 0; k < N; k++) sink += culler.cullDirect(rects[k]).length;
		};
		const runControl = () => {
			for (let k = 0; k < N; k++) sink += culler.cullDirect(rects[k]).length;
		};
		const runIndexed = () => {
			culler.buildFlushCells(M);
			for (let k = 0; k < N; k++) sink += culler.cullIndexed(rects[k]).length;
			culler.releaseFlushCells();
		};
		const arms = [
			['direct', runDirect],
			['control', runControl],
			['indexed', runIndexed]
		];

		// Warm up all three arms before recording rounds.
		for (let w = 0; w < 10; w++) {
			runDirect();
			runControl();
			runIndexed();
		}

		const samples = { direct: [], control: [], indexed: [] };
		for (let r = 0; r < ROUNDS; r++) {
			for (let a = 0; a < arms.length; a++) {
				const [name, fn] = arms[(a + r) % arms.length];
				const s = performance.now();
				fn();
				samples[name].push(performance.now() - s);
			}
		}
		const d = median(samples.direct) * 1e6;
		const c = median(samples.control) * 1e6;
		const i = median(samples.indexed) * 1e6;
		const noisePct = ((c - d) / Math.max(1, d)) * 100;
		const deltaPct = ((i - d) / Math.max(1, d)) * 100;
		const fmtPct = (p) => (p >= 0 ? '+' : '') + p.toFixed(1) + '%';
		const winner = i < d ? 'indexed' : 'direct';
		// Only count the genuine cell-walk region (M past a viewport's cell span,
		// where the deliver-all clamp no longer short-circuits) as a crossover.
		if (crossover === null && i < d && M >= 96) crossover = M;
		console.log(
			'  ' + String(M).padStart(5)
			+ '   ' + d.toFixed(0).padStart(8)
			+ '   ' + c.toFixed(0).padStart(7) + ' (' + fmtPct(noisePct).padStart(6) + ')'
			+ '   ' + i.toFixed(0).padStart(8) + ' (' + fmtPct(deltaPct).padStart(6) + ')'
			+ '   ' + winner
		);
	}
	if (sink < 0) console.log(sink);
	// Note: the apparent "indexed wins" below ~70 movers is the deliver-all
	// clamp short-circuiting (the viewport spans more cells than there are
	// movers), not the cell walk. In the genuine walk region the direct scan
	// wins until the per-subscriber mover count is large, because a cell probe
	// is a Map lookup costing several inline bounds compares.
	console.log('  real crossover (cell-walk indexed beats direct) ~' + (crossover ?? '>1000') + ' movers -> INDEX_CROSSOVER (currently ' + INDEX_CROSSOVER + ')');
}

// ----------------------------------------------------------------------
// Scenario 3: walk overhead for non-reporters
// ----------------------------------------------------------------------

async function runWalkOverheadScenario() {
	const MOVERS = 1000;
	console.log('\nScenario 3: lazy reporter gate, ' + MOVERS + ' movers, subscribers do NOT report a viewport');
	console.log('  subscribers   cull-off position frames   cull-on position frames');
	for (const S of [10, 100, 1000]) {
		async function run(cullOn) {
			// Use one movement tick regardless of the tracker default mover budget.
			const cursors = createCursor({ throttle: 0, topicThrottle: 16, maxMovers: MOVERS, viewport: cullOn ? { enabled: true } : undefined, select: (ud) => ({ id: ud.id }) });
			const p = walkPlatform(true);
			for (let i = 0; i < S; i++) p.addSubscriber(mockWs({ id: 's' + i }), CURSOR); // non-reporters
			for (let i = 0; i < MOVERS; i++) cursors.update(mockWs({ id: 'm' + i }), 'board', { x: i, y: i }, p);
			p.reset();
			await wait(40);
			const result = { frames: p.frames, entries: p.entries, walks: p.walks };
			cursors.clear();
			return result;
		}
		const shared = await run(false);
		assert.deepEqual(shared, { frames: 1, entries: MOVERS, walks: 0 }, `cull-off control at ${S} subscribers must publish one shared position frame`);
		const gated = await run(true);
		assert.deepEqual(gated, shared, `viewport gate at ${S} subscribers must match the cull-off control`);
		console.log('  ' + String(S).padStart(11) + '   ' + String(shared.frames).padStart(24) + '   ' + String(gated.frames).padStart(23) + '   gate held');
	}
	console.log('  (a viewport-enabled topic with no reporters stays on the shared fan-out - no per-subscriber walk)');
}

if (!process.argv.includes('--lazy-gate')) {
	await runReductionScenario();
	runCrossoverSweep();
}
await runWalkOverheadScenario();
console.log();
