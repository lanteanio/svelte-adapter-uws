import { EXAMPLE_BUILD_LABEL } from '$env/static/private';

export function authenticate() {
	return new Response(EXAMPLE_BUILD_LABEL);
}
