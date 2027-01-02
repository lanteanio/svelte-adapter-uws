import { micros } from './control.js';

const text = new TextDecoder();
/** @type {any} */
let timer;

const digits = (/** @type {number} */ value, /** @type {number} */ length) => String(Math.round(value)).padStart(length, '0');

/**
 * What a message from a client asks for. Each operation is the call an app
 * would make, with nothing around it that only some adapters need.
 * @type {Record<string, (ws: any, message: any, platform: any, data: ArrayBuffer) => any>}
 */
const operations = {
	none() {},
	raw(ws, _message, _platform, data) { ws.send(data, false); },
	send(ws, message, platform) { platform.send(ws, 'bench', 'echo', message); },
	publish(_ws, message, platform) { platform.publish('bench', 'message', message); },
	/** With several workers a number for each message would have to come from outside. */
	share(_ws, message, platform) { platform.publish(message.of ? 'bench:' + (Number(message.n) % message.of) : 'bench', 'message', message, { seq: false }); },
	/** A topic that nobody reads. */
	nobody(_ws, message, platform) { platform.publish('nobody', 'message', message, message.share ? { seq: false } : undefined); },
	/** Each message goes to the next of many topics. */
	topics(_ws, message, platform) { platform.publish('bench:' + (Number(message.n) % message.of), 'message', message); },
	sendTo(_ws, message, platform) { platform.sendTo((/** @type {any} */ user) => user.chosen === true, 'bench', 'message', message); },
	choose(ws) { ws.getUserData().chosen = true; },
	batch(_ws, message, platform) {
		platform.batch(Array.from({ length: message.k }, () => ({ topic: 'bench', event: 'message', data: message })));
	},
	batched(_ws, message, platform) {
		platform.publishBatched(Array.from({ length: message.k }, () => ({ topic: 'bench', event: 'message', data: message })));
	},
	coalesced(ws, message, platform) { platform.sendCoalesced(ws, { key: 'k', topic: 'bench', event: 'message', data: message }); },
	async request(ws, message, platform) {
		await platform.request(ws, 'question', message);
		platform.send(ws, 'bench', 'answered', message.n);
	},
	/** `k` messages in every tick, as a game or a ticker does it. */
	timer(_ws, { k, every, ticks, n, p }, platform) {
		clearInterval(timer);
		let number = Number(n), left = ticks;
		timer = setInterval(() => {
			const t = digits(micros(), 16);
			for (let i = 0; i < k; i++) platform.publish('bench', 'message', { n: digits(number++, 8), t, p });
			if (--left === 0) clearInterval(timer);
		}, every);
	}
};

/** @param {any} ws @param {any} context */
export function message(ws, { data, isBinary, platform }) {
	if (isBinary) { ws.send(data, true); return; }
	const value = JSON.parse(text.decode(data));
	return operations[value.op](ws, value, platform, data);
}
