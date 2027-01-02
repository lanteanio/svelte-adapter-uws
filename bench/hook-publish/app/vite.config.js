import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

const name = process.env.ADAPTER ?? 'svelte-adapter-uws';
const { default: websocket } = await import(name + '/vite');

export default defineConfig({ plugins: [sveltekit(), websocket()] });
