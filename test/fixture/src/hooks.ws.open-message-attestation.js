import { registerIngress } from 'svelte-adapter-uws/plugins/smooth';

const KIND = 'test.smooth.command:1';
const policies = new WeakMap();
const lanes = new WeakMap();

function dispatch(ws, ctx, policy) {
	ctx.platform.send(ws, 'probe', 'attestation-dispatch', {
		policy,
		cursor: ctx.msg?.type === 'cursor',
		nonEnvelope: ctx.msg === undefined
	});
}
function configuredMessage(ws, ctx) { dispatch(ws, ctx, 'configured'); }
function opaqueMessage(ws, ctx) { dispatch(ws, ctx, 'opaque'); }
policies.set(configuredMessage, 'configured');

function bindOpen(ws, ctx) {
	lanes.set(ws, {
		platform: ctx.platform,
		policy: policies.get(ctx.message) ?? null
	});
}

function delegatedOpen(ws, ctx) {
	return bindOpen(ws, ctx);
}

export function open(ws, ctx) {
	const result = delegatedOpen(ws, ctx);
	message = opaqueMessage;
	return result;
}

export let message = configuredMessage;

registerIngress(KIND, {
	decode: (payload) => payload.byteLength,
	route(ws, _target, _value, platform, _seq, sendControl) {
		const lane = lanes.get(ws);
		const policy = lane?.platform === platform ? lane.policy : null;
		sendControl(ws, JSON.stringify(policy === null
			? { type: 'attestation-refused' }
			: { type: 'attestation-accepted', policy }));
	}
});
