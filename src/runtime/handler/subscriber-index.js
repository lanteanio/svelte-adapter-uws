import { LogicalSubscriptionSet } from '../utils/subscription-topics.js';

// A fan-out may run application code that removes and re-adds a membership.
// Iterating the live Set would visit that socket again. Reuse an immutable
// snapshot until membership changes, then drop it immediately. Callers still
// check the live membership on each socket before delivering.
class Room extends Set {
	snapshot = null;

	read() {
		return this.snapshot ??= [...this];
	}
}

const empty = /* @__PURE__ */ Object.freeze([]);

/**
 * Index logical subscriptions, including tracked plugin joins made through
 * another copy of the adapter. The underlying Set is shared across copies.
 * @param {Set<any>} connections
 */
export function createSubscriberIndex(connections) {
	/** @type {Map<string, Room>} */
	const rooms = new Map();
	const registries = new WeakMap();
	let attached = 0;

	function join(topic, ws) {
		let room = rooms.get(topic);
		if (!room) rooms.set(topic, room = new Room());
		room.add(ws);
		room.snapshot = null;
	}

	function leave(topic, ws) {
		const room = rooms.get(topic);
		if (!room || !room.delete(ws)) return;
		room.snapshot = null;
		if (room.size === 0) rooms.delete(topic);
	}

	class Memberships extends LogicalSubscriptionSet {
		#socket = null;

		static attach(ws, subscriptions) {
			if (registries.has(ws)) return;
			subscriptions.#socket = ws;
			registries.set(ws, subscriptions);
			attached++;
			for (const topic of subscriptions) join(topic, ws);
		}

		static detach(ws) {
			const subscriptions = registries.get(ws);
			if (!subscriptions) return;
			subscriptions.#socket = null;
			registries.delete(ws);
			attached--;
			for (const topic of Set.prototype.values.call(subscriptions)) leave(topic, ws);
		}

		add(topic) {
			const size = this.size;
			super.add(topic);
			if (this.#socket !== null && this.size !== size) join(topic, this.#socket);
			return this;
		}

		delete(topic) {
			if (!super.delete(topic)) return false;
			if (this.#socket !== null) leave(topic, this.#socket);
			return true;
		}

		clear() {
			if (this.#socket !== null) {
				for (const topic of this) leave(topic, this.#socket);
			}
			super.clear();
		}
	}

	return {
		createRegistry() { return new Memberships(); },

		// Wait for successful setup. Detach leaves the close hook's subscription
		// snapshot intact while making any later mutations inert for the index.
		attach: Memberships.attach,
		detach: Memberships.detach,

		// A partial index cannot answer for foreign connection registries.
		// Retain the full walk for hosts supplying their own socket collection.
		members(topic) {
			if (attached !== connections.size) return connections;
			return rooms.get(topic)?.read() ?? empty;
		},

		any(topics) {
			if (attached !== connections.size) return connections;
			const result = new Set();
			for (const topic of topics) {
				const room = rooms.get(topic);
				if (room) for (const ws of room) result.add(ws);
			}
			return result;
		},

		get size() { return rooms.size; }
	};
}
