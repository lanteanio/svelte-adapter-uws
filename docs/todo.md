# Full example: real-time todo list

[Package overview](../README.md) | [Public entry points](./entry-points.md)

Use the [WebSocket build and run steps](./websocket.md#step-4-publish-from-the-server) to start this example locally. Open `/todos` in two tabs. Changes in one appear in the other. When a load returns fresh data, `$derived` seeds a new store with that list.

**vite.config.ts**

```js
import adapter from "svelte-adapter-uws";
import { sveltekit } from "@sveltejs/kit/vite";
import uws from "svelte-adapter-uws/vite";

export default {
  plugins: [
    sveltekit({
      adapter: adapter({
        websocket: true,
      }),
    }),
    uws(),
  ],
};
```

**src/lib/server/db.js**

This in-memory example keeps string IDs so a form's hidden `id` field
can be used directly. Run one worker. Restarting it clears the list.

```js run
const todos = new Map();

export const db = {
  getTodos() {
    return [...todos.values()];
  },
  createTodo(text) {
    const todo = { id: crypto.randomUUID(), text, done: false };
    todos.set(todo.id, todo);
    return todo;
  },
  toggleTodo(id) {
    const todo = todos.get(id);
    if (!todo) return null;
    todo.done = !todo.done;
    return todo;
  },
  deleteTodo(id) {
    return todos.delete(id);
  }
};
```

**src/routes/todos/+page.server.js**

```js
import { db } from "#lib/server/db.js";

export async function load() {
  return { todos: await db.getTodos() };
}

export const actions = {
  create: async ({ request, platform }) => {
    const text = (await request.formData()).get("text");
    if (typeof text !== "string" || !text.trim()) return;
    const todo = await db.createTodo(text.trim());
    platform.topic("todos").created(todo);
  },

  toggle: async ({ request, platform }) => {
    const id = (await request.formData()).get("id");
    const todo = await db.toggleTodo(id);
    if (todo) platform.topic("todos").updated(todo);
  },

  delete: async ({ request, platform }) => {
    const id = (await request.formData()).get("id");
    if (await db.deleteTodo(id)) platform.topic("todos").deleted({ id });
  },
};
```

**src/routes/todos/+page.svelte**

```svelte
<script>
  import { crud, status } from 'svelte-adapter-uws/client';

  let { data } = $props();
  const todos = $derived(crud('todos', data.todos));
</script>

{#if $status === 'open'}
  <span>Live</span>
{/if}

<form method="POST" action="?/create">
  <input name="text" placeholder="New todo..." />
  <button>Add</button>
</form>

<ul>
  {#each $todos as todo (todo.id)}
    <li>
      <form method="POST" action="?/toggle">
        <input type="hidden" name="id" value={todo.id} />
        <button>{todo.done ? 'Undo' : 'Done'}</button>
      </form>
      <span class:done={todo.done}>{todo.text}</span>
      <form method="POST" action="?/delete">
        <input type="hidden" name="id" value={todo.id} />
        <button>Delete</button>
      </form>
    </li>
  {/each}
</ul>
```
