// A client written by PROTOCOL.md alone: it lists what reaches it, event by event.

import { WebSocket } from 'ws';
import { parseBinaryFrame } from '../../src/runtime/wire.js';

/**
 * @param {string} url
 * @param {{ caps?: string[], topics?: string[], name?: string, options?: import('ws').ClientOptions }} [more]
 */
export async function openTurnClient(url, { caps, topics = [], name, options } = {}) {
	const ws = new WebSocket(url, options);
	const ids = new Map();
	/** @type {any} */
	const client = {
		ws,
		/** Every event: topic, number, sequence number. @type {string[]} */
		got: [],
		/** How many events each data frame carried. @type {number[]} */
		frames: [],
		/** Everything else. @type {any[]} */
		control: [],
		send: (/** @type {any} */ value) => ws.send(JSON.stringify(value)),
		/** Several messages that the server reads at once. @param {any[]} values */
		burst(values) { ws._socket.cork(); for (const value of values) client.send(value); ws._socket.uncork(); },
		close: () => ws.terminate()
	};
	const event = (/** @type {any} */ { topic, event: kind, data, seq }) => {
		if (topic === 'control') { client.control.push({ kind, data }); return false; }
		if (typeof topic !== 'string' || typeof kind !== 'string') throw new Error('not an event');
		client.got.push(`${topic} ${data.n}${seq === undefined ? '' : ' #' + seq}`);
		return true;
	};
	ws.on('message', (bytes, isBinary) => {
		if (isBinary) {
			const { topicId, seq, payload } = /** @type {any} */ (parseBinaryFrame(new Uint8Array(/** @type {Buffer} */ (bytes))));
			client.got.push(`${ids.get(topicId)} ${Buffer.from(payload)} #${seq}`);
			return;
		}
		const value = JSON.parse(String(bytes));
		if (value.type === 'batch') {
			for (const one of value.events) {
				if (one.type !== undefined) throw new Error('a batch can only hold events');
				event({ topic: value.topic, event: value.event, ...one });
			}
			client.frames.push(value.events.length);
		} else if (value.topic !== undefined && value.event !== undefined) {
			if (event(value)) client.frames.push(1);
		} else {
			if (value.type === 'wire-id') ids.set(value.id, value.topic);
			client.control.push(value);
		}
	});
	ws.on('close', (code) => { client.got.push('closed ' + code); client.closed = true; });
	client.until = async (/** @type {() => any} */ test, /** @type {number} */ ms = 4000) => {
		const end = Date.now() + ms;
		for (let value; ; await new Promise((resolve) => setTimeout(resolve, 5))) {
			if ((value = test())) return value;
			if (Date.now() > end) throw new Error('waited in vain, got ' + JSON.stringify(client.got.slice(-3)) + " of " + client.got.length);
		}
	};
	await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
	ws.on('error', () => {});
	if (caps) client.send({ type: 'hello', wireRevision: 1, caps });
	if (name) {
		client.send({ name, topics });
		await client.until(() => client.control.find((/** @type {any} */ one) => one.kind === 'named'));
	}
	return client;
}

const TOPICS = ['t0', 't1', 't2', 't3', 'shared-t0', 'shared-t1'];

/** @param {number} seed @returns {() => number} */
const random = (seed) => () => {
	seed = seed + 0x6d2b79f5 | 0;
	let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
	t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
	return ((t ^ t >>> 14) >>> 0) / 4294967296;
};

/**
 * Messages for a hook that publishes, sends, subscribes and closes at random.
 * @param {number} seed @param {string[]} names
 */
function randomOrders(seed, names) {
	const next = random(seed), pick = (/** @type {any[]} */ list) => list[Math.floor(next() * list.length)];
	// Half of the scripts mostly publish, so that much waits.
	const calm = next() < 0.5;
	let n = 0;
	return Array.from({ length: 60 }, () => ({
		later: next() < 0.3,
		steps: Array.from({ length: Math.ceil(next() * (next() < 0.1 ? 120 : 6)) }, () => {
			const what = next() < (calm ? 0.95 : 0.6)
				? pick(['pub', 'pub', 'pub', 'pub', 'pub', 'pub', 'zip', 'batch', 'other', 'binary'])
				: pick(['send', 'raw', 'sub', 'unsub', 'join', 'leave', 'count', 'buffered', 'send', 'sub', 'unsub', ...(next() < 0.1 ? ['end', 'close', 'big', 'kilo'] : [])]);
			const topic = pick(what === 'binary' || what === 'batch' ? TOPICS.slice(0, 2) : /sub|join|leave/.test(what) ? TOPICS : TOPICS.slice(0, 4));
			return [what, pick(names), topic, n++];
		})
	}));
}

/**
 * Six clients of all kinds, a random script, and what differs between that what
 * each of them had to get and what it got.
 * @param {string} url @param {number} seed @param {import('ws').ClientOptions} [options]
 */
export async function playRandom(url, seed, options) {
	const kinds = [undefined, ['batch'], ['batch', 'batch.hoist:1'], ['batch', 'batch.hoist:1', 'steps:1'], ['steps:1'], undefined];
	const driver = await openTurnClient(url, { options });
	const clients = await Promise.all(kinds.map(async (caps, i) => {
		const name = `s${seed}-${i}`;
		return { name, client: await openTurnClient(url, { caps, name, options, topics: TOPICS.filter((_, k) => (i + k + seed) % 3 !== 0) }) };
	}));
	driver.burst(randomOrders(seed, clients.map(({ name }) => name)));
	// What was published in that turn is there once something of a later turn is.
	driver.send({ steps: clients.map(({ name }) => ['send', name, '', 'end']) });
	for (const { client } of clients) await client.until(() => client.closed || client.got.at(-1) === 'own end');
	driver.send({ report: true });
	const { data } = await driver.until(() => driver.control.find((/** @type {any} */ one) => one.kind === 'due'));
	const wrong = driver.control.filter((/** @type {any} */ one) => one.kind === 'wrong').map((/** @type {any} */ one) => 'answers: ' + JSON.stringify(one.data));
	let count = 0;
	// Something else may have published before: compare the steps of the sequence numbers.
	const level = (/** @type {string[]} */ list) => {
		const starts = new Map();
		return list.map((line) => {
			const [text, seq] = line.split(' #'), topic = text.split(' ')[0];
			if (seq === undefined) return line;
			if (!starts.has(topic)) starts.set(topic, Number(seq));
			return text + ' +' + (Number(seq) - starts.get(topic));
		});
	};
	for (const { name, client } of clients) {
		const due = level(data[name]), got = level(client.got);
		count += due.length;
		let at = 0;
		while (at < due.length && due[at] === got[at]) at++;
		if (at === due.length && at === got.length) continue;
		// close() throws away what the transport still holds, which is at most 32 messages.
		if (due.at(-1) === 'closed 1006' && got[at] === 'closed 1006' && got.length === at + 1 && due.length - got.length <= 32) continue;
		wrong.push(`${name} differs at ${at} of ${due.length}/${got.length}: due ${due.slice(at, at + 3)} | got ${got.slice(at, at + 3)}`);
	}
	driver.close();
	for (const { client } of clients) client.close();
	return { wrong, count };
}
