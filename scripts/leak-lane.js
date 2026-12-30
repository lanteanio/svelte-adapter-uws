// The standing leak lane: does this server's memory grow under a workload it
// should be able to sustain indefinitely?
//
// It spawns the REAL built fixture server - the production entry, not a test
// harness shim - drives it at a fixed rate with real clients, and reads its
// resident set through a probe the harness build alone exposes. Minutes, by
// design: a slope needs a window, and a window is what separates a leak from a
// working set still filling up. That is why this is its own command and its own
// job rather than a case inside the fast suite - a slow gate in the dev loop is
// a gate people stop running.
//
// WHAT IT REFUSES TO DO, and why each rule is here:
//
//   A SLOPE THROUGH A CLOUD IS NOT A TREND. Least squares fits a line through
//   anything, including noise, and the line it finds through a flat cloud tilts
//   with wherever the window happens to start and stop. The verdict therefore
//   needs the fit to EXPLAIN the samples: r-squared at or above 0.5, alongside
//   the slope and the monotonic fraction. Without it, a lane that runs long
//   enough eventually reports a leak on a healthy server.
//
//   A FORCED COLLECTION MANUFACTURES THE SIGNATURE IT LOOKS FOR. Sampling right
//   after `global.gc()` catches the process climbing back to its working set:
//   steep, near-perfectly linear, r-squared close to 1 - a textbook leak, drawn
//   by the measurement. So the baseline is collected, then the workload keeps
//   running through a resettle window that is deliberately NOT sampled, and only
//   then does the window open.
//
//   KEEPALIVE, ALWAYS. A fresh connection per request grows sockets, buffers and
//   TLS state in step with the request count, which reads as a heap leak and is
//   not one. The clients here hold their connections.
//
//   A GATE THAT CANNOT FAIL IS NOT A GATE. The self-check scenario arms a real
//   leak and requires the GROWTH GATE ITSELF to have detected it - a verdict
//   failing on error rate or latency creep is a failing verdict, not a
//   detected leak, and accepting it would let the lane pass its self-check
//   while blind to the one thing it plants. A lane that has quietly lost the
//   ability to detect one then says so, instead of reporting a pass.
//
//   THE RESIDENT SET IS NOT THE ONLY READING. It carries allocator pages that
//   nothing holds and hides a leak whose pages get reused, so two more gates
//   read what it cannot: heap plus external after forced collections settle,
//   at both ends of the run, and the live WebSocket count after a cooldown in
//   which every client has closed. See judge().
//
// EXIT CODES. 0 clean; 1 a scenario's verdict failed (a leak, an error rate, a
// latency creep, or a self-check that did not detect its own planted leak);
// 2 the lane could not reach a verdict it trusts (the server never became
// ready, a window never settled, the warmup itself was unhealthy). The
// distinction matters in CI: 1 is the server's problem, 2 is the lane's.
//
// Usage:
//   node scripts/leak-lane.js                      all scenarios, default window
//   node scripts/leak-lane.js --scenario http      one scenario
//   node scripts/leak-lane.js --minutes 2          shorter window (1 through 60 minutes)
//   node scripts/leak-lane.js --out <dir>          where the record is written (default .leak-lane/)

import { isScriptEntry } from './script-entry.js';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import {
	MAX_ERROR_RATE, WARMUP_MS, RESETTLE_MS, COOLDOWN_MS, SETTLED_PROBE_ROUNDS,
	SETTLED_PROBE_TOLERANCE, SETTLE_MAX_ROUNDS, quantile, retainedBytes, judge, selfCheckVerdict, settleOutcome,
	LEAK_LANE_THRESHOLDS
} from '../src/runtime/leak-lane-rules.js';
export {
	MIN_R_SQUARED, MAX_ERROR_RATE, MAX_P95_CREEP, RSS_TOLERANCE_BYTES, RSS_MIN_SLOPE_BYTES,
	MAX_RETAINED_GROWTH, RETAINED_TOLERANCE_BYTES, WARMUP_MS, RESETTLE_MS, COOLDOWN_MS,
	SETTLED_PROBE_ROUNDS, SETTLED_PROBE_TOLERANCE, SETTLE_TREND_ROUNDS, SETTLE_BAND_BYTES, SETTLE_BAND_SHARE,
	SETTLE_MAX_ROUNDS, quantile, retainedBytes, judge, selfCheckVerdict, settleSteady, settleOutcome, LEAK_LANE_THRESHOLDS
} from '../src/runtime/leak-lane-rules.js';
import { buildFixtureOnce } from '../test/helpers/fixture-build.js';
import { FIXTURE_VARIANTS } from '../test/fixture/variants.js';

