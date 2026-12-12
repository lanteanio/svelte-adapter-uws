// Server module paths travel from the adapter to the Vite plugin. Keep the
// filenames and export selection identical in Vite and the standalone build.
export const serverModuleOptions = {
	'tracing-provider': 'tracing',
	'waiting-room-renderer': 'websocket.upgradeAdmission.waitingRoom.renderer',
	'primary-init': 'websocket.primaryInit'
};

const selections = {
	'metrics-registry': 'ns.default ?? ns.metrics ?? ns.registry',
	'tracing-provider': 'ns.default ?? ns.tracing ?? ns.provider',
	'waiting-room-renderer': 'ns.default ?? ns.renderWaitingRoom',
	'primary-init': 'ns.default ?? ns.primaryInit'
};

/**
 * Accept a named or default export. Reading the namespace through a function
 * prevents bundlers from warning about whichever exports the user omitted.
 * @param {string} name
 * @param {string} file
 */
export function serverModuleEntry(name, file) {
	const source = [
		'import * as m from ' + JSON.stringify(file) + ';',
		'const pick = (ns) => ' + selections[name] + ' ?? null;',
		'const selected = pick(m);'
	];
	if (name === 'tracing-provider') {
		source.push(
			"if (!selected || typeof selected.startSpan !== 'function') {",
			"  throw new Error('[adapter-uws] configured tracing module must export a provider with startSpan(name, options).');",
			'}'
		);
	}
	return [...source, 'export default selected;', ''].join('\n');
}
