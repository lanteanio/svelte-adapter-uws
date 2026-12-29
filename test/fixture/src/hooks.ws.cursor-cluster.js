// Cursor trackers that send less to some viewers, for the suite with several
// workers. The room name picks the tracker: `view-1` uses `view`.
import { threadId } from 'node:worker_threads';
import { createCursor } from 'svelte-adapter-uws/plugins/cursor';

const backpressure = { enabled: true, maxBufferedBytes: 4096 };
const trackers = {
	view: createCursor({ throttle: 0, viewport: true }),
	slow: createCursor({ throttle: 0, backpressure }),
	both: createCursor({ throttle: 0, topicThrottle: 0, viewport: true, backpressure }),
	tap: createCursor({ throttle: 0, backpressure }),
	plain: createCursor({ throttle: 0 })
};
const pick = (topic) => trackers[topic.split('-')[0]];
const junk = 'x'.repeat(1 << 18);

export function upgrade() { return {}; }

export function message(ws, ctx) {
	const { msg, platform } = ctx;
	if (msg?.type === 'where') return platform.send(ws, 'rpc', 'where', threadId);
	if (msg?.type === 'stats') return platform.send(ws, 'rpc', 'stats', pick(msg.topic).stats());
	if (msg?.type === 'pressure') {
		const queued = [];
		platform.forEachSubscriber('__cursor:' + msg.topic, (peer) => {
			if (peer !== ws) queued.push(platform.bufferedAmount(peer));
		});
		return platform.send(ws, 'rpc', 'pressure', {
			queued, limit: backpressure.maxBufferedBytes, bpSkips: pick(msg.topic).stats().bpSkips
		});
	}
	if (msg?.type === 'fill') {
		for (let i = 0; i < 400 && platform.bufferedAmount(ws) <= backpressure.maxBufferedBytes; i++) platform.send(ws, 'junk', 'junk', junk);
		return;
	}
	if (msg?.type === 'tap') return void platform.subscribe(ws, '__cursor:' + msg.topic);
	if (msg?.type === 'watch') {
		const watch = platform[Symbol.for('adapter-uws.platform.relay-watch')];
		watch('__cursor:' + msg.topic, ({ event, data }) => platform.send(ws, 'watched', event, data));
		return;
	}
	pick(msg.topic).hooks.message(ws, ctx);
}

export function close(ws, ctx) {
	for (const tracker of Object.values(trackers)) tracker.hooks.close(ws, ctx);
}