const require = createRequire(import.meta.url);
const fixtureDir = fileURLToPath(new URL('../test/fixture', import.meta.url));
const builtEntry = path.join(fixtureDir, 'build', 'index.js');

/** Where a run leaves its record unless --out says otherwise: .leak-lane/ in this repo, gitignored. */
const DEFAULT_OUT = fileURLToPath(new URL('../.leak-lane/', import.meta.url));

// ---------------------------------------------------------------------------
// Verdict rules. Pure, exported, and unit-tested in test/leak-lane-rules.test.js
// so the rules can be driven in milliseconds while the lane itself spends
// minutes. A rule nobody can exercise cheaply is a rule that rots.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// The lane itself.
// ---------------------------------------------------------------------------

function freePort() {
	return new Promise((resolve, reject) => {
		const srv = createServer();
		srv.listen(0, '127.0.0.1', () => {
			const { port } = srv.address();
			srv.close(() => resolve(port));
		});
		srv.on('error', reject);
	});
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Boot the built fixture as a real child process with the leak probe armed.
 *
 * `--expose-gc` is passed to the CHILD only, and the probe route answers only
 * while `LEAK_PROBE` is set, so neither reaches a build anyone deploys.
 *
 * @param {number} port
 */
async function bootServer(port) {
	const built = buildFixtureOnce('default');
	if (!built) throw new Error('fixture build failed - cannot drive a server that was not built');

	const env = { ...process.env, HOST: '127.0.0.1', PORT: String(port), LEAK_PROBE: '1' };
	delete env.CLUSTER_WORKERS;
	delete env.CLUSTER_MODE;
	const child = spawn(process.execPath, ['--expose-gc', builtEntry], {
		cwd: fixtureDir,
		stdio: ['ignore', 'pipe', 'pipe'],
		env
	});

	let output = '';
	const ready = await new Promise((resolve) => {
		const scan = (buf) => {
			output += buf.toString();
			if (output.includes('Ready for traffic')) resolve(true);
		};
		child.stdout.on('data', scan);
		child.stderr.on('data', scan);
		child.on('exit', () => resolve(false));
		setTimeout(() => resolve(false), 60000);
	});
	if (!ready) {
		child.kill('SIGKILL');
		throw new Error(`server never reported ready\n${output}`);
	}
	return { child, output: () => output };
}

/** One keepalive HTTP agent per client, so connections are held, not churned. */
function keepaliveAgent() {
	return new http.Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 });
}

/**
 * @param {number} port @param {string} pathname @param {http.Agent} agent
 * @returns {Promise<{ ms: number, ok: boolean, body: string }>}
 */
function get(port, pathname, agent) {
	const started = performance.now();
	return new Promise((resolve) => {
		const req = http.request({ host: '127.0.0.1', port, path: pathname, agent, method: 'GET' }, (res) => {
			let body = '';
			res.setEncoding('utf8');
			res.on('data', (c) => { body += c; });
			res.on('end', () => resolve({ ms: performance.now() - started, ok: res.statusCode === 200, body }));
		});
		req.on('error', () => resolve({ ms: performance.now() - started, ok: false, body: '' }));
		req.end();
	});
}

