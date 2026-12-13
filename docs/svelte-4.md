# Svelte 4 support

[Package overview](../README.md) | [Public entry points](./entry-points.md)

The adapter works with Svelte 4 and Svelte 5. The Svelte 4 fixture
uses SvelteKit 2 and its own lockfile.

## Try the Svelte 4 fixture

| Profile | Svelte | SvelteKit | Vite plugin | Vite | Type checker | Node |
|---|---|---|---|---|---|---|
| Locked Svelte 4 | `4.2.20` | `2.70.4` | `3.1.2` | `5.4.21` | `4.7.7` | `22.23.4` |

Run the type/store, build, HTTP, and WebSocket checks in a clean clone of this repository.
The preflight runs before the first check so an unmet Node, platform or native
prerequisite stops here rather than inside a later build:

```bash
cd test/fixtures/svelte4
npm ci --install-links
npm exec -- svelte-adapter-uws-preflight
npm run check
npm run build
npm run smoke
```

## Receive page data

**Svelte 5**

```svelte
<script>
  import { crud } from 'svelte-adapter-uws/client';

  let { data } = $props();
  const todos = $derived(crud('todos', data.todos));
</script>
```

**Svelte 4**

```svelte
<script>
  import { crud } from 'svelte-adapter-uws/client';

  export let data;
  $: todos = crud('todos', data.todos);
</script>
```

When the load data changes, both examples seed a new store with the new
list. The `svelte/store` API is the same in both versions, including `on`,
`crud`, `lookup`, `latest`, `count`, `once`, `status` and `connect`.
