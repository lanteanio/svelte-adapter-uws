// What a server process used between two points in time, counted by the kernel
// and the processor: instructions, CPU time and system calls.

import { spawn } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';

const CALLS = [
	'sendto', 'sendmsg', 'sendmmsg', 'write', 'writev', 'recvfrom', 'recvmsg', 'read', 'readv', 'epoll_wait', 'epoll_pwait', 'epoll_pwait2', 'epoll_ctl',
	'futex', 'close', 'shutdown', 'accept4', 'setsockopt', 'getsockopt', 'getpeername', 'madvise', 'mprotect', 'mmap', 'munmap', 'ioctl', 'io_uring_enter'
];
const EVENTS = [
	'instructions:u', 'instructions:k', 'cycles:u', 'cycles:k', 'task-clock', 'context-switches', 'page-faults', 'raw_syscalls:sys_enter',
	...CALLS.map((call) => 'syscalls:sys_enter_' + call)
];

/** A process and all its children. @param {number} pid @returns {number[]} */
export function family(pid) {
	const all = [pid];
	for (const thread of readdirSync(`/proc/${pid}/task`)) {
		const children = readFileSync(`/proc/${pid}/task/${thread}/children`, 'utf8').trim();
		if (children !== '') for (const child of children.split(' ')) all.push(...family(Number(child)));
	}
	return all;
}

/** Megabytes of memory of a process and its children. @param {number} pid */
export const residentMemory = (pid) => family(pid).reduce((sum, one) => sum + Number(/VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${one}/status`, 'utf8'))?.[1] ?? 0), 0) / 1024;

/** Microseconds of CPU that a process has used. @param {number} pid */
export function cpuTime(pid) {
	const stat = readFileSync(`/proc/${pid}/stat`, 'utf8'), fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
	return (Number(fields[11]) + Number(fields[12])) * 1e4;
}

/**
 * Starts to count. Resolves when the counters run, with a function that stops
 * them and returns the sums.
 * @param {number} pid
 */
export async function count(pid) {
	const child = spawn('perf', ['stat', '-x', ';', '-e', EVENTS.join(','), '-D', '-1', '--control', 'fd:3,4', '-p', family(pid).join(',')], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
	let output = '', heard = '';
	/** @type {() => void} */
	let wake = () => {};
	child.stderr?.on('data', (chunk) => { output += chunk; });
	const exited = new Promise((resolve) => child.once('exit', resolve));
	const control = /** @type {import('node:net').Socket} */ (child.stdio[3]), answers = /** @type {import('node:net').Socket} */ (child.stdio[4]);
	answers.on('data', (chunk) => { heard += chunk; wake(); });
	control.on('error', () => {});
	/** @param {string} word */
	const tell = async (word) => {
		heard = '';
		control.write(word + '\n');
		while (!heard.includes('ack')) {
			if (child.exitCode !== null) throw new Error('perf ended: ' + output);
			await Promise.race([new Promise((/** @type {(value?: any) => void} */ resolve) => { wake = resolve; }), exited]);
		}
	};
	await tell('enable');
	const begun = performance.now();
	return async () => {
		await tell('disable');
		const took = performance.now() - begun;
		child.kill('SIGINT');
		await exited;
		/** @type {Record<string, number>} */
		const values = {};
		for (const line of output.split('\n')) {
			const [value, , event, , share] = line.split(';');
			if (event === undefined) continue;
			if (share !== undefined && Number(share) < 99 && Number(value) > 0) throw new Error(`${event} was counted only ${share} % of the time`);
			values[event] = Number(value) || 0;
		}
		/** @type {Record<string, number>} */
		const calls = {};
		for (const call of CALLS) { const number = values['syscalls:sys_enter_' + call]; if (number > 0) calls[call] = number; }
		return {
			took,
			user: values['instructions:u'], kernel: values['instructions:k'], cycles: values['cycles:u'] + values['cycles:k'],
			cpu: values['task-clock'] * 1e3, switches: values['context-switches'], faults: values['page-faults'], calls: values['raw_syscalls:sys_enter'], by: calls
		};
	};
}
