import { ensureSocketRecord, socketRecord } from '../utils/socket-record.js';
import { ADD_VALIDATED_TOPIC, LogicalSubscriptionSet, receivedTopics, receivesTopic } from '../utils/subscription-topics.js';

const SUBSCRIPTIONS_SLOT = /* @__PURE__ */ Symbol.for('adapter-uws.ws.subscriptions');
const REGISTRY_STATES_SLOT = /* @__PURE__ */ Symbol.for('adapter-uws.subscription-registry-states');
const REGISTRY_SETTLED_STATE = 2;

// A topic maps to its members. One member is the common case (a topic per user,
// a page nobody else has open), and a route change joins and leaves such a
// topic, so it maps to the socket's own Member, which every topic that socket
// holds alone shares. A second member turns the entry into a Room.
//
// A Map or Set that changes often leaves outgrown tables behind, and V8 keeps
// those and what was in them until a full collection. Therefore the tables hold
// the small Member and never the socket, and a Member lets go of its socket when
// the connection is over.
//
// A fan-out may run application code that removes and re-adds a membership.
// Iterating the live Set would visit that socket again. Reuse an immutable
// snapshot until membership changes, then drop it immediately. Callers still
// check the live membership on each socket before delivering. The shared
// one-element list never changes, so it needs no snapshot.
class Member {
	constructor(/** @type {any} */ ws) {
		/** @type {any} */
		this.ws = ws;
		/** @type {any[] | null} */
		this.alone = [ws];
	}

	get size() { return 1; }

	read() { return this.alone; }

	release() { this.ws = this.alone = null; }
}

class Room {
	/** @param {Member} a @param {Member} b */
	constructor(a, b) {
		const set = new Set();
		set.add(a);
		set.add(b);
		this.set = set;
		/** @type {any[] | null} */
		this.snapshot = null;
	}

	get size() { return this.set.size; }

	read() {
		if (this.snapshot !== null) return this.snapshot;
		const sockets = [];
		for (const member of this.set) sockets.push(member.ws);
		return this.snapshot = sockets;
	}
}

const empty = /* @__PURE__ */ Object.freeze([]);

/**
 * Index who receives each topic: logical subscriptions, including tracked
 * plugin joins made through another copy of the adapter (the underlying Set is
 * shared across copies), and joins made with `ws.subscribe()`.
 * @param {{ size: number } & Iterable<any>} connections
 */
export function createSubscriberIndex(connections) {
	const setAdd = Set.prototype.add;
	const setDelete = Set.prototype.delete;
	/** @type {Map<string, Room | Member>} */
	const rooms = new Map();
	let attached = 0;

	/** @param {string} topic @param {Member} member */
	function join(topic, member) {
		const room = rooms.get(topic);
		if (room === undefined) {
			rooms.set(topic, member);
		} else if (room instanceof Room) {
			room.set.add(member);
			room.snapshot = null;
		} else if (room !== member) {
			rooms.set(topic, new Room(room, member));
		}
	}

	/** @param {string} topic @param {Member} member */
	function leave(topic, member) {
		const room = rooms.get(topic);
		if (room === member) {
			rooms.delete(topic);
		} else if (room instanceof Room && room.set.delete(member)) {
			room.snapshot = null;
			if (room.set.size === 0) rooms.delete(topic);
		}
	}

	class Memberships extends LogicalSubscriptionSet {
		/** Stands for this socket in the topics while it is attached. @type {Member | null} */
		#member = null;

		/** The registry of a socket that is attached to this index. @param {any} ws @returns {Memberships | null} */
		static #of(ws) {
			const registry = socketRecord(ws)?.registry;
			return registry && #member in registry ? registry : null;
		}

		static attach(ws, subscriptions) {
			if (Memberships.#of(ws)) return;
			const member = subscriptions.#member = new Member(ws);
			ensureSocketRecord(ws).registry = subscriptions;
			attached++;
			for (const topic of receivedTopics(subscriptions)) join(topic, member);
		}

		static mute(ws) {
			const subscriptions = Memberships.#of(ws);
			const member = subscriptions?.#member;
			if (!member) return;
			subscriptions.#member = null;
			for (const topic of Set.prototype.values.call(subscriptions)) leave(topic, member);
			if (subscriptions.direct) for (const topic of subscriptions.direct.keys()) leave(topic, member);
			member.release();
		}

		static detach(ws) {
			Memberships.mute(ws);
			if (!Memberships.#of(ws)) return;
			ensureSocketRecord(ws).registry = null;
			attached--;
		}

		addDirect(topic, byHook) {
			if (!super.addDirect(topic, byHook)) return false;
			if (this.#member !== null) join(topic, this.#member);
			return true;
		}

		add(topic) {
			const size = this.size;
			super.add(topic);
			const member = this.#member;
			if (member !== null && this.size !== size) join(topic, member);
			return this;
		}

		[ADD_VALIDATED_TOPIC](topic) {
			const size = this.size;
			setAdd.call(this, topic);
			if (this.size === size) return false;
			const member = this.#member;
			if (member !== null) join(topic, member);
			return true;
		}

		delete(topic) {
			const direct = this.deleteDirect(topic);
			const removed = setDelete.call(this, topic);
			const member = this.#member;
			if ((removed || direct) && member !== null) leave(topic, member);
			return removed;
		}

		clear() {
			const member = this.#member;
			if (member !== null) {
				for (const topic of this) if (!this.direct?.has(topic)) leave(topic, member);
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
		// An open socket that receives nothing any more, because its close waits
		// for the send buffer: out of every topic, its own set untouched.
		mute: Memberships.mute,

		// A partial index cannot answer for foreign connection registries.
		// Retain the full walk for hosts supplying their own socket collection.
		members(topic) {
			if (attached !== connections.size) return connections;
			const room = rooms.get(topic);
			return room === undefined ? empty : room.read();
		},

		/**
		 * What the index holds of a topic, for a look at its members later: undefined
		 * without any, null when it does not know every connection.
		 * @param {string} topic
		 */
		room(topic) { return attached !== connections.size ? null : rooms.get(topic); },

		/**
		 * The members of a room, the same list for as long as they are the same. None for
		 * the one of a connection that has ended since.
		 * @param {Room | Member} room @returns {any[]}
		 */
		read(room) { return room.read() ?? empty; },

		any(topics) {
			if (attached !== connections.size) return connections;
			const result = new Set();
			for (const topic of topics) {
				const room = rooms.get(topic);
				if (room === undefined) continue;
				for (const ws of room.read()) result.add(ws);
			}
			return result;
		},

		/**
		 * How many sockets receive `topic`. A closing socket stays counted until its
		 * close hook has returned.
		 * @param {string} topic
		 */
		count(topic) {
			if (attached !== connections.size) {
				const states = /** @type {any} */ (globalThis)[REGISTRY_STATES_SLOT];
				let total = 0;
				for (const ws of connections) {
					try {
						const subs = ws.getUserData()?.[SUBSCRIPTIONS_SLOT];
						if (receivesTopic(subs, topic) && subs.settled !== true && states?.get(subs) !== REGISTRY_SETTLED_STATE) total++;
					} catch { /* closed */ }
				}
				return total;
			}
			return rooms.get(topic)?.size ?? 0;
		},

		get size() { return rooms.size; },

		/** Every topic a socket holds, as the keys of the live index. */
		topics() { return rooms; }
	};
}
