import { addressScope } from './address.js';

/**
 * Descriptors kept from connections, for files, databases and the server
 * itself: an eighth of the limit within these bounds.
 */
const RESERVE_MIN = 32;
const RESERVE_MAX = 1024;

/** The connections one address may always hold in a worker. */
const SHARE_MIN = 16;

/**
 * One client address as a map key: an IPv4 address, also a mapped one, as a
 * number, and an IPv6 address by its /64, the smallest network a line gets.
 *
 * @param {ArrayBuffer} address
 * @returns {number | string}
 */
export function peerKey(address) {
	if (address.byteLength < 4) return '';
	const view = new DataView(address);
	if (address.byteLength < 16) return view.getUint32(0);
	const high = view.getUint32(0);
	const low = view.getUint32(4);
	if (high === 0 && low === 0 && view.getUint32(8) === 0xffff) return view.getUint32(12);
	return high + ':' + low;
}

/**
 * Keeps the descriptors of the process from running out. At the end of them
 * accept() fails, the listening socket stays readable and the event loop turns
 * on it without serving anybody, so a connection past the ceiling is closed
 * instead. Once three quarters are taken, an address that holds more than a
 * quarter by itself gets no further ones and leaves the rest to everybody else.
 *
 * That share does not hold for loopback and private addresses or behind a
 * configured proxy, where one address stands for many visitors.
 *
 * Reading an address costs more than the rest, so addresses are counted only from
 * half of the ceiling on, and until they are below a quarter again. An address is
 * then counted short by what it held before, at most that half, so one that goes
 * past three quarters still shows more than its share.
 *
 * @param {object} options
 * @param {number} options.limit descriptors the process may open
 * @param {number} [options.own] descriptors open before the first connection
 * @param {number} [options.workers] workers that share the connections
 * @param {boolean} [options.proxied]
 * @param {Int32Array} [options.total] open connections of all workers, shared
 * @param {Int32Array} [options.mine] those of this worker, shared
 */
export function createConnectionCeiling({ limit, own = 0, workers = 1, proxied = false, total = new Int32Array(1), mine = new Int32Array(1) }) {
	const reserve = Math.min(RESERVE_MAX, Math.max(RESERVE_MIN, limit >> 3));
	const ceiling = Math.max(limit >> 1, limit - own - reserve);
	const crowded = Math.floor(ceiling * 3 / 4);
	const share = proxied ? Infinity : Math.max(SHARE_MIN, Math.floor(ceiling / 4 / workers));
	/** @type {Map<number | string, number> | null} */
	let peers = null;

	return {
		ceiling,
		/** Whether addresses are counted at the moment. */
		get counting() { return peers !== null; },
		/**
		 * Count a new connection. One that is refused counts until it is closed.
		 * @param {{ getRemoteAddress(): ArrayBuffer, getRemoteAddressAsText(): ArrayBuffer }} res
		 * @returns {'process' | 'address' | null} which share it is past
		 */
		opened(res) {
			Atomics.add(mine, 0, 1);
			const open = Atomics.add(total, 0, 1) + 1;
			if (share === Infinity || open * 2 <= ceiling) {
				if (peers !== null && open * 4 < ceiling) peers = null;
				if (peers === null) return open > ceiling ? 'process' : null;
			}
			peers ??= new Map();
			const key = peerKey(res.getRemoteAddress());
			const held = (peers.get(key) ?? 0) + 1;
			peers.set(key, held);
			if (open > ceiling) return 'process';
			if (open <= crowded || held <= share) return null;
			return addressScope(Buffer.from(res.getRemoteAddressAsText()).toString()) === 'public' ? 'address' : null;
		},
		/** @param {{ getRemoteAddress(): ArrayBuffer } | null} res null for a WebSocket, see `left` */
		closed(res) {
			Atomics.sub(mine, 0, 1);
			Atomics.sub(total, 0, 1);
			if (peers !== null && res !== null) this.left(peerKey(res.getRemoteAddress()));
		},
		/** An address has one connection less. @param {number | string} key */
		left(key) {
			const held = peers?.get(key);
			if (held === undefined) return;
			if (held === 1) peers.delete(key);
			else peers.set(key, held - 1);
		}
	};
}
