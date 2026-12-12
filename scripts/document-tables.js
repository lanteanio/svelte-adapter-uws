import MarkdownIt from 'markdown-it';

const markdown = new MarkdownIt();

/** Read data cells, ignoring column headings, prose and fenced examples. */
export function tableRows(document) {
	const rows = [];
	let row;
	for (const token of markdown.parse(document, {})) {
		if (token.type === 'tr_open') row = [];
		if (row && token.type === 'inline') row.push(token.content);
		if (token.type === 'tr_close') row = null;
		if (token.type === 'td_open' && row.length === 0) rows.push(row);
	}
	return rows;
}
