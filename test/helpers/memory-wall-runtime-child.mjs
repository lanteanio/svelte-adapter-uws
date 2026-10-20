// Boots the built metricswall fixture on a host with no memory wall: the
// engine reports no heap limit, and the process sits in a cgroup v2 root whose
// memory.max the parent sets over IPC. Everything else is the shipped runtime.
import fs from 'node:fs';
import v8 from 'node:v8';
import { syncBuiltinESMExports } from 'node:module';

let memoryMax = 'max';
const readFile = fs.readFileSync;
const heapStatistics = v8.getHeapStatistics;
fs.readFileSync = function (path, ...args) {
	const file = String(path);
	if (file.startsWith('/proc/') || file.startsWith('/sys/')) {
		if (file === '/proc/self/cgroup') return '0::/\n';
		if (file === '/sys/fs/cgroup/memory.max') return memoryMax + '\n';
		throw Object.assign(new Error('ENOENT: ' + file), { code: 'ENOENT' });
	}
	return readFile.call(this, path, ...args);
};
v8.getHeapStatistics = () => ({ ...heapStatistics(), heap_size_limit: 0 });
syncBuiltinESMExports();

const { collectLocalMetrics } = await import('../fixture/build-metrics-wall/handler/metrics-snapshot.js');
process.on('message', (message) => {
	if (message.memoryMax !== undefined) memoryMax = message.memoryMax;
	process.send({ id: message.id, samples: collectLocalMetrics(), rss: process.memoryUsage().rss });
});
await import('../fixture/build-metrics-wall/index.js');
