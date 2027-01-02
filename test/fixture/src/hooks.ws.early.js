// The shape of most apps: no authenticate(), so pages may open the connection
// from their HTML. Counts the sockets for the specs.
const sockets = globalThis.__earlySockets = { upgrades: 0, open: 0 };

export function upgrade() {
	sockets.upgrades++;
	return {};
}

export function open() {
	sockets.open++;
}

export function close() {
	sockets.open--;
}

export function subscribe() {}