/** @param {number} port @param {string} op */
async function probe(port, op, agent) {
	const res = await get(port, `/__leak?op=${op}`, agent);
	if (!res.ok) throw new Error(`leak probe "${op}" answered ${res.body || 'nothing'} - is LEAK_PROBE armed in the child?`);
	const body = JSON.parse(res.body);
	if (op === 'gc' && body.collected !== true) {
		throw new Error(`the server could not force a collection (${body.reason || 'no reason given'}); nothing measured here would be settled`);
	}
	return body;
}

/**
 * A heap reading that has stopped moving, for the retention gate.
 *
 * One forced collection is not enough: the first reading after a churn still
 * carries what the next collection frees, so single readings of a healthy run
 * swing far wider than any ceiling could sit inside. Readings are taken until
 * two consecutive ones agree, and they are compared on heap plus external -
 * the quantity the verdict reads - because external moves while the heap holds
 * still.
 *
 * @param {number} port @param {http.Agent} agent
 */
async function settledProbe(port, agent) {
	await probe(port, 'gc', agent);
	let last = await probe(port, 'mem', agent);
	for (let round = 2; round <= SETTLED_PROBE_ROUNDS; round++) {
		await sleep(200);
		await probe(port, 'gc', agent);
		const next = await probe(port, 'mem', agent);
		const agreed = Math.abs(retainedBytes(next) - retainedBytes(last)) <= retainedBytes(last) * SETTLED_PROBE_TOLERANCE;
		last = next;
		if (agreed) return { ...last, rounds: round, unsettled: false };
	}
	return { ...last, rounds: SETTLED_PROBE_ROUNDS, unsettled: true };
}

/**
 * Topics the churn scenario subscribes to, a small fixed set: a unique topic
 * per connection grows the bounded per-topic maps toward their cap, which is
 * designed behaviour and reads exactly like a leak until the cap is reached.
 */
const CHURN_TOPICS = Array.from({ length: 32 }, (_, i) => `leak-churn-${i}`);

/**
 * Handshakes per second the churn scenario drives: four fifths of what the
 * fixture's per-address upgrade limit admits. Every lane client connects from
 * one loopback address, so the limit is a global cap here, and a rate above it
 * measures the limiter's 429s rather than the close path. Read from the build's
 * own options, so the two cannot drift apart.
 */
const CHURN_RATE_PER_SECOND = (() => {
	const { upgradeRateLimit = 10, upgradeRateLimitWindow = 10 } = FIXTURE_VARIANTS.default.websocket;
	return upgradeRateLimit === 0 ? 50 : Math.max(1, Math.floor((0.8 * upgradeRateLimit) / upgradeRateLimitWindow));
})();

/**
 * Connect, subscribe, wait for the answer, close. Per-connection state -
 * subscriptions, wire ids, cohort refs, seq counters - is what a close path
 * strands when it is wrong, and none of it is reachable from HTTP.
 *
 * @param {number} port @param {number} i
 * @returns {Promise<{ ms: number, ok: boolean }>}
 */
function churnOnce(port, i) {
	const { WebSocket } = require('ws');
	const started = performance.now();
	return new Promise((resolve) => {
		const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
		let done = false;
		const finish = (ok) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			try { ws.close(); } catch { /* already closing */ }
			resolve({ ms: performance.now() - started, ok });
		};
		const timer = setTimeout(() => finish(false), 5000);
		ws.on('error', () => finish(false));
		ws.on('open', () => ws.send(JSON.stringify({ type: 'subscribe', topic: CHURN_TOPICS[i % CHURN_TOPICS.length], ref: 1 })));
		ws.on('message', (data) => {
			let msg = null;
			try { msg = JSON.parse(data.toString()); } catch { /* not a control frame */ }
			if (msg && (msg.type === 'subscribed' || msg.type === 'subscribe-denied')) finish(msg.type === 'subscribed');
		});
	});
}

/**
 * Drive one scenario's workload at a FIXED rate for `ms`, recording every
 * request's outcome.
 *
 * Fixed rate rather than closed-loop: a closed loop slows down when the server
 * does, which hides exactly the latency creep the gate is looking for.
 *
 * @param {{ port: number, ms: number, ratePerSecond: number, drive: (i: number) => Promise<{ ms: number, ok: boolean }> }} spec
 */
