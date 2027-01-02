import { monotonicNow, setImmediateTimer } from '../runtime.js';
import { detachName } from './topic.js';

// uWebSockets keeps what a turn of the event loop publishes and writes it once
// the turn is over, everything for one subscriber in one system call. Two limits
// undo that for a turn with more than a few messages. A subscriber can have 32
// messages waiting; the next one writes them out at once. And the loop has one
// buffer to collect writes in, which the connection whose data is being read
// holds until all its frames are handled, hooks included. So from the 33rd
// message on, one that is published in a hook costs a system call for each
// subscriber. The turn gets longer, the next one finds more to read, and the
// server stays behind.
//
// A publish that is too much for one of its readers, and every later one to any
// reader of it, therefore waits here for the end of the turn. What a reader waits
// for then goes out as one `batch` frame, built once for all readers of the same
// topics, when its client knows such frames. No client can tell from the order:
// whatever is done to a socket meanwhile - a send, a close, a subscription that
// begins or ends - first hands that socket what it waits for.
//
// How much each reader got is counted only in a turn that publishes more than one
// reader can take. In all others a publish costs one look at the index.
//
// Nothing the application wrote runs while messages are handed on: the transport
// calls back only for a frame it drops, and the handler of that event touches no
// socket.

/** What the transport takes for one reader in a turn: 32 messages, and no more than its buffer of 16 KiB. */
const ROOM = 15008, LEAST = ROOM / 32;

/** A message of that size is written at once and alone, whatever else waits. */
const ALONE = 16384;

/** How much goes out in one turn: half of what a reader may have unsent by default. */
const TURN_BYTES = 524288;

/** More than that many turns' worth does not wait. The oldest then go out inside the turn, one by one. */
const MAX_TURNS = 32;

/** About what one publish takes, and one write of it to one reader. */
const STEP_MS = 0.004;

const pause = new Int32Array(new SharedArrayBuffer(4));

/** The longest frame that is made of several messages. */
const FRAME_UNITS = 64000;

/** Up to that many topics, a socket is asked for each of them whether it is on it. */
const FEW_TOPICS = 8;

/** @type {any[]} */
const NOBODY = [];

/** What the client of a socket can read. */
export const PLAIN = 0, BATCH = 1, HOIST = 2;

