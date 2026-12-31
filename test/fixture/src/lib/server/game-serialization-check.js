// Exercise ordinary application serialization failures and subsequent publication.
export function checkGameSerialization(ws, platform, topic) {
	const refused = { toJSON() { throw new TypeError('value is unavailable'); } };
	let gameRejected = false;
	let batchRejected = false;
	try { platform.publishGame(ws, topic, 'refused-game', null, refused); }
	catch { gameRejected = true; }
	try {
		platform.publishBatched([
			{ topic, event: 'refused-prefix', data: 1 },
			{ topic: topic + ':other', event: 'refused-tail', data: refused }
		]);
	} catch { batchRejected = true; }
	let calls = 0;
	platform.publishBatched([
		{ topic: topic + ':batch', event: 'accepted-batch', data: { toJSON() { return ++calls; } } },
		{ topic: topic + ':other', event: 'other', data: 2 }
	]);
	let compactReads = 0;
	const position = { get internal() { return ++compactReads; }, toJSON() { return { x: 1 }; } };
	const accepted = platform.publishGame(ws, topic, 'accepted-game', position, 'input-1');
	platform.send(ws, 'probe', 'application-serialization-checked', { gameRejected, batchRejected, calls, compactReads, seq: accepted.seq });
}

export function checkGameJsonParity(ws, platform, topic) {
	class User {
		constructor(id) { this.id = id; this.passwordHash = 'hidden'; }
		toJSON() { return { id: this.id }; }
	}
	const list = [new User(3)];
	list.toJSON = () => [{ id: 4 }];
	platform.publishGame(ws, topic, 'serialized', {
		user: new User(1), nested: [new User(2)],
		at: new Date('2026-01-02T03:04:05.000Z'),
		url: new URL('https://example.test/a')
	});
	platform.publishGame(ws, topic, 'array', list);
	platform.publishGame(ws, topic, 'plain', { dx: 1 });
	platform.publishGame(ws, topic, 'bytes', Uint8Array.of(7, 8));
	platform.send(ws, 'probe', 'game-json-parity-checked', null);
}
