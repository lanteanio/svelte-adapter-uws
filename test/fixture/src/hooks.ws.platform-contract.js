import { PLATFORM_CONTRACT } from 'svelte-adapter-uws/platform-contract';
import { platformContractHooks } from './platform-contract-hooks.js';

// The built server and Vite dev serve the production platform.
const hooks = platformContractHooks(PLATFORM_CONTRACT);
export const init = hooks.init;
export const open = hooks.open;
export const message = hooks.message;
export const close = hooks.close;
