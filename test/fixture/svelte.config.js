import adapter from 'svelte-adapter-uws';

export default {
	kit: {
		adapter: adapter({
			staticHeaders: {
				'Transfer-Encoding': 'chunked',
				'Content-Length': '1',
				'Date': 'ignored',
				['__proto__']: 'kept',
				'x-template-value': '*/',
				'x-robots-tag': 'noindex, nofollow, noimageindex',
				'strict-transport-security': 'max-age=63072000; includeSubDomains',
				'content-security-policy': "frame-ancestors 'none'",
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