async function driveAtRate({ ms, ratePerSecond, drive, startIndex = 0 }) {
	// Issued in ticks, against an ABSOLUTE schedule.
	//
	// One request per `setTimeout(1000 / rate)` is the obvious spelling and it
	// cannot hold a rate: the platform timer's granularity is the floor on every
	// gap, so a 20 ms interval became roughly 30 ms here and the lane delivered
	// two thirds of the rate it printed. Ticking every 25 ms is granularity-
	// proof, and each tick issues however many requests are due by its end,
	// counted from the START: a fixed count per tick rounds the rate to a
	// multiple of forty a second, and a count kept from the last tick lets the
	// error accumulate across a window measured in minutes.
	const tickMs = 25;
	const began = performance.now();
	const ticks = Math.max(1, Math.round(ms / tickMs));
	/** @type {Promise<{ ms: number, ok: boolean }>[]} */
	const inFlight = [];
	let issued = startIndex;
	for (let tick = 0; tick < ticks; tick++) {
		const dueCount = Math.floor(((tick + 1) * tickMs * ratePerSecond) / 1000);
		while (inFlight.length < dueCount) inFlight.push(drive(issued++));
		const due = began + (tick + 1) * tickMs;
		const wait = due - performance.now();
		if (wait > 0) await sleep(wait);
	}
	const settledResults = await Promise.all(inFlight);
	const elapsedMs = performance.now() - began;
	return {
		requests: settledResults.length,
		errors: settledResults.filter((r) => !r.ok).length,
		latencies: settledResults.map((r) => r.ms),
		// Reported rather than assumed: a lane that prints the rate it ASKED for
		// describes a workload it may not have applied.
		achievedRatePerSecond: elapsedMs > 0 ? (settledResults.length * 1000) / elapsedMs : 0,
		nextIndex: issued
	};
}

export const SCENARIOS = ['http', 'ws', 'churn', 'selfcheck'];

/**
 * @param {string} name
 * @param {{ minutes: number }} opts
 */
