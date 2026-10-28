import { KIT3_MODULE_TOKEN } from '$app/env/private';
import { state } from './shared.js';

if (KIT3_MODULE_TOKEN !== 'fixture-secret') throw new Error('Extra entries need initialized environment');
state.entries.push('release');
if (!state.releaseEntry) throw new Error('Extra entries loaded out of order');
state.releaseEntry();
