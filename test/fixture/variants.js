// Build-time adapter configurations for the fixture app.
//
// Options like `authorizeWireSubscribe` are baked into the generated handler at
// build time, so a suite that needs one cannot reuse a build made without it.
// Each variant therefore builds the same app with a different adapter config
// into its OWN output directory, so the variants coexist instead of
// overwriting each other and switching between them costs no rebuild.
//
// Shared by svelte.config.js (which config to build) and the test harness
// (where the output lands), so the two cannot drift apart.

import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Where the posture-export variant listens. Exported so the suite connects to
 * the same path the build baked in - the option is a build-time constant, so a
 * second spelling in the test would be a second source of truth.
 *
 * A Windows named pipe never touches the filesystem and disappears with its
 * owner; elsewhere a socket file under the temp directory, which the export
 * unlinks on close.
 */
export const POSTURE_EXPORT_PATH = process.platform === 'win32'
	? '\\\\.\\pipe\\svelte-adapter-uws-fixture-posture'
	: join(tmpdir(), 'svelte-adapter-uws-fixture-posture.sock');

const metricsParityWebSocket = { allowedOrigins: '*', protection: 'siege' };

const traced = {
	handler: './src/hooks.ws.tracing.js',
	tracing: './src/tracing.hookcrash.js',
	websocket: { allowedOrigins: '*', upgradeRateLimit: 100 }
};