/** What stands before the data in an event, and is the same for all of one topic and event. */
const HEAD = /^\{"topic":"(?:[^"\\]|\\.)*","event":"(?:[^"\\]|\\.)*",(?="data":)/;

/**
 * @typedef {{ topic: string, payload: any, binary: boolean, compress: boolean }} Message
 * @typedef {{ payload: any, binary: boolean, compress: boolean, events?: Message[], lost?: { events: number, byteLength: number } }} Frame
 *   `events` when it is made of several messages
 * @typedef {{ topic: string, logical: string, indexes: number[], due: number, sockets: any[] | null | undefined }} Place
 *   where the messages of a topic stand, and who was on it at the last one
 * @typedef {{ kind: number, from: number, messages: number, place: Place | null, parent: Group | null, sockets: any[], last: Place | null, next: Group | null }} Group
 *   sockets that get the same: they are on `place` and on those of `parent`
 */

/** @param {Message | Frame} message */
const sizeOf = ({ payload, binary }) => binary ? payload.byteLength : payload.length;

/** How much of the room of a reader a message takes. @param {number} size */
const loadOf = (size) => size < LEAST || size >= ALONE ? LEAST : size;

/** Only an event can stand in a `batch` frame, not another `batch`. @param {Message} message */
const isEvent = ({ payload, binary }) => !binary && payload.startsWith('{"topic":');

/**
 * A number that is another one in every turn of the event loop. An immediate for
 * each message would tell it too, and cost more than the publish.
 * @returns {() => number}
 */
function createTurnNumber() {
	const timing = /** @type {any} */ (performance.nodeTiming);
	if (timing?.uvMetricsInfo !== undefined) return () => timing.uvMetricsInfo.loopCount;
	let turns = 0; // Node before 22.8
	return () => { setImmediateTimer(() => { turns++; }); return turns; };
}

/**
 * @param {{
 *   index: Pick<ReturnType<typeof import('../handler/subscriber-index.js').createSubscriberIndex>, 'members' | 'room' | 'read'>,
 *   load: typeof import('./socket-receiver.js').turnLoad,
 *   reads: (ws: any) => number,
 *   batching: () => boolean,
 *   maxBackpressure?: number
 * }} surface who receives a topic, how much each of them got, what the client of a
 *   socket can read, whether any of them reads more than single events, and how much
 *   a socket may have unsent
 */
export function createTurnPublishes({ index, load, reads, batching, maxBackpressure }) {
	const half = maxBackpressure && maxBackpressure > 0 ? maxBackpressure / 2 : Infinity;
	const turnBytes = Math.min(TURN_BYTES, half), frameUnits = Math.min(FRAME_UNITS, half), maxBytes = turnBytes * MAX_TURNS;
	const turnNumber = createTurnNumber();
	/** @type {any} */
	let app;
	/** The methods of the transport's sockets. @type {any} */
	let native;
	/** The turn of the event loop that was current when it was last asked for. */
	let asked = -1;
	/** What was published in it until then, and since then: a room, its load, the next room. @type {any[]} */
	let known = [];
	/** @type {any[]} */
	let newer = [];
	let knownLoad = 0, newerLoad = 0;
	/** Whether each reader is counted, until the end of this turn, and under which number. */
	let counting = false, turnId = 1;
	/** Whether a topic has a reader the index does not know: then no publish overtakes one that waits. */
	let strangers = false;
	let scheduled = false;
	/** Who got a part of a burst that is not over, and how many of them took it. @type {any[][]} */
	let served = [];
	let taken = 0;
	/** How long a write for each of its messages would have taken, and when they would all have been written. */
	let patience = 0, until = 0;
	/** Who did not take it in that time either: the burst waits no longer for them. @type {Set<any>} */
	const slow = new Set();
	/** The bytes that wait, and how many came in this turn and in the one before. */
	let bytes = 0, arrived = 0, arrivedBefore = 0;
	/** @type {Message[]} */
	let waiting = [];
	/** The number of the first message that waits. Each one has the next number. */
	let first = 0;
	/** @type {Map<string, Place>} */
	const places = new Map();
	/** The number from which on a socket still has to get its messages. @type {Map<any, number>} */
	const ahead = new Map();
	/** What was last put together for a single socket. The next one is often due the same. @type {{ kind: number, from: number, end: number, own: Place[], frames: Frame[], encoded: boolean, large: boolean } | null} */
	let again = null;

	/** @param {any[]} list @param {any} room @param {number} more */
	function add(list, room, more) {
		if (list.length > 0 && list[list.length - 2] === room) list[list.length - 1] += more;
		else list.push(room, more);
	}

	// Asked with every fourth message. Those before the first time in a turn may belong
	// to the turn before, and count for this one all the same.
	function ask() {
		const now = turnNumber();
		if (asked === now) for (let i = 0; i < newer.length; i += 2) add(known, newer[i], newer[i + 1]);
		else { known = newer; knownLoad = 0; }
		asked = now;
		newer = [];
		knownLoad += newerLoad;
		newerLoad = 0;
		// The next time could be too late.
		if (knownLoad < ROOM - ROOM / 8) return;
		counting = true;
		for (let i = 0; i < known.length; i += 2) load.add(index.read(known[i]), turnId, known[i + 1], Infinity);
		known = [];
		knownLoad = 0;
		asked = -1;
		schedule();
	}

	/** @param {string} topic @param {number} size */
	function note(topic, size) {
		const room = index.room(topic), more = loadOf(size);
		if (room != null) add(newer, room, more);
		newerLoad += more;
		if (newerLoad >= ROOM / 8) ask();
	}

	function schedule() {
		if (scheduled) return;
		scheduled = true;
		setImmediateTimer(turned);
	}

	// One burst goes out bit by bit, for a reader that gets too much at once loses
	// some of it. But when every turn brings more than that, as much as came goes out.
	function turned() {
		scheduled = false;
		if (busy()) { schedule(); return; }
		const most = Math.max(turnBytes, Math.min(arrived, arrivedBefore));
		arrivedBefore = arrived;
		arrived = 0;
		try { flush(most); }
		finally {
			if (waiting.length > 0) schedule();
			else {
				counting = strangers = false;
				arrivedBefore = 0;
				turnId = turnId % 2 ** 29 + 1;
			}
		}
	}

	/** @param {any} ws */
	function unsent(ws) { try { return native.getBufferedAmount.call(ws); } catch { return 0; } } // closed

	/** The first reader that is still taking the last part of a burst. */
	function taking() {
		for (; served.length > 0; served.pop()) {
			const sockets = served[served.length - 1];
			for (; taken < sockets.length; taken++) if (unsent(sockets[taken]) > half && !slow.has(sockets[taken])) return sockets[taken];
			taken = 0;
		}
		return null;
	}

	/** Whether to wait for such a reader, unless much more comes. */
	function busy() {
		if (until === 0 || arrived >= turnBytes) return false;
		const ws = taking();
		if (ws === null) return false;
		if (monotonicNow() < until) return true;
		slow.add(ws);
		return false;
	}

	/** The waiting topics `ws` is on. Throws when it is closed. @param {any} ws @returns {Place[]} */
	function placesOf(ws) {
		const own = [];
		if (places.size <= FEW_TOPICS) {
			for (const place of places.values()) if (native.isSubscribed.call(ws, place.topic)) own.push(place);
		} else for (const topic of native.getTopics.call(ws)) {
			const place = places.get(topic);
			if (place !== undefined) own.push(place);
		}
		return own;
	}

	/**
	 * The messages of these topics from number `from` to before `end`, in order.
	 * @param {Place[]} own @param {number} from @param {number} end
	 */
	function messagesOf(own, from, end) {
		const messages = [];
		let indexes = own[0].indexes;
		if (own.length > 1) {
			let length = 0;
			for (const place of own) length += place.indexes.length;
			const all = new Float64Array(length);
			length = 0;
			for (const place of own) { all.set(place.indexes, length); length += place.indexes.length; }
			indexes = /** @type {any} */ (all.sort());
		}
		for (const index of indexes) if (index >= from && index < end) messages.push(waiting[index - first]);
		return messages;
	}

	/**
	 * The frames for a client that gets these messages. Compressed ones stay alone:
	 * how well two texts compress together says something about them.
	 * @param {Message[]} messages @param {number} kind
	 * @returns {Frame[]}
	 */
	function framesOf(messages, kind) {
		if (kind === PLAIN || messages.length === 1) return messages;
		const frames = [];
		for (let i = 0; i < messages.length;) {
			const start = messages[i];
			let end = i + 1;
			if (!start.compress && isEvent(start)) {
				let units = start.payload.length, head = kind === HOIST ? HEAD.exec(start.payload)?.[0] : undefined;
				for (; end < messages.length; end++) {
					const next = messages[end];
					if (next.compress || !isEvent(next) || (units += next.payload.length) > frameUnits) break;
					if (head !== undefined && !next.payload.startsWith(head)) head = undefined;
				}
				if (end > i + 1) {
					let text = head === undefined ? '{"type":"batch","events":[' : '{"type":"batch",' + head.slice(1) + '"events":[';
					for (let at = i; at < end; at++) text += (at > i ? ',' : '') + (head === undefined ? messages[at].payload : '{' + messages[at].payload.slice(head.length));
					frames.push({ payload: text + ']}', binary: false, compress: false, events: messages.slice(i, end) });
				}
			}
			if (end === i + 1) frames.push(start);
			i = end;
		}
		return frames;
	}

	/** A string would be encoded for every socket. @param {Frame[]} frames @returns {Frame[]} */
	const encoded = (frames) => frames.map((frame) => frame.binary ? frame : { ...frame, payload: Buffer.from(frame.payload) });

	/** @type {any} */
	let receiver;
	/** @type {Frame[]} */
	let received = [];
	/** @type {Frame | null} */
	let sending = null;
	function write() {
		try {
			for (const frame of received) {
				sending = frame;
				native.send.call(receiver, frame.payload, frame.binary, frame.compress);
			}
		} catch { /* closed: nobody is left to get it */ }
		sending = null;
	}

	/** @param {any} ws @param {Frame[]} frames */
	function hand(ws, frames) {
		receiver = ws;
		received = frames;
		if (frames.length === 1) write();
		else if (frames.length > 1) try { native.cork.call(ws, write); } catch { /* closed */ }
		receiver = null;
		received = [];
	}

	/**
	 * Hand a socket more than goes out in a turn. Where it has too much to send, this
	 * waits for the reader, in all no longer than a write for each message would have
	 * taken. Only the next frame shows whether that helped.
	 * @param {any} ws @param {Frame[]} frames
	 */
	function handLarge(ws, frames) {
		let credit = 0, wait = 0, before = 0;
		for (const frame of frames) {
			const time = (frame.events?.length ?? 1) * 2 * STEP_MS, left = credit > 0 ? unsent(ws) : 0;
			if (left > half) {
				wait = Math.min(credit, left < before ? time : Math.max(time, wait * 2));
				Atomics.wait(pause, 0, 0, wait);
				credit -= wait;
			}
			hand(ws, [frame]);
			credit += time;
			before = left + sizeOf(frame);
		}
	}

	/**
	 * Who gets what of the messages before `end`. The sockets of a topic leave the
	 * group they are in for one that has this topic too, so in the end those on the
	 * same topics are together.
	 * @param {number} end
	 */
	function groupsOf(end) {
		/** @type {Map<number, Group>} */
		const starts = new Map();
		/** @type {Map<any, Group>} */
		const groupOf = new Map();
		/** @type {Set<Group>} */
		const groups = new Set();
		const single = places.size === 1;
		let unknown = false;
		for (const place of places.values()) {
			if (place.due === 0) continue;
			let sockets = index.members(place.logical);
			const readers = app.numSubscribers(place.topic);
			// One the index does not know, and who has got something already.
			if (strangers && ahead.size > 0) sockets = new Set([...sockets, ...ahead.keys()]);
			// As many as the transport has: then they are the same ones.
			const same = Array.isArray(sockets) && sockets.length === readers && place.topic === place.logical;
			let found = 0;
			for (const ws of sockets) {
				if (!same) try { if (!native.isSubscribed.call(ws, place.topic)) continue; } catch { continue; } // closed
				found++;
				let group = single ? undefined : groupOf.get(ws);
				if (group === undefined) {
					const kind = reads(ws), from = ahead.size === 0 ? first : Math.min(Math.max(ahead.get(ws) ?? first, first), end);
					const key = (from - first) * 3 + kind;
					group = starts.get(key);
					if (group === undefined) starts.set(key, group = { kind, from, messages: 0, place: null, parent: null, sockets: [], last: null, next: null });
				}
				if (group.last !== place) {
					group.last = place;
					group.next = { kind: group.kind, from: group.from, messages: group.messages + place.due, place, parent: group, sockets: [], last: null, next: null };
				}
				const next = /** @type {Group} */ (group.next);
				if (!single) groupOf.set(ws, next);
				else if (next.sockets.push(ws) === 1) groups.add(next);
			}
			if (found !== readers) unknown = true;
		}
		for (const [ws, group] of groupOf) { group.sockets.push(ws); groups.add(group); }
		return { groups, unknown };
	}

	/**
	 * Hand on the oldest, up to about `most` bytes.
	 * @param {number} most @param {boolean} [apart] each message in a frame of its own
	 */
	function flush(most, apart = false) {
		let count = 0, size = 0;
		while (count < waiting.length && size < most) size += sizeOf(waiting[count++]);
		if (count === 0) return;
		const end = first + count, goesOn = count < waiting.length && half < Infinity;
		served = [];
		taken = patience = 0;
		for (const place of places.values()) {
			const { indexes } = place;
			place.due = indexes[indexes.length - 1] < end ? indexes.length : indexes.findIndex((index) => index >= end);
			if (!goesOn || place.due === 0) continue;
			const sockets = index.members(place.logical);
			if (!Array.isArray(sockets)) continue;
			served.push(sockets);
			patience += place.due * (1 + sockets.length) * STEP_MS;
		}
		until = goesOn ? (until || monotonicNow()) + patience : 0;
		try {
			if (ahead.size === 0 && (apart || !batching())) publishAll(count);
			else deliver(count, end, apart);
		} finally {
			again = null;
			waiting = count === waiting.length ? [] : waiting.slice(count);
			turn.waiting = waiting.length;
			first = end;
			bytes -= size;
			for (const [topic, place] of places) {
				if (place.due === place.indexes.length) places.delete(topic);
				else if (place.due > 0) place.indexes = place.indexes.slice(place.due);
			}
			if (waiting.length === 0) { ahead.clear(); slow.clear(); }
			else for (const [ws, from] of ahead) if (from <= end) ahead.delete(ws);
		}
	}

	/** @param {number} count */
	function publishAll(count) {
		for (let i = 0; i < count; i++) app.publish(waiting[i].topic, waiting[i].payload, waiting[i].binary, waiting[i].compress);
	}

	/** @param {number} count @param {number} end @param {boolean} single */
	function deliver(count, end, single) {
		const { groups, unknown } = groupsOf(end);
		// Where a reader gets every message in a frame of its own, the transport has
		// less work with it than a call for each socket and message.
		const apart = [];
		let alike = 0, others = 0;
		for (const group of groups) {
			if (group.from === first && (single || group.kind === PLAIN || group.messages === 1)) alike += group.sockets.length;
			else { apart.push(group); others += group.sockets.length; }
		}
		const publishes = unknown || alike > others;
		for (const group of publishes ? apart : groups) {
			if (group.from === end) continue;
			const messages = messagesOf(topicsOf(group), group.from, end);
			if (messages.length === 0) continue;
			const { sockets } = group, frames = framesOf(messages, single ? PLAIN : group.kind), shared = sockets.length > 1 ? encoded(frames) : frames;
			for (const ws of sockets) hand(ws, shared);
		}
		if (!publishes) return;
		// Those who have got theirs are off the topics for as long as the others get it.
		try {
			change(apart, native.unsubscribe);
			publishAll(count);
		} finally {
			change(apart, native.subscribe);
		}
	}

	/** @param {Group} group */
	function topicsOf(group) {
		const topics = [];
		for (let at = group; at.parent !== null; at = at.parent) topics.push(/** @type {Place} */ (at.place));
		return topics;
	}

	/** @param {Group[]} groups @param {Function} method */
	function change(groups, method) {
		for (const group of groups) {
			const topics = topicsOf(group);
			for (const ws of group.sockets) for (const { topic } of topics) try { method.call(ws, topic); } catch { /* closed */ }
		}
	}

	/**
	 * `app.publish`, at once or at the end of the turn. Takes over a binary payload.
	 * @param {string} topic @param {any} payload @param {boolean} binary @param {boolean} compress
	 * @param {string} logical the topic the members are on, when `topic` is one of its internal names
	 * @returns {boolean} whether the topic has a subscriber
	 */
	function publish(topic, payload, binary, compress, logical) {
		const size = binary ? payload.byteLength : payload.length;
		if (!counting) {
			if (!app.publish(topic, payload, binary, compress)) return false;
			note(logical, size);
			return true;
		}
		const room = index.room(logical), sockets = room === undefined ? NOBODY : room === null ? null : index.read(room);
		let place = places.get(topic);
		if (place === undefined && !strangers && (sockets === null ? turn.waiting === 0 : load.add(sockets, turnId, loadOf(size), ROOM))) {
			return app.publish(topic, payload, binary, compress);
		}
		const readers = app.numSubscribers(topic);
		if (readers === 0) return false;
		if (place === undefined) {
			detachName(topic);
			if (logical !== topic) detachName(logical);
			places.set(topic, place = { topic, logical, indexes: [], due: 0, sockets: undefined });
		}
		if (place.sockets !== sockets) {
			place.sockets = sockets;
			if (sockets !== null) load.hold(sockets, turnId);
			if (sockets === null || topic === logical && sockets.length !== readers) strangers = true;
		}
		place.indexes.push(first + waiting.length);
		turn.waiting = waiting.push({ topic, payload, binary, compress });
		bytes += size;
		arrived += size;
		if (bytes > maxBytes) flush(turnBytes, true);
		return true;
	}

	const turn = {
		/** How many publishes wait. A socket method calls `before` only when some do. */
		waiting: 0,

		/**
		 * What the transport reports as dropped, as the events it stood for. A frame
		 * sent from here may first bring out a message the transport still had.
		 * @param {{ byteLength: number }} message
		 * @returns {{ byteLength: number, events?: number }}
		 */
		dropped(message) {
			if (sending === null || sending.events === undefined || Buffer.byteLength(sending.payload) !== message.byteLength) return message;
			return sending.lost ??= { events: sending.events.length, byteLength: sending.events.reduce((sum, { payload }) => sum + Buffer.byteLength(payload), 0) };
		},

		/** The checked methods for each prototype of the transport, see guardSocketReceiver. @type {WeakMap<object, object>} */
		methods: new WeakMap(),

		/** @param {any} prototype that of the transport's sockets */
		use(prototype) { native = prototype; },

		/**
		 * What `app` answers to a publish, for whoever publishes.
		 * @param {{ publish: Function, numSubscribers: (topic: string) => number }} transport
		 */
		over(transport) {
			app = transport;
			return { publish, numSubscribers: (/** @type {string} */ topic) => transport.numSubscribers(topic) };
		},

		/**
		 * Called before a method of `ws` runs that sends, ends, or changes its topics.
		 * @param {any} ws
		 * @param {string} name
		 * @param {any} topic the first argument
		 */
		before(ws, name, topic) {
			// It goes to all others on the topic.
			if (name === 'publish') { turn.flush(); return; }
			if (!strangers && !load.held(ws, turnId) && !(name === 'subscribe' && places.has(topic))) return;
			const end = first + waiting.length, from = Math.max(ahead.get(ws) ?? first, first);
			if (from === end) return;
			let own;
			try { own = placesOf(ws); } catch { return; } // closed: the method itself says so
			ahead.set(ws, end);
			if (own.length === 0) return;
			const kind = reads(ws);
			if (again !== null && again.end === end && again.from === from && again.kind === kind && again.own.length === own.length && again.own.every((place, i) => place === own[i])) {
				if (!again.encoded) { again.frames = encoded(again.frames); again.encoded = true; }
			} else {
				const messages = messagesOf(own, from, end);
				if (messages.length === 0) return;
				again = { kind, from, end, own, frames: framesOf(messages, kind), encoded: false, large: bytes > turnBytes && messages.reduce((sum, message) => sum + sizeOf(message), 0) > turnBytes };
			}
			if (again.large) handLarge(ws, again.frames);
			else hand(ws, again.frames);
		},

		/** Hand on everything now. */
		flush() {
			while (waiting.length > 0) {
				flush(turnBytes);
				if (taking() !== null) Atomics.wait(pause, 0, 0, patience);
			}
		}
	};
	return turn;
}
