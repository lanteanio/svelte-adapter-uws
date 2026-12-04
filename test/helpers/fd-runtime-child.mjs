import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const soft = process.argv[2];
if (soft !== 'native') {
	const readFile = fs.readFileSync;
	const readDir = fs.readdirSync;
	let unreadable = false;
	process.on('message', (message) => { unreadable = message === 'emfile'; });
	fs.readFileSync = function (path, ...args) {
		if (String(path) === '/proc/self/limits') return `Max open files  ${soft}  65536  files\n`;
		return readFile.call(this, path, ...args);
	};
	fs.readdirSync = function (path, ...args) {
		const directory = String(path);
		if (unreadable && (directory === '/proc/self/fd' || directory === '/dev/fd')) {
			throw Object.assign(new Error('No descriptor available for the test directory read'), { code: 'EMFILE' });
		}
		if (directory === '/proc/self/fd') return Array.from({ length: 43 }, (_, i) => String(i));
		return readDir.call(this, path, ...args);
	};
	syncBuiltinESMExports();
}
await import('../fixture/build-metrics/index.js');
