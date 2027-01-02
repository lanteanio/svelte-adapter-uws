// Publishes from every place an app can publish from: the message hook, the
// subscribe hook, a timer, and the route `publish`.

const TOPIC = 'bench';
const text = new TextDecoder();
const micros = () => { const [seconds, nanos] = process.hrtime(); return Math.round(seconds * 1e6 + nanos / 1e3); };
let timer;

/** Answers `{ cmd }`, publishes everything else, and answers that too when it has an `ack`. */
export function message(ws, { data, platform }) {
	const value = JSON.parse(text.decode(data));
	if (value.cmd === undefined) {
		platform.publish(value.to ?? TOPIC, 'tick', value);
		if (value.ack !== undefined) platform.send(ws, 'control', 'ack', value.n);
	} else if (value.cmd === 'cpu') {
		platform.send(ws, 'control', 'cpu', { pid: process.pid, ...process.cpuUsage() });
	} else if (value.cmd === 'timer') {
		// `rate` messages a second in one burst every `every` milliseconds.
		clearInterval(timer);
		const { rate, every, count, first, pad } = value;
		// The clock of the program: Bun and Node count from different moments.
		const start = micros(), ahead = Math.round(value.now) - start;
		let sent = 0;
		timer = setInterval(() => {
			const due = Math.min(count, Math.floor((micros() - start) * rate / 1e6));
			const t = String(micros() + ahead).padStart(16, '0');
			while (sent < due) platform.publish(TOPIC, 'tick', { n: String(first + sent++).padStart(12, '0'), t, p: pad });
			if (sent === count) clearInterval(timer);
		}, every);
	}
}

/** A subscription to `join:<n>:<t>:<p>` publishes, as a plugin announces a new member. */
export function subscribe(_ws, topic, { platform }) {
	if (!topic.startsWith('join:')) return;
	const [, n, t, p] = topic.split(':');
	platform.publish(TOPIC, 'tick', { n, t, p });
}
