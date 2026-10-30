// A worker that crashes once while its init hook is still running, for the
// acceptor's leaving-worker suite: the hook finishes afterwards, so boot runs
// to the end in a worker that has already started leaving. The marker file
// makes it a single crash; the replacement finds the file and boots normally.
// Unset, nothing happens.
import { existsSync, writeFileSync } from 'node:fs';

export async function init() {
	const marker = process.env.BOOT_CRASH_MARKER;
	if (!marker || existsSync(marker)) return;
	// Tells the primary-side hook to stall now, before the crash below.
	writeFileSync(marker + '.init', 'booting');
	setTimeout(() => {
		writeFileSync(marker, 'crashed');
		throw new Error('__BOOT_CRASH__');
	}, 30);
	await new Promise((resolve) => setTimeout(resolve, 300));
}

export function message() {}
