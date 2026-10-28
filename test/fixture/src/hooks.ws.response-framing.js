import { headerResponse } from './response-headers.js';
export function authenticate({ headers, cookies }) {
	if (headers['x-framing-policy'] === 'nominated') cookies.set('retained', 'visible', { path: '/' });
	return headerResponse(headers['x-framing-upstream'], headers['x-framing-policy']);
}
export function admin(request) { return headerResponse(request.headers.get('x-framing-upstream'), request.headers.get('x-framing-policy')); }
