import { ensureSocketRecord, socketRecord } from './socket-record.js';

/** A socket in the list has a record. @param {any} ws */
const recordOf = (ws) => /** @type {NonNullable<ReturnType<typeof socketRecord>>} */ (socketRecord(ws));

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
 */
export class OpenSockets {
	/** @type {any[]} A socket that left is `null` until the list is closed up. */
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
		record.holder = this;
		record.at = this.#list.length;
		record.turn = ++this.#turns;
		this.#list.push(ws);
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
		for (const ws of this.#list) if (ws !== null) recordOf(ws).holder = null;
		this.#list.length = 0;
		this.#size = 0;
		this.#moves++;
	}

	#closeUp() {
		const list = this.#list;
		let to = 0;
		for (let from = 0; from < list.length; from++) {
			const ws = list[from];
			if (ws === null) continue;
			recordOf(ws).at = to;
			list[to++] = ws;
		}
		list.length = to;
		this.#moves++;
	}

	/** @param {(ws: any, again: any, sockets: OpenSockets) => void} callback @param {any} [self] */
	forEach(callback, self) {
		for (const ws of this) callback.call(self, ws, ws, this);
	}

	values() { return this[Symbol.iterator](); }

	[Symbol.iterator]() {
		const sockets = this;
		let at = 0, moves = this.#moves, turn = 0, over = false;
		return {
			next() {
				if (over) return { value: undefined, done: true };
				const list = sockets.#list;
				if (moves !== sockets.#moves) {
					// The sockets moved up: go back to the first that has not had its turn.
					moves = sockets.#moves;
					if (at > list.length) at = list.length;
					while (at > 0 && (list[at - 1] === null || recordOf(list[at - 1]).turn > turn)) at--;
				}
				while (at < list.length) {
					const ws = list[at++];
					if (ws === null) continue;
					turn = recordOf(ws).turn;
					return { value: ws, done: false };
				}
				over = true;
				return { value: undefined, done: true };
			},
			[Symbol.iterator]() { return this; }
		};
	}
}
