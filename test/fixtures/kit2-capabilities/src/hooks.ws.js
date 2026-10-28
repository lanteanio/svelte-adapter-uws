import { capabilities } from '$lib/capabilities.js';
export function message(ws) { ws.send(JSON.stringify(capabilities())); }
