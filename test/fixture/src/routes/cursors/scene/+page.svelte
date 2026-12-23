<script>
	import { cursor, move } from 'svelte-adapter-uws/plugins/cursor/client';

	let canvas = $state();
	// z points up. The camera looks at the origin from 500 units away, turned
	// by `angle` around z.
	let angle = 0;

	function project({ x, y, z = 0 }) {
		const right = Math.cos(angle) * x + Math.sin(angle) * y;
		const depth = 500 - Math.sin(angle) * x + Math.cos(angle) * y;
		return depth > 0 ? { x: 200 + (300 * right) / depth, y: 150 - (300 * z) / depth } : null;
	}

	$effect(() => {
		angle = Number(new URLSearchParams(location.search).get('angle') ?? 0);
		const handle = cursor('e2e-scene', { canvas, project, smooth: true });
		window.__point = (position) => move('e2e-scene', position);
		window.__turn = (to) => { angle = to; };
		return handle.mount();
	});
</script>

<canvas bind:this={canvas} id="scene" style="width: 400px; height: 300px" width="400" height="300"></canvas>
