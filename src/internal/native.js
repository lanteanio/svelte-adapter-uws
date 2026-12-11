import { createRequire } from 'node:module';
import { resolveNativePayload } from '../native-integrity.js';

const verified = resolveNativePayload();
const native = createRequire(import.meta.url)(verified.entry);

export default native;
