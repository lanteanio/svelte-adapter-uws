import { KIT3_MODULE_TOKEN } from '$app/env/private';
import { state } from './shared.js';
import { capabilities } from './capabilities.js';
const moduleToken = KIT3_MODULE_TOKEN;
export function subscribe() { return moduleToken === 'fixture-secret'; }

export function message(ws, { data, platform }) {
	const frame = JSON.parse(Buffer.from(data).toString());
	if (frame.type === 'fixture-capabilities') {
		ws.send(JSON.stringify({ type: 'capabilities', ...capabilities() }));
		return;
	}
	if (frame.type === 'fixture-publish') {
		state.messages++;
		platform.publish('kit3', 'roundtrip', frame.payload, { seq: false });
	}
}
