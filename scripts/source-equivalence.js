import ts from 'typescript';

// Generated JS and declaration files are package entry points. Compare their
// parsed code, preserving literal values and statement boundaries, while
// allowing comments, indentation and line endings to change independently.
export function equivalentSource(fileName, actual, expected) {
	const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });
	function print(text) {
		const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest);
		if (source.parseDiagnostics.length) throw new Error('Invalid source in ' + fileName);
		return printer.printFile(source);
	}
	return print(actual) === print(expected);
}
