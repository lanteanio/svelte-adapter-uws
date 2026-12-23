// - MIME types ------------------------------------------------------------------

export const mimes = {
	"3g2": "video/3gpp2", "3gp": "video/3gpp", "3gpp": "video/3gpp", "3mf": "model/3mf",
	"aac": "audio/aac", "apng": "image/apng", "atom": "application/atom+xml", "avif": "image/avif",
	"bin": "application/octet-stream", "bmp": "image/bmp",
	"cjs": "application/node", "conf": "text/plain; charset=utf-8", "css": "text/css; charset=utf-8", "csv": "text/csv; charset=utf-8",
	"eot": "application/vnd.ms-fontobject", "epub": "application/epub+zip",
	"geojson": "application/geo+json", "gif": "image/gif", "glb": "model/gltf-binary", "gltf": "model/gltf+json",
	"gpx": "application/gpx+xml", "gz": "application/gzip",
	"heic": "image/heic", "heif": "image/heif", "htm": "text/html; charset=utf-8", "html": "text/html; charset=utf-8",
	"ico": "image/x-icon", "ics": "text/calendar; charset=utf-8", "ini": "text/plain; charset=utf-8",
	"jar": "application/java-archive", "jp2": "image/jp2", "jpe": "image/jpeg", "jpeg": "image/jpeg", "jpg": "image/jpeg",
	"js": "text/javascript; charset=utf-8", "json": "application/json", "jsonld": "application/ld+json",
	"jxl": "image/jxl", "ktx2": "image/ktx2", "log": "text/plain; charset=utf-8",
	"m4a": "audio/mp4", "m4s": "video/iso.segment", "map": "application/json", "markdown": "text/markdown; charset=utf-8",
	"md": "text/markdown; charset=utf-8", "mid": "audio/midi", "midi": "audio/midi",
	"mjs": "text/javascript; charset=utf-8", "mov": "video/quicktime", "mp2": "audio/mpeg", "mp3": "audio/mpeg",
	"mp4": "video/mp4", "mp4v": "video/mp4", "mpd": "application/dash+xml", "mpe": "video/mpeg", "mpeg": "video/mpeg",
	"mpg": "video/mpeg", "mpg4": "video/mp4", "obj": "model/obj",
	"oga": "audio/ogg", "ogg": "audio/ogg", "ogv": "video/ogg", "opus": "audio/ogg",
	"otf": "font/otf",
	"pdf": "application/pdf", "png": "image/png", "qt": "video/quicktime",
	"rss": "application/rss+xml", "rtf": "text/rtf",
	"stl": "model/stl", "svg": "image/svg+xml", "svgz": "image/svg+xml",
	"text": "text/plain; charset=utf-8", "tif": "image/tiff", "tiff": "image/tiff", "toml": "application/toml",
	"ts": "video/mp2t", "tsv": "text/tab-separated-values; charset=utf-8", "ttc": "font/collection", "ttf": "font/ttf",
	"ttml": "application/ttml+xml", "txt": "text/plain; charset=utf-8",
	"vtt": "text/vtt; charset=utf-8",
	"wasm": "application/wasm", "wav": "audio/wav", "weba": "audio/webm",
	"webm": "video/webm", "webmanifest": "application/manifest+json", "webp": "image/webp", "wgsl": "text/wgsl; charset=utf-8",
	"woff": "font/woff", "woff2": "font/woff2",
	"xhtml": "application/xhtml+xml", "xml": "text/xml", "xsd": "application/xml",
	"xsl": "application/xml", "xslt": "application/xml",
	"yaml": "text/yaml; charset=utf-8", "yml": "text/yaml; charset=utf-8", "zip": "application/zip"
};

/**
 * @param {string} name
 * @returns {string}
 */
export function mimeLookup(name) {
	const idx = name.lastIndexOf('.');
	return mimes[idx !== -1 ? name.substring(idx + 1).toLowerCase() : ''] || 'application/octet-stream';
}