async function runScenario(name, { minutes }) {
	const port = await freePort();
	const { child, output } = await bootServer(port);
	const probeAgent = keepaliveAgent();
	/** @type {any[]} */
	const agents = [];
	/** @type {import('ws').WebSocket[]} */
	const sockets = [];

	try {
		const clients = 4;
		for (let i = 0; i < clients; i++) agents.push(keepaliveAgent());

		/** @type {(i: number) => Promise<{ ms: number, ok: boolean }>} */
		let drive;
		if (name === 'ws') {
			const { WebSocket } = require('ws');
			for (let i = 0; i < clients; i++) {
				const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
				await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
				sockets.push(ws);
			}
			// Topic churn on held connections: subscribe, publish, unsubscribe.
			// The connections do not move, so anything that grows here grows per
			// TOPIC rather than per socket - which is the shape a registry leak
			// has and a socket-pool artifact does not.
			drive = async (i) => {
				const ws = sockets[i % sockets.length];
				const topic = `leak-lane-${i % 512}`;
				const started = performance.now();
				try {
					ws.send(JSON.stringify({ type: 'subscribe', topic, ref: i }));
					ws.send(JSON.stringify({ type: 'broadcast', topic, payload: { i } }));
					ws.send(JSON.stringify({ type: 'revoke-topic', topic }));
					return { ms: performance.now() - started, ok: ws.readyState === 1 };
				} catch {
					return { ms: performance.now() - started, ok: false };
				}
			};
		} else if (name === 'churn') {
			// The other half of the WebSocket plane: connections that come and go
			// instead of topics on held ones. It is what gives the connections
			// gate something to read - after the cooldown every one of these has
			// closed, so any still registered is one the close path kept.
			drive = (i) => churnOnce(port, i);
		} else if (name === 'selfcheck') {
			// A real leak, armed through the probe: each call retains a buffer
			// inside the SERVER. If the verdict below comes back clean, the lane
			// has lost the ability to detect a leak and says so.
			drive = async (i) => {
				const res = await get(port, '/__leak?op=retain&kb=64', agents[i % agents.length]);
				return { ms: res.ms, ok: res.ok };
			};
		} else {
			drive = async (i) => {
				const res = await get(port, '/', agents[i % agents.length]);
				return { ms: res.ms, ok: res.ok };
			};
		}

		// The self-check leaks on purpose, so it warms and settles on the plain page
		// and leaks only inside the measured window: a drive that grows from the
		// first request never settles, and the lane would report its own working
		// self-check as unhealthy.
		const windowDrive = drive;
		if (name === 'selfcheck') {
			drive = async (i) => {
				const res = await get(port, '/', agents[i % agents.length]);
				return { ms: res.ms, ok: res.ok };
			};
		}

		const ratePerSecond = name === 'ws' ? 200 : name === 'churn' ? CHURN_RATE_PER_SECOND : 50;

		// WARMUP. Fills the working set, JITs the hot paths and gives the creep
		// gate a baseline taken under the same load as the window.
		//
		// A minute, not the twenty seconds that felt sufficient. This server's
		// resident set reaches its working set in STEPS - it holds a plateau for
		// half a minute, then jumps twenty or forty MiB and holds again - so a
		// short warmup hands the window a staircase and the fit reads it as a
		// climb. Measured on the HTTP scenario: a window opened after twenty
		// seconds reported 79 MiB of growth at r-squared 0.89, and the same
		// server's last thirty samples were flat to within 2 MiB. The growth was
		// real and it was the working set, which is exactly the reading this
		// lane must not send anyone chasing.
		let nextIndex = 0;
		const warm = await driveAtRate({ ms: WARMUP_MS, ratePerSecond, drive, startIndex: nextIndex });
		nextIndex = warm.nextIndex;
		const warmErrorRate = warm.requests > 0 ? warm.errors / warm.requests : 1;
		const baselineP95 = quantile(warm.latencies, 0.95);

		// SETTLE. Collect, then keep working through a resettle window that is
		// deliberately NOT sampled, and only open the window once the reading has
		// stopped MOVING - in either direction.
		//
		// Both halves matter, and the second is the one that is easy to get
		// backwards. After a forced collection the resident set does not drift
		// down to a resting point; it CLIMBS back to the working set, steeply and
		// almost perfectly linearly. A settle rule that waits only for the
		// reading to stop falling therefore reports "settled" at the exact
		// instant the climb begins, and the window opens on the most
		// leak-shaped stretch a healthy process ever produces. Stability here
		// means no trend across a run of rounds, not one round that failed to
		// fall - see settleOutcome below.
		//
		// The collection is also the retention gate's baseline: forced until two
		// readings agree. No cooldown before it, unlike the final reading - the
		// cooldown exists for the connections gate, which reads only the final.
		const baseline = await settledProbe(port, probeAgent);
		nextIndex =(await driveAtRate({ ms: RESETTLE_MS, ratePerSecond, drive, startIndex: nextIndex })).nextIndex;
		/** @type {'settled' | 'settled-by-release' | 'unsettled' | null} */
		let outcome = null;
		/** Every settle reading, kept in the record: a false alarm is unarguable with them and guesswork without. */
		const settleReadings = [];
		while (outcome === null) {
			nextIndex = (await driveAtRate({ ms: 4000, ratePerSecond, drive, startIndex: nextIndex })).nextIndex;
			const { rss } = await probe(port, 'mem', probeAgent);
			settleReadings.push(rss);
			// Steady means no trend over the trailing eight rounds, half a minute:
			// longer than the plateaus a step-wise working set holds between
			// jumps, so the window never opens just before the next step, and a
			// trend rather than adjacent deltas, so collections that drop more
			// than the band every few rounds do not read as never settling.
			// At the round cap a process still releasing memory opens the window
			// annotated settled-by-release (see settleOutcome for the masking
			// risk that carries); a climb stays unsettled.
			outcome = settleOutcome(settleReadings);
		}
		const settled = outcome !== 'unsettled';

		// WINDOW. Sample every 2s while the same workload continues.
		/** @type {number[]} */
		const rss = [];
		const windowMs = minutes * 60000;
		const sliceMs = 2000;
		let requests = 0;
		let errors = 0;
		/** @type {number[]} */
		const latencies = [];
		/** Per-slice achieved rate, so the record states the workload applied rather than the one requested. */
		const achieved = [];
		for (let elapsed = 0; elapsed < windowMs; elapsed += sliceMs) {
			const slice = await driveAtRate({ ms: sliceMs, ratePerSecond, drive: windowDrive, startIndex: nextIndex });
			nextIndex = slice.nextIndex;
			achieved.push(slice.achievedRatePerSecond);
			requests += slice.requests;
			errors += slice.errors;
			latencies.push(...slice.latencies);
			rss.push((await probe(port, 'mem', probeAgent)).rss);
		}

		// FINAL. Every client this scenario opened is closed, and the cooldown
		// gives each close time to finish, which is what makes the connection
		// count mean "still registered".
		for (const ws of sockets) ws.close();
		await sleep(COOLDOWN_MS);
		const final = await settledProbe(port, probeAgent);

		const verdict = judge({
			rss, errors, requests, baselineP95,
			windowP95: quantile(latencies, 0.95),
			settled,
			retained: {
				baseline: retainedBytes(baseline),
				final: retainedBytes(final),
				settled: !baseline.unsettled && !final.unsettled
			},
			connectionsAfter: final.connections
		});

		// The warmup is held to the SAME error rate as the window, not to zero.
		// A stricter gate on the baseline than on the measurement is how a lane
		// starts failing for reasons nobody acts on.
		if (warmErrorRate > MAX_ERROR_RATE) {
			verdict.health.push(`the warmup itself lost ${(warmErrorRate * 100).toFixed(2)}% of ${warm.requests} requests`);
		}

		return {
			scenario: name, port, ratePerSecond, minutes,
			requests, errors, baselineP95, windowP95: quantile(latencies, 0.95),
			rss, settled, settleOutcome: outcome, settleReadings, warmRequests: warm.requests, warmErrors: warm.errors,
			achievedRatePerSecond: achieved.length > 0 ? achieved.reduce((a, b) => a + b, 0) / achieved.length : 0,
			settledRounds: { baseline: baseline.rounds, final: final.rounds },
			connectionsAfter: final.connections,
			...verdict
		};
	} finally {
		for (const ws of sockets) { try { ws.terminate(); } catch { /* gone */ } }
		for (const agent of agents) agent.destroy();
		probeAgent.destroy();
		child.kill('SIGKILL');
		void output;
	}
}

