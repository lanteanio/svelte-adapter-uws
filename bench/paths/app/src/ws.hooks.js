// Every hook an app usually has: who somebody is, what they may read, and what
// happens when they leave.
export { message } from './operations.js';

export function upgrade({ cookies }) {
	return { id: cookies.session ?? 'guest' };
}

export function open() {}

export function subscribe(ws, topic, { platform }) {
	if (ws.getUserData().id === undefined) return false;
	// A topic `join:<number>:<time>:<text>` announces somebody, as a plugin does.
	if (topic.startsWith('join:')) {
		const [, n, t, p] = topic.split(':');
		platform.publish('bench', 'message', { n, t, p });
	}
}

export function unsubscribe() {}

export function resume() {}

export function close() {}
