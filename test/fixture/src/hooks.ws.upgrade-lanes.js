// Upgrade hooks that settle at chosen moments, chosen by the `x-upgrade-lane`
// header, so a suite can hold the runtime to upgrades completed from inside
// another connection's callback and to each way an upgrade can end.

/** @type {Array<(value: object) => void>} */
const paired = [];
/** @type {null | ((value: object) => void)} */
let releaseFirst = null;

export function upgrade({ headers }) {
	const lane = headers['x-upgrade-lane'];
	if (lane === 'reject') return false;
	if (lane === 'error') throw new Error('fixture upgrade lane failed');
	// Never settles: the adapter's upgradeTimeout answers it.
	if (lane === 'stall') return new Promise(() => {});
	// Settles long after the client has gone.
	if (lane === 'hold') return new Promise((resolve) => setTimeout(() => resolve({}), 3000));
	// Two upgrades whose hooks settle in the same microtask turn, inside the
	// second one's upgrade callback; with one upgrade per tick the second is
	// deferred.
	if (lane === 'pair') {
		return new Promise((resolve) => {
			paired.push(resolve);
			if (paired.length === 2) for (const settle of paired.splice(0)) settle({});
		});
	}
	// The first waits until the second arrives; the second releases it from its
	// own upgrade callback and settles itself on a later timer.
	if (lane === 'cross-first') return new Promise((resolve) => { releaseFirst = resolve; });
	if (lane === 'cross-second') {
		releaseFirst?.({});
		releaseFirst = null;
		return new Promise((resolve) => setTimeout(() => resolve({}), 50));
	}
	return {};
}

export function message() {}
