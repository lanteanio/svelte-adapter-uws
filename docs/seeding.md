# Seeding initial state

[Package overview](../README.md) | [Public entry points](./entry-points.md)

When a client connects, there's a window between the WebSocket opening and the client's topic subscriptions being processed. Any `platform.publish()` calls that happen during `open` will be missed by the connecting client, because it hasn't subscribed to those topics yet.

This matters most with `count()`. If your `open` hook does `platform.topic('online').set(total)`, the connecting client won't see it - the `set` event is broadcast before the client's `subscribe` message arrives.

The fix is to use the `subscribe` hook instead of (or alongside) `open` to send the current value directly to the subscribing client:

```js run
// src/hooks.ws.js
let online = 0;

export function open(ws, { platform }) {
  online++;
  platform.topic("online").set(online); // broadcasts to already-subscribed clients
}

export function subscribe(ws, topic, { platform }) {
  // The topics clients may read. Refuse the others.
  if (topic !== "online") return false;
  // Send a new subscriber the current count
  platform.send(ws, "online", "set", online);
}

export function close(ws, { platform }) {
  online--;
  platform.topic("online").set(online);
}
```

```svelte
<!-- src/routes/+page.svelte -->
<script>
  import { count } from 'svelte-adapter-uws/client';

  const online = count('online');
</script>

<p>{$online} online</p>
```

The `subscribe` hook runs when the client asks for the topic. `platform.send()` sends only to that one client, so it gets the current value without waiting for the next broadcast.

The hook decides about every topic a client asks for, and returning nothing admits. Without the first line, everybody could read every topic.

This same pattern works for any topic where new subscribers need to see the current state. For a CRUD list, you could send the full dataset in `subscribe`:

```js
// src/hooks.ws.js
export async function subscribe(ws, topic, { platform }) {
  if (topic !== "todos") return false;
  const todos = await db.getTodos();
  for (const todo of todos) {
    platform.send(ws, "todos", "created", todo);
  }
}
```

```svelte
<script>
  import { crud } from 'svelte-adapter-uws/client';

  // No need for load() data - the subscribe hook seeds the list
  const todos = crud('todos');
</script>

{#each $todos as todo (todo.id)}
  <p>{todo.text}</p>
{/each}
```
