// Production servers of the built fixture that a test starts, signals and
// restarts itself. The shared one from global-setup has to outlive the test.
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const BUILD_DIR = fileURLToPath(new URL('../fixture/build/', import.meta.url));

function freePort() {
	return new Promise((resolve, reject) => {
		const probe = net.createServer();
		probe.on('error', reject);
		probe.listen(0, '127.0.0.1', () => {
			const { port } = /** @type {net.AddressInfo} */ (probe.address());
			probe.close(() => resolve(port));
		});
	});
}

/** @param {Record<string, string>} [env] */
export async function startServer(env = {}) {
	const port = await freePort();
	const child = spawn(process.execPath, [path.join(BUILD_DIR, 'index.js')], {
		env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), ...env },
		stdio: ['ignore', 'pipe', 'pipe']
	});
	let output = '';
	const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
	await new Promise((resolve, reject) => {
		const onData = (chunk) => {
			output += chunk;
			if (output.includes('Listening on')) resolve();
		};
		child.stdout.on('data', onData);
		child.stderr.on('data', onData);
		exited.then(({ code }) => reject(new Error(`The server exited with ${code}:\n${output}`)));
	});
	return {
		port,
		child,
		exited,
		output: () => output,
		async stop() {
			child.kill('SIGKILL');
			await exited;
		}
	};
}
