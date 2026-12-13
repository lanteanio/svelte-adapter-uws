import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('keeps numbered WebSocket setup steps consistent with the overview and references', () => {
	const guide = readFileSync(new URL('../docs/websocket.md', import.meta.url), 'utf8');
	const section = guide.split(/^## /m).find(text => text.startsWith('Quick start: WebSocket')) ?? '';
	const steps = [...section.matchAll(/^### Step (\d+):/gm)].map(match => Number(match[1]));
	expect(steps).toEqual(steps.map((_, index) => index + 1));

	const overview = section.split(/^### /m, 1)[0];
	const listed = [...overview.matchAll(/^(\d+)\. \*\*/gm)];
	if (listed.length) expect(listed.map(match => Number(match[1]))).toEqual(steps);
	const words = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
	for (const [phrase, count] of guide.matchAll(/all\s+([a-z0-9]+)\s+WebSocket quick-start steps/gi)) {
		const number = Number(count);
		const value = Number.isInteger(number) ? number : words.indexOf(count.toLowerCase());
		if (value >= 0) expect(value, phrase).toBe(steps.length);
	}
});
