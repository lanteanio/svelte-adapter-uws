import { KIT3_MODULE_TOKEN } from '$app/env/private';
import { state } from './shared.js';
import { capabilities } from './capabilities.js';
const moduleToken = KIT3_MODULE_TOKEN;
const instance = crypto.randomUUID();
const lifecycle = globalThis.__kit3HandlerLifecycle ??= { events: [], active: new Set() };
let captured = null;

export async function init({ platform }) {
	await new Promise(resolve => setTimeout(resolve, 10));
	captured = platform;
	lifecycle.active.add(instance);
	lifecycle.events.push({ type: 'init', instance });
}

export async function shutdown() {
	await new Promise(resolve => setTimeout(resolve, 50));
	captured = null;
	lifecycle.active.delete(instance);
	lifecycle.events.push({ type: 'shutdown', instance });
}

export function subscribe() { return moduleToken === 'fixture-secret'; }

export function message(ws, { data, platform }) {
	const frame = JSON.parse(Buffer.from(data).toString());
	if (frame.type === 'fixture-capabilities') {
		ws.send(JSON.stringify({ type: 'capabilities', ...capabilities() }));
		return;
	}
	if (frame.type === 'fixture-lifecycle') {
		ws.send(JSON.stringify({ type: 'fixture-lifecycle', instance, initialized: captured !== null,
			active: [...lifecycle.active], events: lifecycle.events }));
		return;
	}
	if (frame.type === 'fixture-publish') {
		state.messages++;
		(frame.initialized ? captured : platform).publish('kit3', 'roundtrip', frame.payload, { seq: false });
	}
}
