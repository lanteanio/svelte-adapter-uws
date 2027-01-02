import { KNOWN_PRESSURE_OPTION_KEYS, KNOWN_EGRESS_OPTION_KEYS, KNOWN_EGRESS_CEILING_KEYS } from './config-guards.js';

/**
 * Every `websocket.*` option key the adapter consumes - either serialized
 * into `wsOpts` or used at build time
 * (handler / path / authPath / metrics / primaryInit / workers /
 * earlyConnection). Options
 * are baked into the build, so a key the adapter does not know is dropped
 * SILENTLY; the build warns on any key outside this set so a typo'd or
 * renamed option is loud instead of dead config.
 */
export const KNOWN_WEBSOCKET_OPTION_KEYS = new Set([
	'handler', 'path', 'authPath', 'adminPath', 'adminAuthAcknowledged', 'metrics', 'primaryInit', 'workers', 'earlyConnection',
	'maxPayloadLength', 'idleTimeout', 'maxBackpressure', 'closeOnBackpressureLimit', 'closeDrainTimeoutMs', 'maxTopicSeqEntries',
	'sendPingsAutomatically', 'compression', 'allowedOrigins',
	'upgradeTimeout', 'upgradeRateLimit', 'upgradeRateLimitWindow', 'upgradeAdmission',
	'messageAdmission', 'egress',
	'authPathRateLimit', 'authPathRateLimitWindow',
	'pressure', 'protection', 'stateHashIntervalMs', 'consistencyAuditIntervalMs',
	'resourceGrowthAuditIntervalMs', 'postureExport',
	'allowSystemTopicSubscribe', 'authorizeWireSubscribe', 'allowNonAsciiTopics',
	'authPathRequireOrigin', 'compressCredentialedResponses', 'unsafeSameOriginWithoutHostPin'
]);

/**
 * Object-valued options whose CONTENTS are also checked, keyed by dotted path.
 *
 * A top-level-only walk cannot see a typo one level down, and for
 * `upgradeAdmission` that is not cosmetic: `maxConcurent: 500` leaves the
 * handshake ceiling and cursor lane switched off (and the waiting room too
 * unless the separate `maxConnections` ceiling is enabled), silently. The
 * whole-lifetime socket bound is a separate option by design.
 *
 * `pressure` is milder - its thresholds are merged over defaults, so a typo
 * leaves the default threshold rather than "off" - but a dropped key there
 * still means the operator's tuning silently did nothing.
 */
export const KNOWN_NESTED_WEBSOCKET_OPTION_KEYS = {
	upgradeAdmission: new Set(['maxConcurrent', 'maxConnections', 'maxConnectionsPerIp', 'firstMessageTimeoutMs', 'perTickBudget', 'maxDeferred', 'cursorLane', 'waitingRoom']),
	'upgradeAdmission.cursorLane': new Set(['fraction']),
	'upgradeAdmission.waitingRoom': new Set([
		'path', 'admitCheckPath', 'pollIntervalMs', 'retryAfterSeconds', 'template',
		'renderer', 'appName', 'statusUrl', 'supportUrl', 'incidentId'
	]),
	messageAdmission: new Set([
		'perConnectionRate', 'globalRate',
		'perConnectionBytesRate', 'globalBytesRate', 'rateWindowMs',
		'perConnectionConcurrent', 'globalConcurrent', 'maxQueue'
	]),
	// One set with the value judgment in config-guards.js, so the unknown-key
	// warning and the threshold guard can never recognize different keys.
	pressure: KNOWN_PRESSURE_OPTION_KEYS,
	// Same sharing rule for the egress ledger: the guard and the walk read one
	// key set. A typo'd ceiling (`deliverys`) would otherwise leave that
	// ceiling silently open while the operator believes it is enforced.
	egress: KNOWN_EGRESS_OPTION_KEYS,
	'egress.topic': KNOWN_EGRESS_CEILING_KEYS,
	'egress.tenant': KNOWN_EGRESS_CEILING_KEYS,
	// `workers: { comptue: 2 }` silently runs zero compute workers - the same
	// failure class, one level down, on a different option.
	workers: new Set(['compute']),
	postureExport: new Set(['path'])
};

/**
 * Report unknown WebSocket keys as dotted paths. The test server accepts
 * additional keys and can suggest a correction within the matching section.
 *
 * @param {Record<string, any> | null | undefined} websocket
 * @param {Set<string>} [known]
 * @param {(key: string, keys: Set<string>, prefix: string) => string} [describe]
 */
export function unknownWebsocketOptionKeys(websocket, known = KNOWN_WEBSOCKET_OPTION_KEYS, describe = (key, _keys, prefix) => prefix + key) {
	/** @type {string[]} */
	const out = [];
	function visit(bag, keys, prefix) {
		for (const key of Object.keys(bag)) {
			if (!keys.has(key)) {
				out.push(describe(key, keys, prefix));
				continue;
			}
			const path = prefix + key;
			const nested = KNOWN_NESTED_WEBSOCKET_OPTION_KEYS[path];
			if (!nested) continue;
			const value = bag[key];
			if (value && typeof value === 'object' && !Array.isArray(value)) visit(value, nested, path + '.');
		}
	}
	if (websocket && typeof websocket === 'object') visit(websocket, known, '');
	return out;
}
