// One marker of a quote or a list item, and the space before it.
const marker = /([ \t]*)(?:>|(?:[-+*]|\d{1,9}[.)])(?=[ \t]|$))/y;

/**
 * Whether the quotes and lists of a Markdown text may nest deeper than
 * `levels`. Parsers slow down and run out of stack on such text, so read and
 * show it as plain text. The count is never too low: a line opens one level per
 * marker, and two columns of space before a marker keep at most one level open.
 */
export function nestsTooDeep(text: string, levels = 100): boolean {
	return text.split(/\r\n?|\n/).some((line) => {
		let depth = 0;
		marker.lastIndex = 0;
		for (let found = marker.exec(line); found; found = marker.exec(line)) {
			const columns = (found[1] ?? "").replaceAll("\t", "    ").length;
			depth += 1 + Math.floor(columns / 2);
		}
		return depth > levels;
	});
}
