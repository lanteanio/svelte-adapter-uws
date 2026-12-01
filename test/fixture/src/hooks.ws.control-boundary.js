import { WS_PENDING_REQUESTS } from '../../../src/runtime/utils/ws-symbols.js';

export function message(ws, { data, msg, platform }) {
	if (msg?.type === 'arm-reply') {
		// Substitute one failing local completion for a pending server request.
		ws.getUserData()[WS_PENDING_REQUESTS] = new Map([[1, {
			resolve() { throw new Error('test completion failed'); },
			reject() {},
			timer: undefined
		}]]);
		platform.send(ws, 'probe', 'armed', null);
		return;
	}
	platform.send(ws, 'probe', 'application', {
		raw: Buffer.from(data).toString(),
		parsed: msg?.type ?? null
	});
}
