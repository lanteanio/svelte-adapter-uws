import { describe, expect, it } from 'vitest';
import { resolveCgroupScope } from '../src/runtime/utils/cgroup.js';
import { createOsPressureSampler, probeOsPressureSources, OS_SCOPE_EVERY } from '../src/runtime/utils/os-pressure.js';

const mount = (root = '/', path = '/cg', type = 'cgroup2', options = 'rw') =>
	'29 23 0:26 ' + root + ' ' + path + ' rw,nosuid - ' + type + ' cgroup ' + options + '\n';

describe('visible cgroup hierarchy', () => {
	it('uses membership plus the mount-root suffix and walks only visible ancestors', () => {
		expect(resolveCgroupScope('0::/tenant/service/worker\n', mount('/tenant', '/mounted'))).toEqual({
			unified: true, root: '/tenant', mount: '/mounted', directory: '/mounted/service/worker',
			ancestors: ['/mounted/service/worker', '/mounted/service', '/mounted']
		});
	});
	it('prefers a broader mount when a bind mount hides an ancestor quota', () => {
		const result = resolveCgroupScope('0::/tenant/service\n', mount('/tenant', '/bind') + mount('/', '/cg'));
		expect(result.directory).toBe('/cg/tenant/service');
		expect(result.ancestors).toEqual(['/cg/tenant/service', '/cg/tenant', '/cg']);
	});
	it('resolves v1 combined controllers and selects v1 CPU on a hybrid host', () => {
		const membership = '0::/unified/service\n2:cpu,cpuacct:/legacy/service\n';
		const mounts = mount() + mount('/legacy', '/legacy-cpu', 'cgroup', 'rw,cpu,cpuacct');
		expect(resolveCgroupScope(membership, mounts, 'cpu')).toEqual({
			unified: false, root: '/legacy', mount: '/legacy-cpu', directory: '/legacy-cpu/service',
			ancestors: ['/legacy-cpu/service', '/legacy-cpu']
		});
		expect(resolveCgroupScope(membership, mounts).directory).toBe('/cg/unified/service');
	});
	it('decodes mountinfo escapes and accepts a namespace service root', () => {
		expect(resolveCgroupScope('0::/tenant/service\n', mount('/tenant', '/group\\040space')).directory).toBe('/group space/service');
		expect(resolveCgroupScope('0::/\n', mount()).ancestors).toEqual(['/cg']);
		expect(resolveCgroupScope('0::/service\n', mount('/', '/')).ancestors).toEqual(['/service', '/']);
	});
	it.each(['/tenant2/service', '/tenant/../escape', '/tenant/./service', '/tenant//service', 'relative', '/tenant/\0bad'])(
		'rejects an unmatched or unsafe membership path %s', group => {
			expect(resolveCgroupScope('0::' + group + '\n', mount('/tenant'))).toBeNull();
		});
	it('rejects escaped traversal, unbounded input and an excessive ancestor walk', () => {
		expect(resolveCgroupScope('0::/service\n', mount('/', '/cg/\\056\\056'))).toBeNull();
		expect(resolveCgroupScope('0::/' + 'x/'.repeat(256) + 'leaf\n', mount())).toBeNull();
		expect(resolveCgroupScope('0::/service\n', 'x'.repeat(1024 * 1024 + 1))).toBeNull();
	});
});

function fixture() {
	const files = new Map([
		['/proc/self/cgroup', '0::/parent/service\n'],
		['/proc/self/mountinfo', mount()],
		['/cg/parent/service/cpu.max', '25000 100000\n'],
		['/cg/parent/cpu.max', '50000 100000\n'],
		['/cg/parent/service/cpu.pressure', 'some avg10=12.34 avg60=0 avg300=0 total=1\n'],
		['/cg/parent/service/memory.pressure', 'full avg10=2.50 avg60=0 avg300=0 total=1\n'],
		['/cg/parent/service/io.pressure', 'full avg10=7.50 avg60=0 avg300=0 total=1\n']
	]);
	const stats = new Map();
	const reads = [];
	const stat = (path, usec, count = 1, ino = path) => stats.set(path + '/cpu.stat', {
		content: 'nr_throttled ' + count + '\nthrottled_usec ' + usec + '\n', dev: 1, ino
	});
	stat('/cg/parent/service', 100000);
	stat('/cg/parent', 500000);
	const missing = path => { throw Object.assign(new Error('missing ' + path), { code: 'ENOENT' }); };
	const read = (map, path) => {
		reads.push(path);
		const value = map.get(path);
		if (value instanceof Error) throw value;
		return value ?? missing(path);
	};
	const io = { readFile: path => read(files, path), readStat: path => read(stats, path) };
	return { files, stats, stat, reads, io, sampler: createOsPressureSampler(io) };
}
const zero = { throttledRatio: 0, nrThrottledDelta: 0 };

