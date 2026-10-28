import { KIT3_MODULE_TOKEN } from '$app/env/private';

if (KIT3_MODULE_TOKEN !== 'fixture-secret') throw new Error('Instrumentation needs initialized environment');
const previous = globalThis.__kit3Instrumentation;
globalThis.__kit3Instrumentation = { count: (previous?.count ?? 0) + 1, token: KIT3_MODULE_TOKEN };
