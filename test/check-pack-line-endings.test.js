// The CRLF pack gate, driven against a real temporary package: npm decides
// what gets packed, and the tarball case reads what npm actually wrote.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { crlfFiles, crlfTarballFiles, packFileList } from '../scripts/check-pack-line-endings.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
// Over 100 characters, so the tar header needs its prefix field or a pax record.
const LONG = 'lib/' + 'nested-directory-name/'.repeat(5) + 'a-file-name-long-enough-to-need-a-prefix.js';

describe('check-pack-line-endings', () => {
	let dir;
	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), 'uws-pack-eol-'));
		writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'pack-eol-probe', version: '1.0.0', files: ['lib'] }) + '\n');
		mkdirSync(join(dir, LONG, '..'), { recursive: true });
		writeFileSync(join(dir, 'lib/crlf.js'), 'export const a = 1;\r\nexport const b = 2;\r\n');
		writeFileSync(join(dir, 'lib/lf.js'), 'export const a = 1;\nexport const b = 2;\n');
		writeFileSync(join(dir, 'lib/lone-cr.txt'), 'one\rtwo\n');
		writeFileSync(join(dir, 'lib/binary.bin'), Buffer.from([0x00, 0x0d, 0x0a, 0xff, 0x0d, 0x0a]));
		writeFileSync(join(dir, LONG), '// long\r\n');
		writeFileSync(join(dir, 'unpacked.js'), 'not in files\r\n');
	});
	afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

	it('names every packed text file with CRLF and nothing else', () => {
		const files = packFileList(dir);
		expect(files).toContain('lib/lf.js');
		expect(files).not.toContain('unpacked.js');
		expect(crlfFiles(dir, files)).toEqual([LONG, 'lib/crlf.js'].sort());
	});

	it('reads the same answer out of the packed tarball', () => {
		const exec = process.env.npm_execpath;
		const args = ['pack', '--ignore-scripts', '--json', '--pack-destination', dir];
		const result = typeof exec === 'string' && exec.endsWith('.js')
			? spawnSync(process.execPath, [exec, ...args], { cwd: dir, encoding: 'utf8' })
			: spawnSync(`npm pack --ignore-scripts --json --pack-destination "${dir}"`, { cwd: dir, encoding: 'utf8', shell: true });
		expect(result.status, result.stderr).toBe(0);
		const [{ filename }] = JSON.parse(result.stdout);
		expect(crlfTarballFiles(readFileSync(join(dir, filename)))).toEqual([LONG, 'lib/crlf.js'].sort());
	});

	// The dry run still assembles and compresses the bundled native payload.
	it('passes on this package', () => {
		const result = spawnSync(process.execPath, ['scripts/check-pack-line-endings.js'], { cwd: ROOT, encoding: 'utf8' });
		expect(result.status, result.stderr).toBe(0);
	}, 20_000);
});