/** Read either --name value or --name=value without silently dropping a value. */
export function readFlag(argv, name, fallback) {
	const key = `--${name}`;
	const at = argv.findIndex((arg) => arg === key || arg.startsWith(key + '='));
	if (at < 0) return fallback;
	const inline = argv[at].startsWith(key + '=');
	const value = inline ? argv[at].slice(key.length + 1) : argv[at + 1];
	if (value === undefined || value === '' || (!inline && value.startsWith('--'))) {
		throw new Error(`${key} requires a value`);
	}
	return value;
}

async function main() {
	const argv = process.argv.slice(2);
	const flag = (name, fallback) => readFlag(argv, name, fallback);
	const minutesText = flag('minutes', '3');
	const minutes = Number(minutesText);
	// Refused before anything is built: a value that is not a number would run
	// every warmup and settle and then report a window it never measured.
	if (!Number.isFinite(minutes) || minutes < LEAK_LANE_THRESHOLDS.minWindowMinutes || minutes > LEAK_LANE_THRESHOLDS.maxWindowMinutes) {
		console.error(`--minutes must be a number from 1 to 60, got "${minutesText}"`);
		process.exit(2);
	}
	const only = flag('scenario', 'all');
	const outDir = flag('out', DEFAULT_OUT);
	const scenarios = only === 'all' ? SCENARIOS : [only];
	if (!scenarios.every((s) => SCENARIOS.includes(s))) {
		console.error(`unknown scenario "${only}" - one of: ${SCENARIOS.join(', ')}, or all`);
		process.exit(2);
	}

	/** @type {any[]} */
	const records = [];
	let exit = 0;
	for (const name of scenarios) {
		console.log(`\n[leak-lane] ${name}: warmup ${WARMUP_MS / 1000}s, collect, resettle ${RESETTLE_MS / 1000}s unsampled, ` +
			`settle until steady, then a ${minutes} minute window`);
		let record;
		try {
			record = await runScenario(name, { minutes });
		} catch (err) {
			console.error(`[leak-lane] ${name}: HEALTH - ${err.message}`);
			records.push({ scenario: name, health: [err.message], failing: false });
			exit = Math.max(exit, 2);
			continue;
		}
		records.push(record);

		const rssMiB = record.rss.map((b) => (b / 1048576).toFixed(0)).join(' ');
		console.log(`[leak-lane] ${name}: ${record.requests} requests at ${record.achievedRatePerSecond.toFixed(0)}/s ` +
			`(asked ${record.ratePerSecond}/s), ${record.errors} failed, ` +
			`p95 ${record.baselineP95.toFixed(1)}ms warmed -> ${record.windowP95.toFixed(1)}ms`);
		console.log(`[leak-lane] ${name}: rss MiB over the window: ${rssMiB}`);
		console.log(`[leak-lane] ${name}: fit r-squared ${record.growth.rSquared.toFixed(2)}, verdict ${record.growth.reason}`);
		console.log(`[leak-lane] ${name}: retained (heap+external) ${(record.retained.baseline / 1048576).toFixed(1)} MiB -> ` +
			`${(record.retained.final / 1048576).toFixed(1)} MiB (${(record.retained.ratio * 100).toFixed(1)}%, settled over ` +
			`${record.settledRounds.baseline}/${record.settledRounds.final} collections), ` +
			`connections after cooldown ${record.connectionsAfter}`);
		if (record.settleReadings) {
			console.log(`[leak-lane] ${name}: settle MiB before the window opened: ` +
				record.settleReadings.map((b) => (b / 1048576).toFixed(0)).join(' ') +
				(record.settleOutcome === 'settled-by-release' ? ' (settled-by-release: still releasing at round ' + SETTLE_MAX_ROUNDS + ')'
					: record.settled ? '' : ' (NEVER STEADY)'));
		}

		if (name === 'selfcheck') {
			// Inverted on purpose - this scenario is leaking by construction - and
			// typed on purpose: only the growth gate's own detection counts. See
			// selfCheckVerdict for why a failing verdict alone is not detection.
			const check = selfCheckVerdict(record);
			if (check.pass) {
				console.log(`[leak-lane] selfcheck: PASS - ${check.reason}`);
			} else {
				console.error(`[leak-lane] selfcheck: FAIL - ${check.reason}`);
				exit = Math.max(exit, 1);
			}
		} else if (record.failing) {
			for (const line of record.failures) console.error(`[leak-lane] ${name}: FAIL - ${line}`);
			exit = Math.max(exit, 1);
		} else {
			console.log(`[leak-lane] ${name}: PASS`);
		}
		for (const line of record.health) {
			console.error(`[leak-lane] ${name}: HEALTH - ${line}`);
			exit = Math.max(exit, 2);
		}
	}

	try {
		mkdirSync(outDir, { recursive: true });
		const file = path.join(outDir, `leak-lane-${process.pid}.json`);
		writeFileSync(file, JSON.stringify({ node: process.version, platform: process.platform, records }, null, '\t'));
		console.log(`\n[leak-lane] record written to ${file}`);
	} catch (err) {
		console.error(`[leak-lane] could not write the record: ${err.message}`);
	}

	process.exit(exit);
}

// Importing this module for its rules must not start a server.
if (isScriptEntry(import.meta.url)) {
	main().catch((err) => {
		console.error(`[leak-lane] ${err.stack || err.message}`);
		process.exit(2);
	});
}
