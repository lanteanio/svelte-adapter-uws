// Answers the upgrade with the value the request names in `x-answer`.
// The open hook reports the keys of the user data it was given.
import { upgradeResponse } from 'svelte-adapter-uws/upgrade-response';

/** What a lookup that found nobody returns, bare, awaited and wrapped. */
export const empty = {
	null: () => null,
	undefined: () => undefined,
	'no return': () => {},
	zero: () => 0,
	NaN: () => NaN,
	'empty string': () => '',
	'async null': async () => null,
	'async undefined': async () => undefined,
	'async zero': async () => 0,
	'wrapped null': () => upgradeResponse(null, { 'x-probe': '1' }),
	'wrapped undefined': () => upgradeResponse(undefined, { 'x-probe': '1' }),
	'wrapped zero': () => upgradeResponse(0, { 'x-probe': '1' })
};

export const answers = {
	...empty,
	false: () => false,
	'async false': async () => false,
	'wrapped false': () => upgradeResponse(false, { 'x-probe': '1' }),
	object: () => ({}),
	user: () => ({ id: 1 }),
	'wrapped object': () => upgradeResponse({}, { 'x-probe': '1' }),
	true: () => true,
	one: () => 1,
	text: () => 'text',
	throw: () => { throw new Error('lookup failed'); }
};

export function upgrade({ headers }) {
	return answers[headers['x-answer']]();
}

export function open(ws) {
	ws.send('open ' + JSON.stringify(Object.keys(ws.getUserData()).sort()));
}
