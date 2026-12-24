/** Undoes one level of JSON escapes, as far as a cut or odd text allows. */
function unescapeString(body: string): string {
	try {
		return JSON.parse(`"${body}"`) as string;
	} catch {
		return body.replace(/\\(["\\])/g, "$1");
	}
}

/**
 * Hides the value of a sensitive field that is not JSON, such as
 * { password: 'x' }, 'token' => "x" or DB_PASSWORD=x. The credential of an AWS
 * signature has its own rule. Text in double quotes is read on its own, without
 * its escapes, so that a value ends at a quote of its own level.
 */
export function createFieldScrubber(
	names: string,
	isSensitiveKey: (key: string) => boolean,
): (text: string) => string {
	const fieldOrString = new RegExp(
		[
			String.raw`(?<![\w-])(?=[\w-])(?<!SHA256\s+)([\w-]*(?:${names}))`,
			String.raw`(['\x60]?\s*(?:(?:=>|[:=])\s*(?=(?:\[\s*)?b?\\{0,7}["'\x60])|=(?![=>])[ \t]*))`,
			String.raw`(?:(b?(\\{0,7}["'\x60]))(?!\4|,\s|\s+[}\]]|\s*$)(?:(?!\4)(?:\\[^\r\n]|[^\\\r\n]))+`,
			String.raw`|(\[)(?=\s*b?\\{0,7}["'\x60])(?:(["'\x60])(?:\\[^\r\n]|(?!\6)[^\\\r\n])*\6?|[^\]"'\x60])+`,
			String.raw`|(?!\[+REDACTED)(?:[^\s"'\x60&;,#]|,(?=\S))+)`,
			String.raw`|(?<!\w)"((?:\\[^\r\n]|[^"\\\r\n])*)("?)`,
		].join(""),
		"gi",
	);
	function scrub(text: string): string {
		return text.replace(
			fieldOrString,
			(
				found: string,
				name: string | undefined,
				is: string,
				quote = "",
				_mark,
				bracket = "",
				_itemMark,
				body = "",
				end = "",
			) => {
				if (name !== undefined) {
					return isSensitiveKey(name)
						? `${name}${is}${quote}${bracket}[REDACTED]`
						: found;
				}
				if (!/[:=]/.test(body)) return found;
				const inner = unescapeString(body);
				const shown = scrub(inner);
				return shown === inner
					? found
					: JSON.stringify(shown).slice(0, -1) + end;
			},
		);
	}
	return scrub;
}
