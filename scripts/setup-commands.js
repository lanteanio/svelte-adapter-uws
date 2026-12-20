import MarkdownIt from 'markdown-it';

// The setup examples are one command per line, with optional shell comments.
export function setupCommand(line) {
	return line.trim().replace(/(^|[ \t]+)#.*$/, '').replace(/[ \t]+/g, ' ')
		.replace(/^npm run-script /, 'npm run ')
		.replace(/^npm exec svelte-adapter-uws-preflight$/, 'npm exec -- svelte-adapter-uws-preflight');
}

export function shellExamples(markdown) {
	return new MarkdownIt({ html: true }).parse(markdown, {})
		.filter(token => token.type === 'fence' && /^(bash|sh|shell)\b/.test(token.info.trim()))
		.map(token => token.content.split(/\r?\n/).map(setupCommand).filter(Boolean));
}
