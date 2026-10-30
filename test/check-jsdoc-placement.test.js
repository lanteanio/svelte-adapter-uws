// The JSDoc placement checker's own tests: each shape it must report, each
// standalone shape it must leave alone, and the tree itself.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyze } from '../scripts/check-jsdoc-placement.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('check-jsdoc-placement', () => {
	it('reports a function doc pushed off its function by a typed declaration', () => {
		const source = `
			const x = 1;
			/**
			 * Close the connection permanently.
			 */
			/** @type {(() => void) | null} */
			let handler = null;
			function close() {}
		`;
		const problems = analyze(source, 'a.js');
		expect(problems).toHaveLength(1);
		expect(problems[0]).toMatch(/^a\.js:3: JSDoc block "Close the connection permanently\."/);
	});

	it('reports a doc with @param tags stacked above another function doc', () => {
		const source = [
			'export const a = 1;',
			'/**',
			' * Evaluate the preconditions.',
			' * @param {string} ifMatch',
			' */',
			'/**',
			' * Compare two validators.',
			' */',
			'function strongMatch() {}',
			'export function staticPreconditions(ifMatch) {}'
		].join('\n');
		expect(analyze(source, 'b.js')).toEqual([
			'b.js:2: JSDoc block "Evaluate the preconditions." is followed by another JSDoc block, so it documents nothing'
		]);
	});

	it('reports a one-line description split from its @type block', () => {
		const source = 'let a;\n/** Facet kind per name. */\n/** @type {Map<string, string>} */\nconst kinds = new Map();\n';
		expect(analyze(source)).toHaveLength(1);
	});

	it('leaves standalone type declarations and module overviews alone', () => {
		const source = [
			'// @ts-check',
			"import { x } from './x.js';",
			"export { helper } from './helper.js';",
			'/**',
			' * What this module is for.',
			' */',
			'/** Default window. */',
			'const WINDOW = 5;',
			'/** @typedef {{ a: number }} Shape */',
			'/** @callback Listener @param {Shape} shape */',
			'/** Use a shape. @param {Shape} shape */',
			'export function use(shape) { return x(shape, WINDOW); }'
		].join('\n');
		expect(analyze(source)).toEqual([]);
	});

	it('does not join blocks separated by code or by a line comment', () => {
		const source = 'let a;\n/** A. */\nconst b = 1;\n/** B. */\n// note\n/** C. */\nconst c = 2;\n';
		expect(analyze(source)).toEqual([]);
	});

	it('reports a parameter doc pushed off its function by a commented declaration', () => {
		const source = [
			'export const a = 1;',
			'/**',
			' * Name the setting.',
			' * @param {string} name',
			' */',
			'// The grace both halves read.',
			'const GRACE = 5000;',
			'',
			'function hint(name) { return name; }',
			''
		].join('\n');
		const problems = analyze(source, 'c.js');
		expect(problems).toHaveLength(1);
		expect(problems[0]).toMatch(/^c\.js:2: JSDoc block with @param or @returns is followed by a line comment/);
	});

	it('passes on the source and script trees', () => {
		const output = execFileSync(process.execPath, ['scripts/check-jsdoc-placement.js'], { cwd: ROOT, encoding: 'utf8' });
		expect(output).toMatch(/every JSDoc block is attached/);
	});
});
