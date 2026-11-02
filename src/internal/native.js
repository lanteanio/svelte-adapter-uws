import { createRequire } from 'node:module';
import { verifyNativeIntegrity } from '../native-integrity.js';

const verified = verifyNativeIntegrity();
const native = createRequire(import.meta.url)(verified.entry);

export default native;
