/**
 * Hides the value of a sensitive field that is not JSON, such as
 * { password: 'x' }, 'token' => "x" or DB_PASSWORD=x. The credential of an AWS
 * signature has its own rule. Text in double quotes is read on its own, without
 * its escapes, so that a value ends at a quote of its own level. JSON itself is
 * left to its own rule.
 */
export function createFieldScrubber(
	names: string,
	isSensitiveKey: (key: string) => boolean,
): (text: string) => string {
	const mark = String.raw`\\{0,7}["'\x60]`;
	const fieldOrString = new RegExp(
		[
			String.raw`(?<![\w-])(?=[\w-])(?<!SHA256\s+)([\w-]*(?:${names}))`,
			String.raw`(?!"\s*:\s*[^\s'\x60])["'\x60]?\s*(?:(?:=>|[:=])\s*(?=(?:\[\s*)?b?${mark})|=(?![=>])[ \t]*)`,
			String.raw`|(?<!\w)"(?![\w-]*(?:${names})"\s*(?:=|:\s*['\x60]))((?:\\[^\r\n]|[^"\\\r\n])*)("?)`,
		].join(""),
		"gi",
	);
	// A value may run over lines, up to a quote that ends a word there, or be
	// printed in parts, as 'x' + 'y'.
	const value = new RegExp(
		[
			String.raw`(b?(${mark}))(?!\2|,\s|\s+[}\]]|\s*$)(?:(?!\2)(?:\\[^\r\n]|[^\\\r\n]))+(\2|(?:(?!\2)(?:\\[^]|[^\\]))+\2(?![^\s,;)}\]]))?`,
			String.raw`(?: \+(?:\s|\\+n)+(${mark})(?:(?!\4)(?:\\[^\r\n]|[^\\\r\n]))*\4?)*`,
			String.raw`|(\[)(?=\s*b?${mark})(?:(["'\x60])(?:\\[^\r\n]|(?!\6)[^\\\r\n])*\6?|[^\]"'\x60])+`,
			String.raw`|(?!\[+REDACTED)(?:[^\s"'\x60&;,#]|[,#](?=\S))+`,
		].join(""),
		"iy",
	);
	function scrub(text: string): string {
		let shown = "";
		let copied = 0;
		function matchAt(pattern: RegExp, at: number) {
			pattern.lastIndex = at;
			return pattern.exec(text);
		}
		function show(start: number, hidden: string, end: number) {
			shown += text.slice(copied, start) + hidden;
			copied = end;
		}
		let found = matchAt(fieldOrString, 0);
		while (found !== null) {
			const [all, name, body = "", bodyEnd] = found;
			let end = found.index + all.length;
			if (name === undefined) {
				const safe = scrubString(body);
				if (safe !== body) show(found.index, `"${safe}${bodyEnd}`, end);
			} else if (isSensitiveKey(name)) {
				const secret = matchAt(value, end);
				if (secret !== null) {
					const [hidden, open = "", quote = "", rest, , bracket = ""] = secret;
					const close = rest === undefined ? "" : quote;
					const start = end;
					end += hidden.length;
					show(start, `${open}${bracket}[REDACTED]${close}`, end);
				}
			}
			found = matchAt(fieldOrString, end);
		}
		return shown + text.slice(copied);
	}
	function scrubString(body: string): string {
		if (!/[:=]/.test(body)) return body;
		let inner: string;
		try {
			inner = JSON.parse(`"${body}"`) as string;
		} catch {
			return scrub(body);
		}
		const safe = scrub(inner);
		return safe === inner ? body : JSON.stringify(safe).slice(1, -1);
	}
	return scrub;
}
