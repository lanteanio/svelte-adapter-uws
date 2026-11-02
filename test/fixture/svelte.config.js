import adapter from 'svelte-adapter-uws';

export default {
	kit: {
		adapter: adapter({
			staticHeaders: {
				['__proto__']: 'kept',
				'x-robots-tag': 'noindex, nofollow, noimageindex',
				'strict-transport-security': 'max-age=63072000; includeSubDomains',
				'content-security-policy': "default-src 'self'",
				'x-frame-options': 'DENY',
				'referrer-policy': 'strict-origin-when-cross-origin',
				'permissions-policy': 'camera=(), microphone=()'
			},
			websocket: {
				allowedOrigins: '*',
				upgradeRateLimit: 100
			}
		})
	}
};