export const FIXTURE_VARIANTS = {
	early: {
		out: 'build-early',
		handler: './src/hooks.ws.early.js',
		websocket: { allowedOrigins: '*', upgradeRateLimit: 1000 },
		csp: { mode: 'auto', directives: { 'default-src': ['self'], 'connect-src': ['self', 'ws:'], 'style-src': ['self', 'unsafe-inline'] } }
	},
	earlyoff: { out: 'build-early-off', handler: './src/hooks.ws.early.js', websocket: { allowedOrigins: '*', earlyConnection: false } },
	turnpublishes: { out: 'build-turn-publishes', handler: './src/hooks.ws.turn-publishes.js', websocket: { allowedOrigins: '*', upgradeRateLimit: 0, compression: true, authorizeWireSubscribe: false } },
	authnative: { out: 'build-auth-native', handler: null, websocket: { allowedOrigins: ['https://listed.test'], authPathRequireOrigin: false, authPathRateLimit: 0 } },
	hookjoin: { out: 'build-hook-join', handler: './src/hooks.ws.hook-join.js', websocket: { allowedOrigins: '*', upgradeRateLimit: 100 } },
	hookjoinbatch: { out: 'build-hook-join-batch', handler: './src/hooks.ws.hook-join-batch.js', websocket: { allowedOrigins: '*', upgradeRateLimit: 100 } },
	traceplain: { ...traced, tracing: undefined, out: 'build-trace-plain' },
	traceproxy: { ...traced, out: 'build-trace-proxy', trustTraceparent: 'proxy' },
	tracenever: { ...traced, out: 'build-trace-never', trustTraceparent: 'never' },
	metricsparityconfigured: {
		out: 'build-metrics-parity-configured',
		handler: './src/hooks.ws.runtime-metrics.js',
		websocket: { ...metricsParityWebSocket, metrics: './src/runtime-metrics-store.js' }
	},
	metricsparityhook: {
		out: 'build-metrics-parity-hook',
		handler: './src/hooks.ws.runtime-metrics.js',
		websocket: metricsParityWebSocket
	},
	controlboundary: { out: 'build-control-boundary', handler: './src/hooks.ws.control-boundary.js', websocket: { allowedOrigins: '*' } },
	openmessageattestation: { out: 'build-open-message-attestation', handler: './src/hooks.ws.open-message-attestation.js', websocket: { allowedOrigins: '*' } },
	publishjitter: { out: 'build-publish-jitter', handler: './src/hooks.ws.publish-jitter.js', websocket: { allowedOrigins: '*' } },
	messagerate: { out: 'build-message-rate', handler: null, websocket: { allowedOrigins: '*', upgradeRateLimit: 100, messageAdmission: { perConnectionRate: 1, rateWindowMs: 60_000 } } },
	upgradeanswers: { out: 'build-upgrade-answers', handler: './src/hooks.ws.upgrade-answers.js', websocket: { allowedOrigins: '*', upgradeRateLimit: 1000 } },
	lockeduserdata: { out: 'build-locked-user-data', handler: './src/hooks.ws.locked-user-data.js', websocket: { allowedOrigins: '*', upgradeRateLimit: 100 } },
	cachebase: { out: 'build-cache-base', handler: null, base: '/foo' },
	resumewire: { out: 'build-resume-wire', handler: './src/hooks.ws.resume-wire.js', websocket: { allowedOrigins: '*', upgradeRateLimit: 100 } },
	relaycodecfailure: { out: 'build-relay-codec-failure', handler: './src/hooks.ws.relay-codec-failure.js', websocket: { allowedOrigins: '*', upgradeRateLimit: 100 } },
	groupclientbatch: { out: 'build-group-client-batch', handler: './src/hooks.ws.group-client-batch.js', websocket: { allowedOrigins: '*', upgradeRateLimit: 100 } },
	groupclient: { out: 'build-group-client', handler: './src/hooks.ws.group-client.js', websocket: { allowedOrigins: '*', upgradeRateLimit: 100 } },
	coalescedcap: { out: 'build-coalesced-cap', handler: './src/hooks.ws.coalesced-cap.js', websocket: { allowedOrigins: '*' } },
	envelopenames: { out: 'build-envelope-names', handler: './src/hooks.ws.envelope-names.js', websocket: { allowedOrigins: '*', upgradeRateLimit: 1000 } },
	deliveryauth: { out: 'build-delivery-auth', handler: './src/hooks.ws.delivery-auth.js', websocket: { allowedOrigins: '*', authPathRateLimit: 0, upgradeRateLimit: 1000 } },
	deliveryclose: {
		out: 'build-delivery-close',
		handler: './src/hooks.ws.delivery-auth.js',
		websocket: { allowedOrigins: '*', authPathRateLimit: 0, upgradeRateLimit: 100, maxBackpressure: 500000, closeOnBackpressureLimit: true }
	},
	deliveryreentrant: { out: 'build-delivery-reentrant', handler: './src/hooks.ws.delivery-reentrant.js', websocket: { allowedOrigins: '*', upgradeRateLimit: 1000 } },
	bodybudget: {
		out: 'build-body-budget',
		handler: './src/hooks.ws.body-budget.js',
		// A fixed origin list, so the auth path has an origin refusal to exercise.
		websocket: { allowedOrigins: ['http://allowed.test'], authPathRateLimit: 0, upgradeRateLimit: 100 },
		bodyLimits: [
			{ path: '/body-budget/small', bytes: 3 * 1024 * 1024 },
			{ path: '/body-budget/large', prefix: true, bytes: 16 * 1024 * 1024 },
			{ path: '/body-budget/large/capped', bytes: 256 * 1024 },
			{ path: '/body-budget/star*/path', bytes: 5 },
			{ path: '/body-budget/method', methods: ['POST'], bytes: 10 },
			{ path: '/body-budget/zero', bytes: 0 },
			{ path: '/__ws/auth', bytes: 1024 },
			{ path: '/__realtime', prefix: true, bytes: 1024 }
		]
	},
	routeconfig: {
		out: 'build-route-config',
		handler: './src/hooks.ws.body-budget.js',
		websocket: { path: '/socket', authPath: '/api/ws-auth', allowedOrigins: '*', authPathRateLimit: 0, upgradeRateLimit: 100 },
		bodyLimits: [{ path: '/api/ws-auth', bytes: 16 }]
	},
	authbodytiming: {
		out: 'build-auth-body-timing',
		handler: './src/hooks.ws.body-budget.js',
		websocket: { allowedOrigins: '*', authPathRateLimit: 0, upgradeRateLimit: 100 }
	},
	tlspolicy: {
		out: 'build-tls-policy',
		handler: null,
		websocket: { allowedOrigins: '*', upgradeRateLimit: 100 }
	},
	// SSL_CIPHER_POLICY is read at module eval, so the compatibility policy
	// needs a module instance of its own.
	tlscompat: {
		out: 'build-tls-compat',
		handler: null,
		websocket: { allowedOrigins: '*', upgradeRateLimit: 100 }
	},
	systemtopics: {
		out: 'build-system-topics',
		handler: './src/hooks.ws.system-topics.js',
		websocket: { allowedOrigins: '*', upgradeRateLimit: 100 }
	},
	recoverref: {
		out: 'build-recover-ref',
		handler: './src/hooks.ws.recover-ref.js',
		websocket: { allowedOrigins: '*', upgradeRateLimit: 100 }
	},
	platformcontract: {
		out: 'build-platform-contract',
		handler: './src/hooks.ws.platform-contract.js',
		websocket: { allowedOrigins: '*', upgradeRateLimit: 100 }
	},
	// The platform-contract hooks under a per-topic egress ceiling, so a batch
	// can be refused whole.
	batchcommit: {
		out: 'build-batch-commit',
		handler: './src/hooks.ws.platform-contract.js',
		websocket: { allowedOrigins: '*', upgradeRateLimit: 100, egress: { windowMs: 60000, topic: { messages: 3 } } }
	},
	receivedbatch: {
		out: 'build-received-batch',
		handler: null,
		websocket: { authorizeWireSubscribe: false, allowedOrigins: '*', upgradeRateLimit: 100, compression: true, egress: { windowMs: 60000, topic: { messages: 1 } } }
	},
	plugintaps: {
		out: 'build-plugin-taps',
		handler: './src/hooks.ws.plugin-taps.js',
		websocket: { authorizeWireSubscribe: false, allowedOrigins: '*', upgradeRateLimit: 100, allowSystemTopicSubscribe: true }
	},
	setupfailure: {
		out: 'build-setup-failure',
		handler: './src/hooks.ws.setup-failure.js',
		websocket: { allowedOrigins: '*', upgradeRateLimit: 100, upgradeAdmission: { maxConnections: 2 } }
	},
	// Probes spelled with an escape and with router syntax inside a segment,
	// for the catch-all's guard against other spellings of a mounted path.
	mountspelling: {
		out: 'build-mount-spelling',
		handler: null,
		healthCheckPath: '/gesundheit-pr%C3%BCfung',
		readinessCheckPath: '/status:ready',
		websocket: { allowedOrigins: '*', upgradeRateLimit: 100 }
	},
	// A worker that crashes during its init hook while the primary is stalled,
	// so its detach goes unanswered until init, warmup and boot have finished.
	bootcrash: {
		out: 'build-boot-crash',
		handler: './src/hooks.ws.boot-crash.js',
		websocket: { allowedOrigins: '*', upgradeRateLimit: 100, primaryInit: './src/primary-init.stall.js' }
	},
	// Warms a probe route that records whether each request it answers was
	// the boot warmup render.
	warmupprobe: {
		out: 'build-warmup-probe',
		handler: null,
		warmup: { paths: ['/', '/warmup-probe'] },
		websocket: { allowedOrigins: '*', upgradeRateLimit: 100 }
	},
	// One upgrade per tick, so two hooks settling together defer the second,
	// and a one-second upgrade timeout for the lane whose hook never settles.
	surfaceparity: {
		out: 'build-surface-parity',
		handler: './src/hooks.ws.surface-parity.js',
		websocket: { allowedOrigins: '*', upgradeRateLimit: 100 }
	},
	clientaddress: {
		out: 'build-client-address',
		handler: './src/hooks.ws.client-address.js',
		websocket: { allowedOrigins: '*', authPathRateLimit: 0, upgradeRateLimit: 100 }
	},
	upgradelanes: {
		out: 'build-upgrade-lanes',
		handler: './src/hooks.ws.upgrade-lanes.js',
		websocket: { authorizeWireSubscribe: false, allowedOrigins: '*', upgradeRateLimit: 100, upgradeTimeout: 1, upgradeAdmission: { perTickBudget: 1 } }
	},
	topicstats: {
		out: 'build-topic-stats',
		handler: './src/hooks.ws.topic-stats.js',
		websocket: { allowedOrigins: '*', upgradeRateLimit: 100 }
	},
	droppedstats: {
		out: 'build-dropped-stats',
		handler: './src/hooks.ws.dropped-stats.js',
		websocket: { allowedOrigins: '*', upgradeRateLimit: 100, maxBackpressure: 65536, closeOnBackpressureLimit: false }
	},
	wirestats: {
		out: 'build-wire-stats',
		handler: './src/hooks.ws.wire-stats.js',
		websocket: { allowedOrigins: '*', upgradeRateLimit: 100 }
	},
	closesubscriptions: {
		out: 'build-close-subscriptions',
		handler: './src/hooks.ws.close-subscriptions.js',
		websocket: { allowedOrigins: '*', upgradeRateLimit: 100 }
	},
	cookiesafety: {
		out: 'build-cookie-safety',
		handler: './src/hooks.ws.cookie-safety.js',
		websocket: { allowedOrigins: '*', authPathRateLimit: 0, upgradeRateLimit: 100 }
	},
	bodysafety: {
		out: 'build-body-safety',
		handler: './src/hooks.ws.body-safety.js',
		websocket: { allowedOrigins: '*', authPathRateLimit: 0, upgradeRateLimit: 100 }
	},
	subscriptionrelease: {
		out: 'build-subscription-release',
		handler: './src/hooks.ws.subscription-release.js',
		websocket: { allowedOrigins: '*', upgradeRateLimit: 100 }
	},

	responseframing: {
		out: 'build-response-framing',
		handler: './src/hooks.ws.response-framing.js',
		websocket: { allowedOrigins: '*', authPathRateLimit: 0, upgradeRateLimit: 100 }
	},
	ssrbody: {
		out: 'build-ssr-body',
		handler: null,
		websocket: { allowedOrigins: '*', upgradeRateLimit: 100 }
	},
	ssrstream: {
		out: 'build-ssr-stream',
		handler: null,
		websocket: {}
	},

	canonicalhost: {
		out: 'build-canonical-host',
		handler: null,
		healthCheckPath: '/alive-canonical',
		readinessCheckPath: '/ready-canonical',
		websocket: { allowedOrigins: '*', upgradeRateLimit: 100 }
	},
	canonicalproxy: {
		out: 'build-canonical-proxy',
		envPrefix: 'TEST_CANON_',
		handler: null,
		websocket: { allowedOrigins: '*', upgradeRateLimit: 100 }
	},
	// Readiness assertions need a fresh lifecycle even when serial suites reuse
	// the default built module after another file has shut it down.
	'requestlanes': {
		out: 'build-request-lanes',
		handler: null,
		websocket: { allowedOrigins: '*', upgradeRateLimit: 100 }
	},

	subscriptionstate: {
		out: 'build-subscription-state',
		handler: './src/hooks.ws.subscription-state.js',
		websocket: { allowedOrigins: '*', upgradeRateLimit: 100 }
	},
	// The resolved SvelteKit adapter supplies this prefix to the dev plugin.
	envprefix: {
		out: 'build-env-prefix',
		configStyle: 'consolidated',
		envPrefix: 'TEST_APP_',
		handler: './src/hooks.ws.envprefix.js',
		websocket: { allowedOrigins: 'same-origin', upgradeRateLimit: 100 }
	},
	originproxy: {
		out: 'build-origin-proxy',
		handler: null,
		websocket: { allowedOrigins: 'same-origin', authPathRateLimit: 0, upgradeRateLimit: 100 }
	},

	// The general fixture uses upgrade for cookie tests and public topics.
	default: {
		out: 'build',
		handler: null,
		websocket: {
			allowedOrigins: '*',
			authorizeWireSubscribe: false,
			upgradeRateLimit: 100
		}
	},

	authAbort: {
		out: 'build-auth-abort',
		handler: './src/hooks.ws.auth-abort.js',
		websocket: { allowedOrigins: '*', authPathRateLimit: 0, upgradeRateLimit: 100 }
	},

	// A fractional auth window exercises the HTTP Retry-After wire grammar.
	authFraction: {
		out: 'build-auth-fraction',
		handler: null,
		websocket: {
			allowedOrigins: 'same-origin',
			upgradeRateLimit: 100,
			authPathRateLimit: 1,
			authPathRateLimitWindow: 1.5
		}
	},

	// Presence wired with the heartbeat off, for the two-real-client delivery
	// suite. Its own build because the handler is a build-time choice and the
	// default fixture deliberately wires only cursor: joining presence to the
	// shared handler would put its subscribe hook in front of every suite that
	// boots `build/`.
	presence: {
		out: 'build-presence',
		handler: './src/hooks.ws.presence.js',
		websocket: {
			authorizeWireSubscribe: false,
			allowedOrigins: '*',
			// Raised above the usual 100 because the delivery suite's load arm
			// opens every connection from one loopback address, where the per-IP
			// upgrade limit is effectively a global cap. A 429 here would cut a
			// load ladder short and read as a delivery result rather than the
			// admission refusal it is.
			upgradeRateLimit: 2000
		}
	},

	// Server-initiated revocation (4403 plus a reason token) for the bundled
	// client revocation suite.
	revoke: {
		out: 'build-revoke',
		handler: './src/hooks.ws.revoke.js',
		websocket: { allowedOrigins: '*', upgradeRateLimit: 2000 }
	},

	observermembership: {
		out: 'build-observer-membership',
		handler: './src/hooks.ws.observer-membership.js',
		websocket: { allowedOrigins: '*', upgradeRateLimit: 100 }
	},

	identityrevocation: {
		out: 'build-identityrevocation',
		handler: './src/hooks.ws.identity-revocation.js',
		websocket: { allowedOrigins: '*', upgradeRateLimit: 2000 }
	},

	// Two cursor trackers with a small per-tick mover bound, for the maxMovers
	// suite on the built runtime.
	cursormovers: {
		out: 'build-cursormovers',
		handler: './src/hooks.ws.cursor-movers.js',
		websocket: { allowedOrigins: '*', upgradeRateLimit: 2000 }
	},

	// Cursor trackers with viewport culling and backpressure, for the suite with
	// several workers.
	cursorcluster: {
		out: 'build-cursor-cluster',
		handler: './src/hooks.ws.cursor-cluster.js',
		websocket: { allowedOrigins: '*', authorizeWireSubscribe: false, upgradeRateLimit: 2000 }
	},

	// Presence with a reconnect grace window and a close audit lane, for the
	// intentional-departure suite. Its own build for the same reason as
	// `presence`: the handler is a build-time choice.
	presencegrace: {
		out: 'build-presencegrace',
		handler: './src/hooks.ws.presence-grace.js',
		// Every case connects from one loopback address, where the per-IP
		// upgrade limit acts as a global cap.
		websocket: { authorizeWireSubscribe: false, allowedOrigins: '*', upgradeRateLimit: 2000 }
	},

	// Presence with a short heartbeat and worker-thread probe, for the
	// two-worker cluster relay isolation suite.
	presencecluster: {
		out: 'build-presence-cluster',
		handler: './src/hooks.ws.presence-cluster.js',
		websocket: { allowedOrigins: '*', upgradeRateLimit: 2000 }
	},

	// Wire-subscribe authorization ARMED.
	//
	// Pointed at a handler whose `subscribe` export wraps a real groups-plugin
	// side-effect hook and preserves its marker. Unlike an app authorization
	// hook, that export does not take the topic decision back from the
	// server-grant model, so the armed gate remains decisive while the fixture
	// can exercise a plugin-owned namespace.
	//
	// The handler is named only through the adapter's `websocket.handler` (see
	// svelte.config.js), which is what an app would do. That also makes this
	// variant the regression test for the option surviving the Vite plugin: if
	// the plugin stops honoring it, auto-discovery builds src/hooks.ws.js, its
	// authorization hook stands the armed gate down, and the grant suites fail.
	grant: {
		out: 'build-grant',
		handler: './src/hooks.ws.grant.js',
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100,
			authorizeWireSubscribe: true
		}
	},

	// The upgrade hook and the re-exported plugin hook with no explicit option.
	upgradegrant: {
		out: 'build-upgrade-grant',
		handler: './src/hooks.ws.grant.js',
		websocket: { allowedOrigins: '*', upgradeRateLimit: 100 }
	},

	// The init and shutdown examples of src/index.d.ts, indented with tabs.
	hookexamples: {
		out: 'build-hook-examples',
		handler: './src/hooks.ws.hook-examples.js',
		websocket: { allowedOrigins: '*', upgradeRateLimit: 100 }
	},

	// Subscription hooks whose exports change while a frame waits for an answer.
	changingsubhooks: {
		out: 'build-changing-sub-hooks',
		handler: './src/hooks.ws.changing-subscribe-hooks.js',
		websocket: { allowedOrigins: '*', upgradeRateLimit: 100 }
	},

	// An upgrade hook with an unmarked application subscribe hook masked by a
	// marked side-effect-only plugin subscribeBatch hook.
	mixedsubhooks: {
		out: 'build-mixed-sub-hooks',
		handler: './src/hooks.ws.mixed-subscribe-hooks.js',
		websocket: { allowedOrigins: '*', upgradeRateLimit: 100 }
	},

	// The SAME handler as `grant`, with the wire-subscribe gate DISARMED -
	// the only configuration in which the
	// client-facing subscription-cap sites are reachable at all.
	//
	// With the gate armed, a client frame naming an ungranted topic is refused by
	// the authorization check before the landing cap can apply, so the cap sites
	// behind it are dead code for the armed suites. Disarmed, a client `subscribe`
	// and `subscribe-batch` frame reach them with the topic not yet held, which is
	// what lets a probe prove no private ceiling sits in front of the canonical
	// one. Its own output directory keeps `grant`'s armed options unchanged.
	capwire: {
		out: 'build-cap-wire',
		handler: './src/hooks.ws.grant.js',
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100,
			authorizeWireSubscribe: false
		}
	},

	// A configured tracing module with the wrong export shape. The build itself
	// succeeds, then importing the generated server runtime must fail loudly
	// instead of silently disabling tracing.
	badtracing: {
		out: 'build-bad-tracing',
		handler: null,
		tracing: './src/tracing.invalid.js',
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100
		}
	},

	// Linux external-respawner drill: a dedicated handler can wedge exactly one
	// clustered I/O worker on an authenticated test token. Its separate output
	// keeps the fault-injection hook out of every ordinary fixture build.
	respawner: {
		out: 'build-respawner',
		handler: './src/hooks.ws.respawner.js',
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 0
		}
	},

	// A message hook that crashes its own worker thread on an authenticated
	// test token: the throw is scheduled off the request context, so nothing
	// contains it and the worker's uncaught exception surfaces as the
	// primary's worker 'error' event - the condition the cluster
	// worker-error entry names. Its own output directory keeps the fault
	// injection out of every ordinary fixture build.
	workercrash: {
		out: 'build-worker-crash',
		handler: './src/hooks.ws.workercrash.js',
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100
		}
	},

	// The posture push-export ARMED, on the worker-crash handler. Both halves
	// are needed by the same suite: the export's owner under `workers` is what
	// is under test, and a worker exiting is what used to remove the live
	// socket out from under a reader. Its own output directory because a bound
	// export in every ordinary fixture build would have every suite racing for
	// one path.
	posture: {
		out: 'build-posture',
		handler: './src/hooks.ws.workercrash.js',
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100,
			postureExport: POSTURE_EXPORT_PATH
		}
	},

	// Fault-injection hooks for the hook-failure entries: an authenticate
	// that throws on an env-gated header, a resume that throws when the
	// gap-fill names a token-keyed topic, a message lane handing sendTo an
	// async filter, and open / drain / close hooks that fail for a connection
	// whose request id names a lifecycle lane. Its own output directory keeps
	// the fault lanes out of every ordinary fixture build.
	hookcrash: {
		out: 'build-hook-crash',
		handler: './src/hooks.ws.hookcrash.js',
		tracing: './src/tracing.hookcrash.js',
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100
		}
	},

	// The same hooks as `hookcrash`, with a prefixed environment and its own
	// module graph: its suite boots with proxy header settings, which the
	// runtime reads at module eval, and other suites need them absent.
	hookcrashproxy: {
		out: 'build-hook-crash-proxy',
		envPrefix: 'TEST_PROXY_',
		handler: './src/hooks.ws.hookcrash.js',
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100
		}
	},

	// Prefixed, same-origin and without an upgrade hook: the startup refusal for
	// a same-origin policy with no host pin is reachable, and names the prefixed
	// settings that would supply one.
	hookcrashpin: {
		out: 'build-hook-crash-pin',
		envPrefix: 'TEST_PIN_',
		handler: './src/hooks.ws.hookcrash.js',
		websocket: {
			allowedOrigins: 'same-origin',
			upgradeRateLimit: 100
		}
	},

	// The prefix of the variables uWebSockets.js reads itself.
	uwsprefix: {
		out: 'build-uws-prefix',
		envPrefix: 'UWS_',
		websocket: { allowedOrigins: '*', upgradeRateLimit: 100 }
	},

	// An `attribution` export whose behavior is selected per connection through
	// upgrade-header-derived userData: healthy ids, an unattributed default, an
	// invalid id, and a throwing resolver. The refusal (close 1008 before the
	// open hook) and the frozen accessor read are only observable against the
	// real runtime's open callback. Its own output directory keeps the export
	// out of every ordinary fixture build.
	attribution: {
		out: 'build-attribution',
		handler: './src/hooks.ws.attribution.js',
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100
		}
	},

	// Publish-egress ceilings ARMED against the real runtime, with the tenant
	// resolver and per-connection attribution the tenant scope keys on. The
	// window is long so a suite's refusal assertions cannot rotate out from
	// under it on a slow runner; the ceilings are small so a handful of real
	// publishes reach them. Its own output directory keeps the ceilings out of
	// every ordinary fixture build - an armed budget would refuse unrelated
	// suites' publish traffic.
	egress: {
		out: 'build-egress',
		handler: './src/hooks.ws.egress.js',
		websocket: {
			authorizeWireSubscribe: false,
			allowedOrigins: '*',
			upgradeRateLimit: 100,
			egress: {
				windowMs: 60000,
				topic: { messages: 3, deliveries: 4 },
				tenant: { messages: 2 }
			}
		}
	},

	egressexclusions: {
		out: 'build-egress-exclusions',
		handler: './src/hooks.ws.egress-exclusions.js',
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100,
			egress: {
				windowMs: 60000,
				topic: { deliveries: 5 }
			}
		}
	},

	// Strict wire authorization with an ordinary application subscribe hook.
	// The hook allows every topic, so only the server-grant half can refuse a
	// cross-tenant raw subscribe - the hybrid permissive-hook bypass.
	strictgrant: {
		out: 'build-strict-grant',
		handler: './src/hooks.ws.strict-grant.js',
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100,
			authorizeWireSubscribe: 'strict'
		}
	},

	reusedata: {
		out: 'build-reuse-data',
		handler: './src/hooks.ws.reuse-data.js',
		websocket: { authorizeWireSubscribe: false, allowedOrigins: '*', upgradeRateLimit: 100 }
	},

	// Handshake header injection: the handler echoes a client-supplied value
	// into a response header on the 101, using the duck-typed shape that skips
	// the helper's construction-time validation, so the runtime's own pre-write
	// check is what decides.
	crlf: {
		out: 'build-crlf',
		handler: './src/hooks.ws.crlf.js',
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100
		}
	},

	// A per-topic `subscribe` hook whose failure modes are selected by topic
	// name (throw / return-false), and NO `subscribeBatch` export - with one
	// present the runtime routes every subscribe through it and the per-topic
	// hook is unreachable from the wire. This is the build that can reach the
	// failure ADAPTER-ERR-SUBSCRIBE-HOOK documents through a real frame.
	subhook: {
		out: 'build-subhook',
		handler: './src/hooks.ws.subhook.js',
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100
		}
	},

	// A `subscribeBatch` hook whose failure modes are selected by a topic name
	// inside the batch: the hook throwing, the hook RESULT throwing on read,
	// and the hook returning an array where the contract says a topic-keyed
	// record. The batch-hook registry entries' claims are only reachable
	// against a build whose batch hook can actually fail these ways.
	subbatch: {
		out: 'build-subbatch',
		handler: './src/hooks.ws.subbatch.js',
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100
		}
	},

	// A `subscribeBatch` hook that PARKS on demand, so a revocation can be landed
	// inside the batch path's begin/settle window - the window the tombstone
	// exists for. See src/hooks.ws.park.js for why a real suspension is required.
	park: {
		out: 'build-park',
		handler: './src/hooks.ws.park.js',
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100
		}
	},

	// Every `subscribeBatch` invocation parks until released, so a suite can
	// hold MANY whole batch frames in authorization at once - the shape that
	// fills the per-connection pending-attempt budget. hooks.ws.park.js
	// deliberately refuses a second park; this handler deliberately collects
	// them.
	parkmany: {
		out: 'build-parkmany',
		handler: './src/hooks.ws.parkmany.js',
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100
		}
	},

	// Hold a wire authorization while server code grants or tracks membership.
	parkserverjoin: {
		out: 'build-parkserverjoin',
		handler: './src/hooks.ws.parkserverjoin.js',
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100
		}
	},

	// A parking `subscribe` hook that releases INTO a group join - so the
	// revoked attempt's own hook installs tracked membership inside the
	// begin/settle window, and the landing finds the topic held. The
	// provenance read (settleHeldSubscribe) is what must still honor the
	// revocation. See src/hooks.ws.parkjoin.js.
	parkjoin: {
		out: 'build-parkjoin',
		handler: './src/hooks.ws.parkjoin.js',
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100
		}
	},

	// A parking `subscribeBatch` PLUS a `resume` hook, so the recover lane is
	// open and its decision is observable. Separate from `park` because the
	// mere existence of a `resume` export opens that lane for every suite built
	// against the variant, which would change what `park` is testing.
	recover: {
		out: 'build-recover',
		handler: './src/hooks.ws.recover.js',
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100
		}
	},

	// An app-owned `subscribe` hook plus an echoing `resume` hook, with the
	// wire-subscribe gate at its default, so the standalone resume frame's
	// topic decision is observable in the posture most apps run.
	resumeauthz: {
		out: 'build-resume-authz',
		handler: './src/hooks.ws.resume-authz.js',
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100
		}
	},

	// No subscribe hook and the gate off: the open posture, where any valid topic
	// may be resumed, with the groups plugin's namespace registered.
	resumeopen: {
		out: 'build-resume-open',
		handler: './src/hooks.ws.resume-open.js',
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100
		}
	},

	latearm: {
		out: 'build-late-arm',
		handler: './src/hooks.ws.late-arm.js',
		websocket: { allowedOrigins: '*', upgradeRateLimit: 100 }
	},

	// A truthy non-function `subscribe` export with an echoing `resume` hook:
	// the standalone resume lane must treat any truthy `subscribe` export as
	// authorization in force rather than falling back to open access.
	resumebadsub: {
		out: 'build-resume-bad-sub',
		handler: './src/hooks.ws.resume-bad-subscribe.js',
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100
		}
	},

	// A replaying `resume` hook and a recorded close code, for the back/forward
	// cache suite: what a page restored from the cache is gap-filled with, and
	// how its pagehide close reads on the server. Its own output directory
	// because the resume export opens the recover lane for every suite built
	// against it.
	pagecache: {
		out: 'build-page-cache',
		handler: './src/hooks.ws.pagecache.js',
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100
		}
	},

	// A SUSPENDING `resume` hook plus a deliberately tiny `maxBackpressure`, so a
	// client that stops reading is past the limit within one gap-fill flush and
	// uWS answers those sends with the DROPPED sentinel. That is the only way to
	// reach the flush's close-and-report path against the real runtime: the
	// refusal cannot be scripted here, it has to be earned from a real socket.
	//
	// Its own output directory because both options change what every suite
	// built against them sees - the resume export opens the recover lane, and a
	// 4 KiB backpressure ceiling would make unrelated wire suites flaky.
	resumespill: {
		out: 'build-resume-spill',
		handler: './src/hooks.ws.resumespill.js',
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100,
			maxBackpressure: 4096
		}
	},

	// Wire-subscribe authorization ARMED, with the documented presence wiring on
	// top. Presence's subscribe hook is marked a side effect, so unlike an app's
	// own hook it does NOT stand the gate down - which is what makes the batch
	// path's hook ordering observable: a denied topic must not reach the hook,
	// because the hook joins a roster and opens an observer tap.
	batchleak: {
		out: 'build-batchleak',
		handler: './src/hooks.ws.batchleak.js',
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100,
			authorizeWireSubscribe: true
		}
	},

	// Also byte-identical to `default`, and for the same reason as `tls` below:
	// its own OUTPUT DIRECTORY, so its own module.
	//
	// The suites using this one boot with `ADDRESS_HEADER` set, which the runtime
	// reads at module eval. Sharing `default` with the suites that need it ABSENT
	// meant whichever ran first in a worker decided for both - silently, since a
	// suite testing per-address rate limiting against a server that ignores the
	// header still produces plausible-looking numbers. Two of them were made to
	// fail that way, and the reverse order passed while testing the wrong server,
	// which is the worse outcome.
	addrhdr: {
		out: 'build-addrhdr',
		handler: null,
		websocket: {
			allowedOrigins: 'same-origin',
			upgradeRateLimit: 100,
			// Keep the wire-level key-bound assertions inside one window even on
			// slow shared CI runners.
			upgradeRateLimitWindow: 60
		}
	},

	// Byte-identical to `default`, and that is the point: this variant exists for
	// its OUTPUT DIRECTORY, not for its options.
	//
	// TLS is configured through the ENVIRONMENT, which the runtime reads once at
	// module eval - and Node's ESM cache is keyed by module URL PER PROCESS,
	// while vitest reuses a worker process across test files. So a suite that
	// boots TLS in-process by importing `build/handler.js` leaves that module
	// evaluated as an SSLApp for every later suite in the same worker: they call
	// `startRealRuntime` with no SSL env, get the cached HTTPS runtime anyway,
	// and their `ws://` client dies with a bare `socket hang up`. That is a
	// failure that only reproduces under full parallelism and reads as a real
	// defect in the code under test.
	//
	// Module identity is the only isolation Node's cache respects, so the
	// in-process TLS suite gets its own. Its sibling `tls-watch` needs no variant
	// because it spawns a child process with a scrubbed env.
	tls: {
		out: 'build-tls',
		handler: null,
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100
		}
	},

	// Byte-identical to `default`, for the same reason as `tls`: its own
	// OUTPUT DIRECTORY, so its own module. The suite using this one boots
	// with the TLS environment pointing at a directory it deletes between
	// module eval and start() - a module state no other TLS suite's cached
	// import can be allowed to share.
	tlswatch: {
		out: 'build-tls-watch',
		handler: null,
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100
		}
	},

	// Byte-identical to `default`, for the same module-identity reason as
	// `tls` and `tlswatch`: the suite using this one boots in-process with
	// real TLS certificates and then breaks the on-disk pair to drive the
	// validation-refusal reload path.
	tlsskip: {
		out: 'build-tls-skip',
		handler: null,
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100
		}
	},

	// Module options written through SvelteKit aliases: `$lib`, a plain
	// alias and a `key/*` alias, through the Vite plugin and through the
	// adapter's esbuild fallback (no plugin in the Vite config).
	aliaslib: {
		out: 'build-alias-lib',
		handler: '$lib/server/ws-alias-lib.js',
		kitAlias: { wsalias: 'src/ws-alias', 'wswild/*': 'src/ws-wild/*' },
		websocket: { allowedOrigins: '*', metrics: 'wsalias/metrics.js' }
	},
	aliaswild: {
		out: 'build-alias-wild',
		handler: 'wswild/handler.js',
		kitAlias: { wsalias: 'src/ws-alias', 'wswild/*': 'src/ws-wild/*' },
		websocket: { allowedOrigins: '*', metrics: '$lib/server/metrics-alias-lib.js' }
	},
	aliaslibfallback: {
		out: 'build-alias-lib-fallback',
		vitePlugin: false,
		handler: '$lib/server/ws-alias-lib.js',
		kitAlias: { wsalias: 'src/ws-alias', 'wswild/*': 'src/ws-wild/*' },
		websocket: { allowedOrigins: '*', metrics: 'wswild/metrics.js' }
	},
	aliasplainfallback: {
		out: 'build-alias-plain-fallback',
		vitePlugin: false,
		handler: 'wsalias/handler.js',
		kitAlias: { wsalias: 'src/ws-alias', 'wswild/*': 'src/ws-wild/*' },
		websocket: { allowedOrigins: '*', metrics: '$lib/server/metrics-alias-lib.js' }
	},

	// Metrics registry wired, so counters that are otherwise no-ops become
	// observable over the /metrics route. Without this, a counter-based
	// assertion reads zero whether or not the code under test ever fired.
	metrics: {
		out: 'build-metrics',
		handler: null,
		websocket: {
			authorizeWireSubscribe: false,
			allowedOrigins: '*',
			upgradeRateLimit: 100,
			metrics: './src/metrics.js'
		}
	},

	// A registry whose gauges support remove(), in its own build so a child
	// process can boot it with a substituted memory wall.
	metricswall: {
		out: 'build-metrics-wall',
		handler: null,
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100,
			metrics: './src/metrics-removable.js'
		}
	},

	// Dotfile serving OPTED IN, so the exclusion default's opposite branch is a
	// real build rather than a re-wired unit: the option has to survive the
	// whole path - fixture config, adapter factory validation, placeholder
	// substitution, the index-time walk - before a dotfile response proves it.
	dotfiles: {
		out: 'build-dotfiles',
		handler: null,
		staticDotfiles: true,
		staticLastModified: true,
		staticHeaders: { ['__proto__']: 'kept', 'x-template-value': '*/', 'Transfer-Encoding': 'chunked' },
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100
		}
	},

	relaygeneration: {
		out: 'build-relay-generation',
		handler: './src/hooks.ws.relay-generation.js',
		websocket: { allowedOrigins: '*', upgradeRateLimit: 1000, stateHashIntervalMs: 50 }
	},

	// Cross-worker state-hash reporting armed on a tight interval, so a real
	// clustered runtime can prove the aggregate detector, the primary's
	// bounded detail collection, and the replicated diagnostic store - the
	// production wiring the pure divergence-diagnostics unit tests cannot
	// reach.
	divergence: {
		out: 'build-divergence',
		handler: null,
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100,
			stateHashIntervalMs: 50
		}
	},

	// A four-entry ceiling on the per-topic sequence registries, so eviction is
	// reachable against the REAL runtime.
	//
	// `maxTopicSeqEntries` is baked into the generated handler at build time and
	// defaults to a million topics, which no suite can fill. Without its own
	// build the ceiling could only ever be tested against a hand-written model
	// of the registries - and the defect this variant exists to catch was
	// exactly that: the model and the runtime agreed, while a publish lane wrote
	// one of the two real registries behind the bound's back.
	seqcap: {
		out: 'build-seq-cap',
		handler: null,
		websocket: {
			authorizeWireSubscribe: false,
			allowedOrigins: '*',
			upgradeRateLimit: 100,
			maxTopicSeqEntries: 4
		}
	},

	// Current `sv create` projects pass SvelteKit configuration directly to
	// `sveltekit(...)` in Vite config. This is deliberately the same runtime
	// posture as default but has its own output/module identity and exercises
	// that consolidated configuration path end to end.
	consolidated: {
		out: 'build-consolidated',
		configStyle: 'consolidated',
		handler: null,
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100
		}
	},

	// Two total workers with one compute worker leave exactly one socket-owning
	// I/O worker. This is the supported clustered topology for the adapter's
	// single-home game sequencer and provides the positive control for the
	// multi-I/O rejection test.
	gamehome: {
		out: 'build-gamehome',
		handler: null,
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100,
			workers: { compute: 1 }
		}
	},

	// A primary-thread init hook that can hold the primary inside its own boot
	// window, which is the only way a test can deliver a signal into it: with no
	// such hook configured the primary's remaining boot awaits are module imports
	// measured in microseconds. Its own output directory because the hook runs on
	// every boot of the build that carries it.
	slowprimary: {
		out: 'build-slow-primary',
		handler: null,
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100,
			primaryInit: './src/primary-init.js'
		}
	},

	// The DEFAULT waiting room end-to-end in a real browser: a tiny gate the
	// browser suite saturates over real sockets, the built-in holding page
	// with its inline poll script, and the admit endpoint - all at their
	// zero-config defaults, because the default page IS the surface under
	// test. Its rest, update, and failure states are browser-rendered
	// behavior no string-level test can observe.
	//
	// Not e2e-only any more: its live-connection ceiling is the one gate a
	// raw-socket suite can genuinely FILL, which is what the request-framing
	// ordering needs - a refusal written while the gate is shut keeps its
	// connection, so a framing answer has to come before it. Building it here
	// rather than lazily inside a worker keeps that build on the serial path
	// ahead of the workers instead of under the shared lock.
	waitingdefault: {
		out: 'build-waiting-default',
		handler: null,
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100,
			upgradeAdmission: {
				// The LIVE-connection ceiling, not the handshake gate: two held
				// sockets keep the gate genuinely full for the page under test.
				maxConnections: 2
			}
		}
	},

	addresscapacity: {
		out: 'build-address-capacity',
		handler: null,
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 0,
			upgradeAdmission: { maxConnections: 2, maxConnectionsPerIp: 1, firstMessageTimeoutMs: 1000 }
		}
	},

	// The opted-out fallback: the same tiny gate with waitingRoom: false, so
	// an HTML navigation at capacity receives the minimal accessible 503
	// document instead of the polling page.
	waitingoff: {
		out: 'build-waiting-off',
		e2eOnly: true,
		handler: null,
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100,
			upgradeAdmission: {
				maxConnections: 2,
				waitingRoom: false
			}
		}
	},

	noprecompress: { out: 'build-no-precompress', handler: null, precompress: false },
	switchnull: { out: 'build-switch-null', websocket: null, precompress: ' TRUE ' },
	switchempty: { out: 'build-switch-empty', websocket: '', precompress: null },
	switchzero: { out: 'build-switch-zero', websocket: 0, precompress: '' },
	switchon: { out: 'build-switch-on', websocket: ' On ', precompress: 0 },

	// Exercise static env exports and template substitution in one real fallback build.
	staticenvtemplate: {
		out: 'build-static-env-template',
		vitePlugin: false,
		handler: './src/hooks.ws.static-env-template.js',
		buildEnv: { class: 'reserved-fixture', EXAMPLE_BUILD_LABEL: 'fallback-ok' },
		websocket: {
			allowedOrigins: '*',
			upgradeAdmission: {
				maxConcurrent: 4,
				waitingRoom: { template: '<!doctype html><html lang="en" dir="ltr"><head><meta charset="utf-8"><title>Please wait</title><style>/* capacity */</style></head><body><main><h1>Please wait</h1><p role="status" aria-live="polite" aria-atomic="true">Waiting</p><form method="get"><button type="submit">Try again</button></form></main></body></html>' }
			}
		}
	},

	// A configured waitingRoom.renderer module path drives the whole
	// production pipeline: build-side validation, the isolated esbuild
	// renderer entry, the pick(default/renderWaitingRoom) selection, and the
	// bridge the runtime imports. Live-function renderer tests cannot reach
	// any of that - production refuses functions.
	waitingrenderer: {
		out: 'build-waiting-renderer',
		handler: null,
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100,
			upgradeAdmission: {
				maxConcurrent: 4,
				waitingRoom: { renderer: './src/waiting-room.renderer.js' }
			}
		}
	},

	closeinopen: {
		out: 'build-close-in-open',
		handler: './src/hooks.ws.close-in-open.js',
		websocket: { allowedOrigins: '*', upgradeRateLimit: 0 }
	},

	// Low maxBackpressure + short bounded closeDrainTimeoutMs so slow-reader
	// close-frame delivery (4429, 4403, 1013) and never-draining forced close
	// execute deterministically against the real uWS production runtime.
	closebackpressure: {
		out: 'build-close-backpressure',
		handler: './src/hooks.ws.close-backpressure.js',
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 100,
			maxBackpressure: 65536,
			closeDrainTimeoutMs: 400
		}
	},

	drain: {
		out: 'build-drain',
		handler: './src/hooks.ws.drain.js',
		websocket: { allowedOrigins: '*', compression: false }
	},

	// A cluster whose document is read over a WebSocket, with a message that ends
	// one worker by a fatal assertion.
	clustermetrics: {
		out: 'build-cluster-metrics',
		handler: './src/hooks.ws.cluster-metrics.js',
		websocket: { allowedOrigins: '*', upgradeRateLimit: 0 }
	},

	admissionmetrics: {
		out: 'build-admission-metrics',
		handler: './src/hooks.ws.runtime-metrics.js',
		websocket: {
			allowedOrigins: '*',
			upgradeRateLimit: 1000,
			upgradeAdmission: { maxConcurrent: 2, perTickBudget: 1 }
		}
	},

	// Every limit in front of a new connection at once, sampled fast enough to
	// watch the protection posture move.
	upgradedoor: {
		out: 'build-upgrade-door',
		handler: null,
		websocket: {
			allowedOrigins: 'same-origin',
			authorizeWireSubscribe: false,
			protection: 'auto',
			pressure: { sampleIntervalMs: 200 },
			upgradeAdmission: { maxConcurrent: 2, maxConnections: 4, maxConnectionsPerIp: 3 }
		}
	},

	// Deliberately omits `websocket.metrics`: the app registers its single
	// shared metrics registry at runtime inside `init({ platform })` via
	// `platform.setMetrics(registry)`, avoiding any standalone metrics chunk
	// while still counting 403 bad_origin, 429 ip_rate_limit, and 503 capacity
	// pre-hook upgrade refusals on the shared registry.
	runtimemetrics: {
		out: 'build-runtime-metrics',
		handler: './src/hooks.ws.runtime-metrics.js',
		websocket: {
			allowedOrigins: ['http://allowed.test'],
			upgradeRateLimit: 2,
			upgradeRateLimitWindow: 60,
			upgradeAdmission: {
				maxConcurrent: 1,
				maxConnections: 1,
				perTickBudget: 1,
				maxDeferred: 0
			}
		}
	}
};

// Isolate each test build's Kit internals. Ordinary dev and manual builds
// still use Kit's conventional generated directory.
export function fixtureKitOutDir(name) {
	return process.env.FIXTURE_TEST_BUILD === '1' ? `.svelte-kit-fixture/${name}` : '.svelte-kit';
}

/**
 * Output directory for a variant, relative to the fixture root.
 * @param {string} name
 * @returns {string}
 */
export function variantOut(name) {
	const variant = FIXTURE_VARIANTS[name];
	if (!variant) {
		throw new Error(`unknown fixture variant "${name}" (have: ${Object.keys(FIXTURE_VARIANTS).join(', ')})`);
	}
	return variant.out;
}
