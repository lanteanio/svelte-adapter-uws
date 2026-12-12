import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmdirSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { isScriptEntry } from '../scripts/script-entry.js';

const root = fileURLToPath(new URL('../', import.meta.url));
let temp;
let link;

beforeAll(() => {
	temp = mkdtempSync(join(tmpdir(), 'linked-checkout-'));
	link = join(temp, 'project');
	symlinkSync(root, link, 'junction');
});
afterAll(() => {
	if (process.platform === 'win32') rmdirSync(link);
	else unlinkSync(link);
	rmdirSync(temp);
});

it('matches only the invoked module through a directory link', () => {
	const script = join(link, 'scripts', 'verify.js');
	expect(isScriptEntry(new URL('../scripts/verify.js', import.meta.url), script)).toBe(true);
	expect(isScriptEntry(import.meta.url, script)).toBe(false);
	expect(isScriptEntry(import.meta.url, '')).toBe(false);
	if (process.platform === 'win32') {
		expect(isScriptEntry(new URL('../scripts/verify.js', import.meta.url), script.toUpperCase())).toBe(true);
	}
});

it.each([{ flags: [] }, { flags: ['--preserve-symlinks-main'] }])('reports invalid input from a linked checkout with flags $flags', ({ flags }) => {
	const result = spawnSync(process.execPath, [...flags, join(link, 'scripts', 'verify.js'), 'missing'], {
		encoding: 'utf8',
		windowsHide: true,
		timeout: 30_000
	});
	expect(result.error).toBeUndefined();
	expect(result.status).toBe(1);
	expect(result.stderr).toContain("verify: unknown lane 'missing'");
}, 35_000);
