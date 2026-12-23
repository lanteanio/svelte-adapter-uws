<script>
	import { browser } from '$app/environment';
	import { cursor, move } from 'svelte-adapter-uws/plugins/cursor/client';

	let canvas = $state();
	let feedSize = $state(0);
	let mounted = $state(false);

	// `?keep` renders one canvas that a test takes out of the document and puts back.
	let place = $state();
	$effect(() => {
		if (!place) return;
		const kept = document.createElement('canvas');
		kept.id = 'kept-canvas';
		kept.style.cssText = 'width: 400px; height: 300px; display: block';
		let teardown;
		window.__kept = {
			remove() {
				teardown?.();
				kept.remove();
			},
			putBack(topic) {
				place.append(kept);
				teardown = cursor(topic, { canvas: kept }).mount();
			}
		};
		window.__kept.putBack('e2e-kept');
		mounted = true;
		return () => window.__kept.remove();
	});

	$effect(() => {
		if (!canvas) return;
		const handle = cursor('e2e-board', { canvas, mainThreadFeed: { rate: 20 } });
		const unsub = handle.feed.subscribe((m) => {
			feedSize = m.size;
			window.__cursorFeed = [...m.entries()];
		});
		const teardown = handle.mount();
		mounted = true;
		return () => {
			unsub();
			teardown();
		};
	});
</script>

<h1>cursor canvas</h1>
<p id="mounted">{mounted}</p>
<p id="feed-size">{feedSize}</p>
{#if browser && location.search === '?keep'}
	<div bind:this={place}></div>
{:else}
<canvas
	bind:this={canvas}
	id="cursor-canvas"
	style="width: 400px; height: 300px; border: 1px solid #888"
	width="400"
	height="300"
	onpointermove={(e) => move('e2e-board', { x: e.offsetX, y: e.offsetY })}
></canvas>
{/if}
