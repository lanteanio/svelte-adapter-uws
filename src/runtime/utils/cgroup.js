/** Resolve the process's visible cgroup hierarchy without walking outside its mount. */
const MAX_CGROUP_DEPTH = 256;
const MAX_CGROUP_TEXT = 1024 * 1024;

function absolutePath(value) {
	if (!value.startsWith('/') || value.includes('\0')) return false;
	if (value === '/') return true;
	return value.slice(1).split('/').every(part => part !== '' && part !== '.' && part !== '..');
}

function unescapeMountPath(value) {
	return value.replace(/\\([0-7]{3})/g, (_, digits) => String.fromCharCode(parseInt(digits, 8)));
}

/**
 * A v1 controller takes precedence over the unified hierarchy on hybrid hosts.
 * An empty controller selects only the unified hierarchy, which supplies PSI.
 * The broadest visible mount preserves ancestor quotas when bind mounts expose
 * the same group more than once. Ancestors are returned nearest first.
 *
 * @param {string} membership contents of /proc/self/cgroup
 * @param {string} mountinfo contents of /proc/self/mountinfo
 * @param {string} [controller] v1 controller name, or empty for cgroup v2
 * @returns {{ unified: boolean, root: string, mount: string, directory: string, ancestors: string[] } | null}
 */
export function resolveCgroupScope(membership, mountinfo, controller = '') {
	if (typeof membership !== 'string' || typeof mountinfo !== 'string' ||
		membership.length > MAX_CGROUP_TEXT || mountinfo.length > MAX_CGROUP_TEXT) return null;
	let group = null;
	let unified = false;
	for (const line of membership.split('\n')) {
		const first = line.indexOf(':');
		const second = line.indexOf(':', first + 1);
		if (first < 0 || second < 0) continue;
		const controllers = line.slice(first + 1, second);
		const v2 = line.slice(0, first) === '0' && controllers === '';
		if (!v2 && (!controller || !controllers.split(',').includes(controller))) continue;
		if (group === null || !v2) {
			group = line.slice(second + 1);
			unified = v2;
		}
		if (!v2) break;
	}
	if (group === null || !absolutePath(group)) return null;
	let best = null;
	for (const line of mountinfo.split('\n')) {
		const divider = line.indexOf(' - ');
		if (divider < 0) continue;
		const fields = line.slice(0, divider).split(' ');
		const filesystem = line.slice(divider + 3).split(' ');
		if (fields.length < 6 || filesystem.length < 3) continue;
		if (unified ? filesystem[0] !== 'cgroup2' :
			filesystem[0] !== 'cgroup' || !filesystem[2].split(',').includes(controller)) continue;
		const root = unescapeMountPath(fields[3]);
		const mount = unescapeMountPath(fields[4]);
		if (!absolutePath(root) || !absolutePath(mount)) continue;
		let suffix;
		if (root === '/') suffix = group === '/' ? '' : group;
		else if (group === root) suffix = '';
		else if (group.startsWith(root + '/')) suffix = group.slice(root.length);
		else continue;
		if (best && best.root.length <= root.length) continue;
		const directory = mount === '/' && suffix ? suffix : mount + suffix;
		const ancestors = [];
		let current = directory;
		for (;;) {
			ancestors.push(current);
			if (current === mount) break;
			if (ancestors.length >= MAX_CGROUP_DEPTH) return null;
			const slash = current.lastIndexOf('/');
			current = slash === 0 ? '/' : current.slice(0, slash);
		}
		best = { unified, root, mount, directory, ancestors };
	}
	return best;
}
