// Primary-thread hook that stalls the primary's loop once, for as long as
// PRIMARY_STALL_MS says, as soon as the crashing worker announces its init
// (the BOOT_CRASH_MARKER + '.init' file), so the crash that follows lands
// while the primary is busy. A primary busy elsewhere is what holds a leaving
// worker's detach unanswered. Unset, nothing happens.
import { existsSync } from 'node:fs';

export default function primaryInit() {
	const marker = process.env.BOOT_CRASH_MARKER;
	const stallMs = Number(process.env.PRIMARY_STALL_MS || 0);
	if (!marker || !(stallMs > 0)) return null;
	const poll = setInterval(() => {
		if (!existsSync(marker + '.init')) return;
		clearInterval(poll);
		const until = Date.now() + stallMs;
		let spins = 0;
		while (Date.now() < until) spins++;
		console.log(`__PRIMARY_STALLED__ spins=${spins}`);
	}, 2);
	return null;
}
