// The esbuild fallback builds these pages without the Vite plugin. Hooks
// can also run while prerendering, before a request platform exists.
export function handle({ event, resolve }) {
	event.locals.requestId = event.platform?.requestId;
	return resolve(event);
}