describe('service-scoped OS pressure', () => {
	it('uses own PSI and the maximum quota-bearing ancestor delta, without host reads', () => {
		const f = fixture();
		expect(probeOsPressureSources(f.io)).toEqual({ psi: true, cpuThrottle: true });
		expect(f.sampler.sample(1000)).toEqual({
			psi: { cpuSome10: 12.34, memoryFull10: 2.5, ioFull10: 7.5 }, cpuThrottle: zero
		});
		f.stat('/cg/parent/service', 300000, 3);
		f.stat('/cg/parent', 1200000, 8);
		expect(f.sampler.sample(1000).cpuThrottle).toEqual({ throttledRatio: 0.7, nrThrottledDelta: 7 });
		expect(f.reads.some(path => path.startsWith('/proc/pressure/') || path === '/cg/cpu.stat')).toBe(false);
	});
	it('excludes unlimited groups, caps deltas and accepts a later quota', () => {
		const f = fixture();
		f.files.set('/cg/parent/cpu.max', 'max 100000\n');
		f.sampler.sample(1000);
		f.stat('/cg/parent/service', 2100000, 5);
		f.stat('/cg/parent', 10000000, 100);
		expect(f.sampler.sample(1000).cpuThrottle).toEqual({ throttledRatio: 1, nrThrottledDelta: 4 });
		expect(f.reads).not.toContain('/cg/parent/cpu.stat');
		f.files.set('/cg/parent/service/cpu.max', 'max 100000\n');
		expect(f.sampler.sample(1000).cpuThrottle).toBeNull();
		f.files.set('/cg/parent/cpu.max', '10000 100000\n');
		expect(f.sampler.sample(1000).cpuThrottle).toEqual(zero);
	});
	it('excludes host-root PSI while accepting a namespaced service root', () => {
		const f = fixture();
		f.files.set('/proc/self/cgroup', '0::/\n');
		for (const name of ['cpu', 'memory', 'io']) f.files.set('/cg/' + name + '.pressure', 'some avg10=80\nfull avg10=90\n');
		expect(f.sampler.sample(1000)).toEqual({ psi: null, cpuThrottle: null });
		f.files.set('/cg/cgroup.events', 'populated 1\nfrozen 0\n');
		f.files.set('/cg/cpu.max', '25000 100000\n');
		f.stat('/cg', 500000);
		expect(f.sampler.sample(1000)).toEqual({ psi: { cpuSome10: 80, memoryFull10: 90, ioFull10: 90 }, cpuThrottle: zero });
	});
	it('refreshes membership within the bounded cadence without reading it on every tick', () => {
		const f = fixture();
		f.sampler.sample(1000);
		f.files.set('/proc/self/cgroup', '0::/other\n');
		f.files.set('/cg/other/cpu.max', '25000 100000\n');
		f.stat('/cg/other', 50000000, 500);
		for (let i = 1; i < OS_SCOPE_EVERY; i++) f.sampler.sample(1000);
		expect(f.reads.filter(path => path === '/proc/self/cgroup')).toHaveLength(1);
		expect(f.reads).not.toContain('/cg/other/cpu.stat');
		expect(f.sampler.sample(1000).cpuThrottle).toEqual(zero);
		expect(f.reads.filter(path => path === '/proc/self/cgroup')).toHaveLength(2);
		f.stat('/cg/other', 50500000, 502);
		expect(f.sampler.sample(1000).cpuThrottle).toEqual({ throttledRatio: 0.5, nrThrottledDelta: 2 });
	});
	it('discovers a move immediately when a previously read source disappears', () => {
		const f = fixture();
		f.sampler.sample(1000);
		f.files.delete('/cg/parent/service/cpu.max');
		f.files.set('/proc/self/cgroup', '0::/other\n');
		f.files.set('/cg/other/cpu.max', '25000 100000\n');
		f.stat('/cg/other', 50000000, 500);
		expect(f.sampler.sample(1000).cpuThrottle).toEqual(zero);
		expect(f.reads).toContain('/cg/other/cpu.stat');
		expect(f.reads.filter(path => path === '/proc/self/cgroup')).toHaveLength(2);
	});
	it('drops every hierarchy baseline on inode replacement and follows changed mounts', () => {
		const f = fixture();
		f.sampler.sample(1000);
		f.files.set('/proc/self/mountinfo', mount('/parent', '/new'));
		f.files.set('/new/service/cpu.max', '25000 100000\n');
		f.stat('/new/service', 50000000, 500);
		f.stat('/cg/parent/service', 90000000, 900, 'replacement');
		expect(f.sampler.sample(1000).cpuThrottle).toEqual(zero);
		expect(f.reads).toContain('/new/service/cpu.stat');
		expect(f.reads.filter(path => path === '/proc/self/mountinfo')).toHaveLength(2);
	});
	it('does not carry a counter decrease or a missing sample into a later delta', () => {
		const f = fixture();
		f.files.set('/cg/parent/cpu.max', 'max 100000\n');
		f.sampler.sample(1000);
		f.stat('/cg/parent/service', 1, 0);
		expect(f.sampler.sample(1000).cpuThrottle).toEqual(zero);
		f.stat('/cg/parent/service', 500001, 3);
		expect(f.sampler.sample(1000).cpuThrottle.throttledRatio).toBe(0.5);
		f.stats.set('/cg/parent/service/cpu.stat', Object.assign(new Error('I/O'), { code: 'EIO' }));
		expect(f.sampler.sample(1000).cpuThrottle).toBeNull();
		f.stat('/cg/parent/service', 9000000, 40);
		expect(f.sampler.sample(1000).cpuThrottle).toEqual(zero);
	});
	it('does not misrepresent a failed ancestor read as a complete low throttle reading', () => {
		const f = fixture();
		f.sampler.sample(1000);
		f.stat('/cg/parent/service', 200000, 2);
		f.stats.set('/cg/parent/cpu.stat', Object.assign(new Error('I/O'), { code: 'EIO' }));
		expect(f.sampler.sample(1000).cpuThrottle).toBeNull();
	});
	it('keeps a visible hierarchy armed while its pressure/controller files are unavailable', () => {
		const f = fixture();
		for (const path of [...f.files.keys()]) if (path.startsWith('/cg/')) f.files.delete(path);
		expect(probeOsPressureSources(f.io)).toEqual({ psi: null, cpuThrottle: null });
		expect(f.sampler.sample(1000)).toEqual({ psi: null, cpuThrottle: null });
		f.files.set('/cg/parent/service/cpu.max', '25000 100000\n');
		expect(f.sampler.sample(1000).cpuThrottle).toEqual(zero);
	});
	it('does not refresh discovery for a stat file that has never been available', () => {
		const f = fixture();
		f.stats.clear();
		for (let i = 0; i < OS_SCOPE_EVERY; i++) expect(f.sampler.sample(1000).cpuThrottle).toBeNull();
		expect(f.reads.filter(path => path === '/proc/self/cgroup')).toHaveLength(1);
		expect(f.reads.filter(path => path === '/proc/self/mountinfo')).toHaveLength(1);
		f.sampler.sample(1000);
		expect(f.reads.filter(path => path === '/proc/self/cgroup')).toHaveLength(2);
	});
	it('refreshes immediately when a known stat disappears and a moved service is visible', () => {
		const f = fixture();
		f.sampler.sample(1000);
		f.stats.delete('/cg/parent/service/cpu.stat');
		f.files.set('/proc/self/cgroup', '0::/other\n');
		f.files.set('/cg/other/cpu.max', '25000 100000\n');
		f.stat('/cg/other', 50000000, 500);
		expect(f.sampler.sample(1000).cpuThrottle).toEqual(zero);
		expect(f.reads.filter(path => path === '/proc/self/cgroup')).toHaveLength(2);
		expect(f.reads).toContain('/cg/other/cpu.stat');
	});

	it('consumes a disappearance trigger until that path becomes available again', () => {
		const f = fixture();
		f.sampler.sample(1000);
		f.stats.delete('/cg/parent/service/cpu.stat');
		expect(f.sampler.sample(1000).cpuThrottle).toBeNull();
		for (let i = 0; i < 5; i++) f.sampler.sample(1000);
		expect(f.reads.filter(path => path === '/proc/self/cgroup')).toHaveLength(2);
		f.stat('/cg/parent/service', 9000000, 50);
		f.sampler.sample(1000);
		f.stats.delete('/cg/parent/service/cpu.stat');
		f.sampler.sample(1000);
		expect(f.reads.filter(path => path === '/proc/self/cgroup')).toHaveLength(3);
	});
	it('retains known-source disappearance detection across an unchanged periodic refresh', () => {
		const f = fixture();
		let discoveryReads = 0;
		const sampler = createOsPressureSampler({
			...f.io,
			readFile: path => {
				if (path === '/proc/self/cgroup' && ++discoveryReads === 2) f.stats.delete('/cg/parent/service/cpu.stat');
				return f.io.readFile(path);
			}
		});
		for (let i = 0; i <= OS_SCOPE_EVERY; i++) sampler.sample(1000);
		expect(discoveryReads).toBe(3);
	});

});
