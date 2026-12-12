// Check the text as it appears in both LF and CRLF working trees.
// A checkout's line endings must not change its links or generated content.

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { generatedContentMatches } from '../scripts/generate-error-reference.js';
import { anchorsOf, linksOf } from '../scripts/check-links.js';
import { loadSvelte4Profile, validateSvelte4Profile } from '../scripts/check-svelte-support.js';
import { RELATED_PROJECTS_END, validateRelatedProjects } from '../scripts/check-related-projects.js';

const readme = readFileSync(fileURLToPath(new URL('../README.md', import.meta.url)), 'utf8');

/** The CRLF form a Windows checkout produces, whatever the working copy holds. */
function asCrlf(text) {
	return text.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
}

/** The LF form a generator emits. */
function asLf(text) {
	return text.replace(/\r\n/g, '\n');
}

describe('generated artifacts survive a CRLF checkout', () => {
	it('matches a CRLF file against LF generator output in either direction', () => {
		const generated = 'line one\nline two\n';
		expect(generatedContentMatches(asCrlf(generated), generated)).toBe(true);
		expect(generatedContentMatches(generated, asCrlf(generated))).toBe(true);
		expect(generatedContentMatches(asCrlf(generated), asCrlf(generated))).toBe(true);
	});

	it('still reports a real content drift, whatever the line endings are', () => {
		// The guard must not be a way of passing everything: a changed WORD has to
		// fail from both forms, or normalising would have replaced one silent gate
		// with another.
		const generated = 'line one\nline two\n';
		const drifted = 'line one\nline three\n';
		expect(generatedContentMatches(asCrlf(drifted), generated)).toBe(false);
		expect(generatedContentMatches(asLf(drifted), generated)).toBe(false);
	});

	it('resolves the same README links and headings in either form', () => {
		expect(linksOf(asCrlf(readme))).toEqual(linksOf(asLf(readme)));
		expect(anchorsOf(asCrlf(readme))).toEqual(anchorsOf(asLf(readme)));
	});

	it('reaches the same Svelte-support verdict in either form', () => {
		// The rendered block is matched into the README with `includes`, which a
		// CRLF copy fails outright however current the block is.
		// Built by the script's own loader rather than assembled here: a
		// hand-rolled profile omits fields the validator reads and fails for a
		// reason that has nothing to do with line endings.
		const profile = loadSvelte4Profile();
		const workflow = readFileSync(
			fileURLToPath(new URL('../.github/workflows/test.yml', import.meta.url)), 'utf8'
		);
		const stale = 'README Svelte support block is stale';
		const fromCrlf = validateSvelte4Profile(profile, asCrlf(readme), workflow).filter((e) => e.includes(stale));
		const fromLf = validateSvelte4Profile(profile, asLf(readme), workflow).filter((e) => e.includes(stale));
		expect(fromCrlf).toEqual(fromLf);
		expect(fromLf).toEqual([]);
	});

	it('reaches the same related-projects verdict in either form', () => {
		// Same shape as the compatibility block: rendered with LF, compared against
		// a slice of the README, so a CRLF checkout differed in nothing but line
		// endings. Sibling manifests are left out deliberately - omitting both is
		// the supported call, and it renders the same block from the defaults.
		const stale = 'README related-projects block is stale';
		const staleOnly = (source) =>
			validateRelatedProjects({ readme: source }).filter((error) => error.includes(stale));
		expect(staleOnly(asCrlf(readme))).toEqual(staleOnly(asLf(readme)));
		expect(staleOnly(asLf(readme))).toEqual([]);

		// And it must still be able to say stale, from either form - normalising a
		// comparison is one edit away from disabling it.
		const drifted = readme.replace(RELATED_PROJECTS_END, 'an extra line\n' + RELATED_PROJECTS_END);
		expect(staleOnly(asCrlf(drifted))).toEqual([stale +
			'; regenerate it from sibling manifest descriptions']);
		expect(staleOnly(asLf(drifted))).toEqual([stale +
			'; regenerate it from sibling manifest descriptions']);
	});

	it('the checkout attribute that removes the CRLF class stays in force', () => {
		// The LF checkout rests on one tracked line. On an all-LF machine and in
		// CI nothing goes red when it is deleted or weakened - the collection
		// drop only returns on the next fresh Windows clone, silently. This is
		// the loud tripwire: the attribute file must exist and carry the exact
		// rule every generator and gate assumes.
		const attributes = readFileSync(fileURLToPath(new URL('../.gitattributes', import.meta.url)), 'utf8');
		const rules = attributes.split(/\r?\n/).filter((line) => line !== '' && !line.startsWith('#'));
		const index = rules.indexOf('* text=auto eol=lf');
		expect(index).toBeGreaterThanOrEqual(0);
		// Last match wins per pattern, so a later bare-`*` line could silently
		// retract text/eol for the whole tree while the line above stays
		// present. Narrower patterns may follow; the catch-all may not recur.
		expect(rules.slice(index + 1).filter((line) => line.split(/\s+/)[0] === '*')).toEqual([]);
	});
});
