let basePlatform;
let opens = 0;
let closes = 0;
export function upgrade({ headers }) {
	const failure = headers['x-setup-failure'];
	if (failure === 'early') {
		// Asked about the user data right before its slots are declared.
		const original = Object.getOwnPropertySymbols;
		Object.getOwnPropertySymbols = function (target) {
			if (target?.failure === failure) {
				Object.getOwnPropertySymbols = original;
				throw new Error('fixture early setup failed');
			}
			return original(target);
		};
	} else if (failure === 'platform') {
		const original = Object.create;
		Object.create = function (prototype, properties) {
			if (prototype === basePlatform) {
				Object.create = original;
				throw new Error('fixture platform allocation failed');
			}
			return original(prototype, properties);
		};
	} else if (failure === 'welcome') {
		// Native setup registers the socket as a key. Dev registers its
		// uWS-shaped wrapper as a value. Refuse just this welcome send.
		const original = WeakMap.prototype.set;
		WeakMap.prototype.set = function (key, value) {
			const socket = typeof key?.getUserData === 'function' ? key : value;
			if (typeof socket?.getUserData === 'function' && typeof socket.send === 'function') {
				WeakMap.prototype.set = original;
				const send = socket.send;
				socket.send = function (payload, ...args) {
					if (typeof payload === 'string' && payload.startsWith('{"type":"welcome"')) return 2;
					return send.call(this, payload, ...args);
				};
			}
			return original.call(this, key, value);
		};
	} else if (failure === 'registration') {
		const original = Set.prototype.add;
		Set.prototype.add = function (value) {
			const result = original.call(this, value);
			// A uWS socket, or a dev-server socket once it carries its user data
			// (the ws server's own client set sees it earlier, without).
			if (typeof value?.getUserData === 'function' || (typeof value === 'object' && value !== null && Object.hasOwn(value, '__userData'))) {
				Set.prototype.add = original;
				throw new Error('fixture connection registration failed');
			}
			return result;
		};
		// Production keeps the records of its sockets in a list.
		const push = Array.prototype.push;
		Array.prototype.push = function (...values) {
			if (typeof values[0]?.ws?.getUserData === 'function') {
				Array.prototype.push = push;
				throw new Error('fixture connection registration failed');
			}
			return push.apply(this, values);
		};
	}
	return { failure };
}
export function attribution(data) {
	if (data.failure === 'frozen-refusal' || data.failure === 'frozen-setup') Object.freeze(data);
	if (data.failure === 'refusal' || data.failure === 'frozen-refusal') throw new Error('fixture attribution failed');
	return null;
}
export function open(ws, { platform }) {
	basePlatform = Object.getPrototypeOf(platform);
	opens++;
	platform.send(ws, 'probe', 'counts', { opens, closes, connections: platform.connections });
}
export function close() { closes++; }
