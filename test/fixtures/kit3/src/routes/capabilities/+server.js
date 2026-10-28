import { capabilities } from '../../capabilities.js';
export function GET() { return Response.json(capabilities()); }
