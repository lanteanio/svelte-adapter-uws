import { ensureSocketRecord, socketRecord } from './socket-record.js';

/** @typedef {NonNullable<ReturnType<typeof socketRecord>>} SocketRecord */

/**
 * The open sockets, in the order in which they came. A socket is in one such
 * collection at a time. It reads like a Set, also while sockets come and go
 * during a walk.
 *
 * A Set makes a new table every few changes, and in V8 the old table refers to
 * the next one. As soon as one old table has reached the old generation, it
 * keeps all later ones, with every socket that was in them when they were
 * replaced, until the next full collection: closed connections then get copied
 * by every young collection. A list that is changed in place leaves no tables.
 *
 * The list holds the records and not the sockets: V8 has to look up the record of a
 * socket, and a walk over all connections would do that for each of them.
 */
export class OpenSockets {
	/** @type {(SocketRecord | null)[]} A socket that left is `null` until the list is closed up. */
	#list = [];
	#size = 0;
	#turns = 0;
	/** Counts how often the sockets in the list have moved up. */
	#moves = 0;

	get size() { return this.#size; }

	/** @param {any} ws @returns {boolean} */
	has(ws) {
		return socketRecord(ws)?.holder === this;
	}

	/** @param {any} ws */
	add(ws) {
		const record = ensureSocketRecord(ws);
		if (record.holder === this) return this;
		if (record.holder !== null) throw new Error('This socket is in another collection of open sockets.');
		record.ws = ws;
		record.at = this.#list.push(record) - 1;
		record.turn = ++this.#turns;
		record.holder = this;
		this.#size++;
		return this;
	}

	/** @param {any} ws @returns {boolean} whether it was in here */
	delete(ws) {
		const record = socketRecord(ws);
		if (record === undefined || record.holder !== this) return false;
		const list = this.#list;
		list[record.at] = null;
		record.holder = null;
		this.#size--;
		const gaps = list.length - this.#size;
		if (gaps > 32 && gaps > this.#size) this.#closeUp();
		return true;
	}

	clear() {
		for (const record of this.#list) if (record !== null) record.holder = null;
		this.#list.length = 0;
		this.#size = 0;
		this.#moves++;
	}

	#closeUp() {
		const list = this.#list;
		let to = 0;
		for (let from = 0; from < list.length; from++) {
			const record = list[from];
			if (record === null) continue;
			record.at = to;
			list[to++] = record;
		}
		list.length = to;
		this.#moves++;
	}

	/** @param {(ws: any, again: any, sockets: OpenSockets) => void} callback @param {any} [self] */
	forEach(callback, self) {
		const walk = new Walk(this);
		for (let record = walk.next(); record !== null; record = walk.next()) callback.call(self, record.ws, record.ws, this);
	}

	values() { return this[Symbol.iterator](); }

	[Symbol.iterator]() {
		const walk = new Walk(this);
		return {
			next() {
				const record = walk.next();
				return record === null ? { value: undefined, done: true } : { value: record.ws, done: false };
			},
			[Symbol.iterator]() { return this; }
		};
	}

	/**
	 * The cheapest way through all of them: `next()` is the record of the next socket,
	 * with the socket and its user data, or null at the end.
	 */
	walk() { return new Walk(this); }

	/** For a walk. @param {OpenSockets} sockets */
	static list(sockets) { return sockets.#list; }
	/** @param {OpenSockets} sockets */
	static moves(sockets) { return sockets.#moves; }
}

/** Goes through the sockets in the order in which they came, also while some come and go. */
class Walk {
	/** @param {OpenSockets} sockets */
	constructor(sockets) {
		this.sockets = sockets;
		this.list = OpenSockets.list(sockets);
		this.moves = OpenSockets.moves(sockets);
		this.at = 0;
		this.turn = 0;
		this.over = false;
	}

	/** @returns {SocketRecord | null} */
	next() {
		if (this.over) return null;
		if (this.moves !== OpenSockets.moves(this.sockets)) this.back();
		const { list } = this;
		while (this.at < list.length) {
			const record = list[this.at++];
			if (record === null) continue;
			this.turn = record.turn;
			return record;
		}
		this.over = true;
		return null;
	}

	/** The sockets moved up: go back to the first that has not had its turn. */
	back() {
		const { list, turn } = this;
		this.moves = OpenSockets.moves(this.sockets);
		let at = Math.min(this.at, list.length);
		while (at > 0 && (list[at - 1]?.turn ?? Infinity) > turn) at--;
		this.at = at;
	}
}
