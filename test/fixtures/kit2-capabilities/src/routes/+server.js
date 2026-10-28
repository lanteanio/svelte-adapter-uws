import { capabilities } from '$lib/capabilities.js';
export function GET() { return Response.json(capabilities()); }
