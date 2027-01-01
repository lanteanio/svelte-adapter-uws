// node bench/start.mjs [<build folder> ...] [--limit <million instructions>]
// What a built server uses until it listens, seven starts each, in turn. Without a
// folder it starts the test fixture of this checkout, twice: the second is noise.
// To compare versions, build one app with each of them and name the build folders.
//
// With `perf` (Linux) the unit is a million instructions of the whole process,
// which repeat within one percent on a busy machine. Without it the unit is
// milliseconds of CPU time. Ends with 1 above the limit.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { buildFixtureOnce } from '../test/helpers/fixture-build.js';
import { variantOut } from '../test/fixture/variants.js';
import { freePort } from '../test/helpers/free-port.js';

const { values: { limit }, positionals } = parseArgs({ options: { limit: { type: 'string' } }, allowPositionals: true });
if (positionals.length === 0) {
	buildFixtureOnce('default');
	const own = path.resolve(import.meta.dirname, '../test/fixture', variantOut('default'));
	positionals.push(own, own);
}
const builds = positionals.map((folder) => ({ folder: path.resolve(folder), starts: /** @type {number[]} */ ([]) }));
const perf = process.platform === 'linux' && await new Promise((resolve) => spawn('perf', ['stat', '-e', 'instructions:u', 'true'], { stdio: 'ignore' }).on('error', () => resolve(false)).on('close', (code) => resolve(code === 0)));

/** @param {string} folder */
async function start(folder) {
	// The server stops itself as soon as it listens, before it warms a page up.
	const code = `const { log } = console; console.log = (...said) => { log(...said); if (String(said[0]).includes('Listening on')) { process.stderr.write('\\nCPU;' + process.cpuUsage().user / 1000 + '\\n'); process.exit(0); } }; process.argv[1] = ${JSON.stringify(path.join(folder, 'index.js'))}; await import(${JSON.stringify('file://' + path.join(folder, 'index.js'))});`;
	const node = [process.execPath, '--input-type=module', '-e', code];
	const [command, ...args] = perf ? ['perf', 'stat', '-x', ';', '-e', 'instructions:u', ...node] : node;
	const child = spawn(command, args, { cwd: path.dirname(folder), stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NODE_ENV: 'production', HOST: '127.0.0.1', PORT: String(await freePort()), ORIGIN: 'http://127.0.0.1' } });
	let text = '', said = '';
	child.stderr.on('data', (chunk) => { text += chunk; });
	child.stdout.on('data', (chunk) => { said += chunk; });
	await once(child, 'close');
	const row = perf ? /^(\d+);.*instructions/m.exec(text) : /^CPU;([\d.]+)/m.exec(text);
	if (!row || !/^CPU;/m.test(text)) throw new Error(folder + ' did not start\n' + said + text);
	return perf ? Number(row[1]) / 1e6 : Number(row[1]);
}

for (let round = 0; round < 7; round++) for (const build of round % 2 ? builds.toReversed() : builds) build.starts.push(await start(build.folder));
for (const { folder, starts } of builds) {
	starts.sort((a, b) => a - b);
	console.log(starts[3].toFixed(0).padStart(6), perf ? 'million instructions' : 'ms of CPU time', `(${starts[0].toFixed(0)} to ${starts[6].toFixed(0)})`, path.relative(process.cwd(), folder));
	if (limit && starts[3] > Number(limit)) process.exitCode = 1;
}
