// The plugins, each used the way its documentation shows it. `adapter/` stands
// for the package that is measured: prepare.mjs puts its name there.
import { createCursor } from 'adapter/plugins/cursor';
import { createGroup } from 'adapter/plugins/groups';
import { createPresence } from 'adapter/plugins/presence';
import { createQueue } from 'adapter/plugins/queue';
import { createRateLimit } from 'adapter/plugins/ratelimit';
import { createReplay } from 'adapter/plugins/replay';
import { throttle } from 'adapter/plugins/throttle';
import { message as plain } from './operations.js';

const text = new TextDecoder();
const presence = createPresence({ select: (user) => ({ id: user.id }) });
const cursor = createCursor({ select: (user) => ({ id: user.id }) });
const group = createGroup('bench');
const queue = createQueue({ concurrency: 1, maxSize: 1000 });
const limit = createRateLimit({ points: 1_000_000_000, interval: 1000, keyBy: 'connection' });
const replay = createReplay({ size: 1000 });
const slowly = throttle(16);
let next = 0;

/** @type {Record<string, (ws: any, message: any, platform: any) => any>} */
const operations = {
	observe(ws, _message, platform) { presence.sync(ws, 'room', platform); platform.send(ws, 'bench', 'entered', null); },
	join(ws, _message, platform) { presence.join(ws, 'room', platform); },
	leave(ws, _message, platform) { presence.leave(ws, platform); },
	cursor(ws, { x, y }, platform) { cursor.update(ws, 'room', { x, y }, platform); },
	enter(ws, _message, platform) { group.join(ws, platform); platform.send(ws, 'bench', 'entered', null); },
	group(_ws, message, platform) { group.publish(platform, 'message', message); },
	async queue(ws, message, platform) { await queue.push('k', async () => {}); platform.send(ws, 'bench', 'echo', message); },
	limit(ws, message, platform) { if (limit.consume(ws).allowed) platform.send(ws, 'bench', 'echo', message); },
	record(_ws, message, platform) { replay.publish(platform, 'bench', 'message', message); },
	fill(_ws, message, platform) { for (let i = 0; i < 100; i++) replay.publish(platform, 'past', 'message', { ...message, i }); },
	past(ws, message, platform) { const seq = replay.seq('past'); return replay.replay(ws, 'past', seq - 100, platform, message.n); },
	slowly(_ws, message, platform) { slowly.publish(platform, 'bench', 'message', message); }
};

export const upgrade = () => ({ id: 'user-' + ++next });
export const message = (ws, context) => {
	if (context.isBinary) return plain(ws, context);
	const value = JSON.parse(text.decode(context.data)), operation = operations[value.op];
	return operation === undefined ? plain(ws, context) : operation(ws, value, context.platform);
};
export function close(ws, context) {
	presence.hooks.close(ws, context);
	cursor.hooks.close(ws, context);
	group.hooks.close(ws, context);
}
