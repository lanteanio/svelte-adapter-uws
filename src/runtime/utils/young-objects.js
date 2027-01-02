import { setFlagsFromString } from 'node:v8';

/**
 * Keep V8 from putting the objects of a request into the old generation.
 *
 * It begins with functions that code writes directly into a property
 * (`o.f = () => ...`), as Node does in each stream that is read and SvelteKit for
 * each page. V8 allocates them in the old generation until its optimizing
 * compiler has seen the code. They are soon garbage, but only a full
 * collection frees them there, and until then all they refer to outlives every
 * young collection. From that V8 concludes that other lines of code make objects
 * that live long, and puts those into the old generation too. This second step
 * stays: each young collection then copies whole requests that ended long ago,
 * 6 to 13 ms on Node 24 instead of 0.3. V8 takes it back only when a full
 * collection frees more than nine tenths of the heap, and the loaded application
 * alone is more than that tenth. Only the second step can be switched off.
 *
 * The price: an object that does live long is copied twice before it gets to the
 * old generation. Filling a cache with a million object literals takes 0.3 to
 * 0.5 s more CPU time, rows from JSON or a database driver take the same.
 *
 * For the time when the server is ready: once an option has changed, V8 no
 * longer accepts the compiled code that Node brings along for its own modules,
 * and a start would take 70 ms longer. Started as
 * `node --allocation-site-pretenuring build`, the server leaves V8 alone.
 *
 * @param {string[]} [execArgv]
 */
export function keepObjectsYoung(execArgv = process.execArgv) {
	if (execArgv.some((option) => /^--allocation[-_]site[-_]pretenuring$/.test(option))) return;
	setFlagsFromString('--no-allocation-site-pretenuring');
}
