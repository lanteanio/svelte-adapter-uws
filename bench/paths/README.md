# Every path, side by side

[Benchmark index](../README.md) | [Performance](../../docs/performance.md)

What does one page, one message, one connection cost the server? This tool runs every path an app can take against several versions of `svelte-adapter-uws` and against `svelte-adapter-ws` and `svelte-adapter-bunserve`, and counts what the server process used for it: processor instructions, CPU time, system calls, bytes and memory. One SvelteKit app is installed and built for each of them from npm.

```sh
node bench/paths/run.mjs --server-cpus 2,10 --client-cpus 3-7,11-15 --bun ~/.bun/bin/bun
node bench/paths/constants.mjs
node bench/paths/table.mjs bench/paths/work/results.jsonl
```

It needs Linux, `perf`, a C compiler, `openssl` and the right to count system calls (root, or `kernel.perf_event_paranoid` at -1). Give the server both halves of one core of its own.

| Option | What it does |
| --- | --- |
| `--path "publish to"`, `--path connect` | Only the paths with this in the name, or of this group. Repeat it for more |
| `--arm uws --arm again` | Only some of the servers |
| `--rounds 3`, `--seconds 0.7` | How often, and how long one measurement takes |
| `--profile` | Also say who uses the time: the kernel, the library, the adapter, the app, the engine or the garbage collector |
| `--standing` | What a server costs that has nothing to do: start, memory, and memory for a connection, a subscription and a topic |
| `--arms file`, `--paths file`, `--app folder` | Other packages, other paths, another app. `arms.mjs` and `paths.mjs` say what such a file holds |

## How it measures

All servers of a path run at the same time on the same core, and the load goes to one of them after the other, then back in the opposite order. So a slow change of the machine hits all of them. The next round starts new processes in another order.

`again` is the same version as `uws` in another process. What differs between the two is noise, and a difference that is not larger says nothing.

Instructions, system calls and bytes are nearly the same on every machine, also on a busy one. Times and rates are not: for those the machine has to be idle.

Two more servers show how far down a path could go. `bare` is uWebSockets.js and SvelteKit without an adapter, `floor` a C program that copies the same bytes with one system call for each receiver and turn of the event loop. Both leave out everything that protects an app, so neither is a goal of its own.
