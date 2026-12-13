// The test controls when the initialization step completes.
export async function init({ platform }) {
	const gate = globalThis[Symbol.for('fixture.subscribe.init')];
	gate.started.resolve(platform);
	await gate.finish.promise;
	platform.authorizeWireSubscribe('strict');
}

export async function open(ws, { platform }) {
	await platform.subscribe(ws, 'staff');
	platform.send(ws, 'probe', 'ready', true);
}
