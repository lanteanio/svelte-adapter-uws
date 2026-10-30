# Proxying a decoded fetch response

Node's built-in `fetch()` decodes gzip, deflate and Brotli response bodies while retaining the upstream `Content-Encoding` and `Content-Length` headers. When an endpoint forwards those decoded bytes, remove both headers from a copied `Headers` object. The adapter then frames the outgoing body and can negotiate its own compression. The adapter frames a body by the `Content-Length` its response declares, so a stale upstream length cuts the decoded body short and is reported as [`ADAPTER-ERR-SSR-LENGTH`](errors.md#adapter-err-ssr-length).

Set `REPORT_ORIGIN` to the trusted upstream origin, then use this endpoint as `src/routes/report/+server.js`. The upstream report in this example uses only identity, gzip, deflate or Brotli encoding. The client cannot choose the upstream destination.

```js
export async function GET({ request }) {
	const upstream = await fetch(new URL('/report', process.env.REPORT_ORIGIN), {
		signal: request.signal
	});
	const headers = new Headers(upstream.headers);
	headers.delete('content-encoding');
	headers.delete('content-length');
	return new Response(upstream.body, {
		status: upstream.status,
		statusText: upstream.statusText,
		headers
	});
}
```

Keep `Content-Encoding` when your application itself produces compressed bytes, for example with `gzipSync()`. The adapter preserves such a response. A `Response` does not expose whether its bytes came from a decoding fetch or from application compression, so the endpoint that owns the fetch makes this choice. Do not apply the recipe to an unknown content coding that fetch leaves encoded, or to a raw HTTP client that returns compressed bytes.

This example forwards the upstream status and headers, including cache directives and cookies. Choose which headers belong in your application's response before forwarding a different service's representation. The request's abort signal cancels the upstream fetch when the downstream request is aborted.
