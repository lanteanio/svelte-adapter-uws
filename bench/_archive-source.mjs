// Extract archived source under the working tree so it shares the local install.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export async function withArchivedSource(ref, run) {
	const root = resolve('.');
	const directory = mkdtempSync(resolve(root, '.bench-source-'));
	try {
		const archive = execFileSync('git', ['archive', ref, 'src'], { maxBuffer: 64 * 1024 * 1024 });
		// Native Windows tar accepts drive paths here with forward slashes.
		execFileSync('tar', ['-xf', '-', '-C', directory.replaceAll('\\', '/')], { input: archive });
		return await run(directory);
	} finally {
		if (dirname(resolve(directory)) !== root) throw new Error('Benchmark archive escaped its working tree');
		rmSync(directory, { recursive: true, force: true });
	}
}
