const APP_KEY = Symbol.for('fixture.application.value');
const PLATFORM = Symbol.for('adapter-uws.ws.platform');
const SUBSCRIPTIONS = Symbol.for('adapter-uws.ws.subscriptions');
const SESSION = Symbol.for('adapter-uws.ws.session-id');
const CAPS = Symbol.for('adapter-uws.ws.caps');

export function createReuseHandler() {
	let saved;
	return {
		upgrade({ headers }) {
			if (headers['x-reuse-data'] === 'reserved') {
				return { ['__proto__']: 'ignored', application: 'kept', [APP_KEY]: 'symbol-kept',
					nested: { ['__proto__']: 'ordinary nested value' } };
			}
			if (headers['x-reuse-data'] === 'proto-object') {
				return JSON.parse('{"__proto__":{"x":1},"userId":"u"}');
			}
			if (headers['x-reuse-data'] === 'proto-null') {
				return JSON.parse('{"__proto__":null,"userId":"u2"}');
			}
			if (headers['x-reuse-data'] === 'native-methods') {
				const data = { unsubscribe: 0, end: 1, send: null, getUserData: 1, subscribe: 0, close: 0, userId: 'u3' };
				Object.defineProperty(data, 'ping', {
					enumerable: true,
					get() { throw new Error('reserved native method key read'); }
				});
				return data;
			}
			if (headers['x-reuse-data'] === 'direct') return saved;
			if (headers['x-reuse-data'] === 'spread') return { ...saved, additional: 'kept' };
			if (headers['x-reuse-data'] === 'application-fields') {
				return {
					application: 'kept', [APP_KEY]: 'symbol-kept', __upgradeResponse: true, resume: 'saved',
					userData: { label: 'nested' },
					headers: { 'x-application-metadata': 'stored' }
				};
			}
			return { application: 'kept', [APP_KEY]: 'symbol-kept' };
		},
		async open(ws, { platform }) {
			const data = ws.getUserData();
			if (data.userId !== undefined) {
				const proto = Object.getPrototypeOf(ws);
				platform.send(ws, 'probe', 'copied', {
					userId: data.userId,
					ownProto: Object.hasOwn(data, '__proto__'),
					hasX: 'x' in data,
					ownUnsubscribe: Object.hasOwn(data, 'unsubscribe'),
					ownSend: Object.hasOwn(data, 'send'),
					ownGetUserData: Object.hasOwn(data, 'getUserData'),
					endEnumerable: Object.prototype.propertyIsEnumerable.call(data, 'end'),
					protoSend: typeof proto?.send,
					protoGetUserData: typeof proto?.getUserData,
					wsSend: typeof ws.send,
					wsEnd: typeof ws.end,
					wsUnsubscribe: typeof ws.unsubscribe,
					wsGetUserData: typeof ws.getUserData
				});
				return;
			}
			const first = saved === undefined;
			const previousPlatform = saved?.[PLATFORM];
			const previousSession = saved?.[SESSION];
			const staleCaps = data[CAPS]?.has('fixture-capability') ?? false;
			const staleMembership = data[SUBSCRIPTIONS]?.has('first-only') ?? false;
			if (first) {
				saved = data;
				data[CAPS] = new Set(['fixture-capability']);
				await platform.subscribe(ws, 'first-only');
			}
			platform.send(ws, 'probe', 'copied', {
				first, application: data.application, symbol: data[APP_KEY], additional: data.additional,
				...(data.nested ? { ownReserved: Object.hasOwn(data, '__proto__'), nested: data.nested.__proto__, send: typeof ws.send } : {}),
				...(data.__upgradeResponse === true ? {
					metadata: true, resume: data.resume, nestedData: data.userData, storedHeaders: data.headers
				} : {}),
				freshPlatform: first || platform !== previousPlatform,
				freshSession: first || data[SESSION] !== previousSession,
				staleMembership, staleCaps,
				originalMembership: saved[SUBSCRIPTIONS].has('first-only')
			});
		},
		unsubscribe(ws, topic, { platform }) {
			platform.send(ws, 'probe', 'unsubscribed', { topic });
		},
		message(ws, { msg }) {
			if (msg?.type === 'close-me') ws.end(1000, 'ended-cleanly');
		}
	};
}
