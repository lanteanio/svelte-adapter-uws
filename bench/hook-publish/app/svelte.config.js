// One app for every adapter of the family and every version of it.
const { default: adapter } = await import(process.env.ADAPTER ?? 'svelte-adapter-uws');

export default {
	kit: {
		// All connections come from one address.
		adapter: adapter({ websocket: { allowedOrigins: '*', upgradeRateLimit: 0 } })
	}
};
