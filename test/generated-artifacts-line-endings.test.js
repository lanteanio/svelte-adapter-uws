// Check the text as it appears in both LF and CRLF working trees.
// A checkout's line endings must not change its links or generated content.

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { equivalentSource } from '../scripts/source-equivalence.js';
import { ADAPTER_ERROR_REGISTRY } from '../src/runtime/error-registry.js';
import { scanEmittedEvents, validateErrorReference } from '../scripts/generate-error-reference.js';
import { anchorsOf, linksOf } from '../scripts/check-links.js';
import { loadSvelte4Profile, validateSvelte4Profile } from '../scripts/check-svelte-support.js';
import { setupCommand } from '../scripts/setup-commands.js';
import { validateRelatedProjects } from '../scripts/check-related-projects.js';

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
	it('detects missing diagnostic help regardless of line endings', () => {
		const reference = readFileSync(new URL('../docs/errors.md', import.meta.url), 'utf8');
		const entry = ADAPTER_ERROR_REGISTRY[0];
		const scan = scanEmittedEvents();
		for (const text of [asCrlf(reference), asLf(reference)]) {
			expect(validateErrorReference(text, ADAPTER_ERROR_REGISTRY, scan)).toEqual([]);
			expect(validateErrorReference(text.replace(entry.help, 'incorrect'), ADAPTER_ERROR_REGISTRY, scan))
				.toContain(entry.id + ': missing help value ' + entry.help);
		}
	});

	it('compares generated code independently of comments and line endings', () => {
		const declaration = 'export type Name = "hello world";';
		const edited = asCrlf('/** Updated example. */\n' + declaration + '\n');
		expect(equivalentSource('types.d.ts', declaration, edited)).toBe(true);
		expect(equivalentSource('types.d.ts', declaration, edited.replace('hello world', 'helloworld'))).toBe(false);
		expect(equivalentSource('file.js', 'returnValue(1);', 'returnValue(2);')).toBe(false);
		expect(() => equivalentSource('file.js', 'fn(', 'fn()')).toThrow('Invalid source');
	});

	it('resolves the same README links and headings in either form', () => {
		expect(linksOf(asCrlf(readme))).toEqual(linksOf(asLf(readme)));
		expect(anchorsOf(asCrlf(readme))).toEqual(anchorsOf(asLf(readme)));
	});

	it('reaches the same Svelte-support verdict in either form', () => {
		const profile = loadSvelte4Profile();
		const workflow = readFileSync(
			fileURLToPath(new URL('../.github/workflows/test.yml', import.meta.url)), 'utf8'
		);
		const guide = readFileSync(new URL('../docs/svelte-4.md', import.meta.url), 'utf8');
		for (const source of [asLf(guide), asCrlf(guide)]) {
			expect(validateSvelte4Profile(profile, source, workflow)).toEqual([]);
			const missing = source.replace(/[^\r\n]+/g, line =>
				setupCommand(line) === 'npm run smoke' ? 'npm run missing' : line);
			expect(validateSvelte4Profile(profile, missing, workflow))
				.toContain('the published reproduce sequence is missing the step: npm run smoke');
		}
	});

	it('checks extension import paths across line endings', () => {
		const source = "import {\n  createAdmissionControl\n} from 'svelte-adapter-uws-extensions/admission';";
		for (const examples of [asLf(source), asCrlf(source)]) {
			expect(validateRelatedProjects({ examples })).toEqual([]);
			expect(validateRelatedProjects({ examples: examples.replace('/admission', '/redis') }))
				.toContain('Reference examples must import createAdmissionControl from the ./admission export');
		}
	});

	it('the checkout attribute that removes the CRLF class stays in force', () => {
		// The LF checkout depends on one tracked line. On an all-LF machine and in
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
