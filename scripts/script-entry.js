import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function canonicalPath(path) {
	const absolute = resolve(path);
	try {
		return realpathSync(absolute);
	} catch {
		return absolute;
	}
}

/** Compare both paths through directory junctions and package manager bin links. */
export function isScriptEntry(moduleUrl, invokedPath = process.argv[1]) {
	if (!invokedPath) return false;
	const invoked = canonicalPath(invokedPath);
	const current = canonicalPath(fileURLToPath(moduleUrl));
	return process.platform === 'win32'
		? invoked.toLowerCase() === current.toLowerCase()
		: invoked === current;
}
