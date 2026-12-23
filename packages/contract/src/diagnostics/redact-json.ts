/** Where the content of a string or container ends and where to read on. */
interface JsonSpan {
	/** Whether it ends itself, not with the string around it or the text. */
	readonly closed: boolean;
	readonly contentEnd: number;
	readonly end: number;
}

type JsonEdit = {
	readonly start: number;
	readonly end: number;
	readonly rep: string;
};

type ObjFrame = {
	readonly kind: "obj";
	headerSens: boolean;
	readonly pending: JsonEdit[];
	readonly attach?: AttachTarget;
};

type ArrFrame = {
	readonly kind: "arr";
	elemCount: number;
	hdrTuple: boolean;
	tupleEdit?: JsonEdit;
	readonly attach?: AttachTarget;
};

type AttachTarget = {
	readonly start: number;
	readonly rep: string;
	readonly onClose: (edit: JsonEdit) => void;
};

type JsonFrame = ObjFrame | ArrFrame;

const isNumberStart = (ch: number): boolean =>
	ch === 45 || (ch >= 48 && ch <= 57);

/** Where the match of a sticky pattern at `start` ends. */
function skip(pattern: RegExp, input: string, start: number): number {
	pattern.lastIndex = start;
	return pattern.test(input) ? pattern.lastIndex : start;
}

const numberRest = /[-+.\deE]+/y;
const literal = /true|false|null/y;
const color = `${String.fromCharCode(27)}\\[[0-9;]{0,32}m`;
const space = new RegExp(`(?:[ \\t\\n\\r]+|${color})+`, "y");
const escapedSpace = new RegExp(`(?:[ \\t\\n\\r]+|\\\\[nrt]|${color})+`, "y");

const skipWs = (input: string, start: number, escaped: boolean): number =>
	skip(escaped ? escapedSpace : space, input, start);

const decodeJsonStr = (raw: string, escaped: boolean): string => {
	if (!raw.includes("\\")) return raw;
	let out = raw;
	try {
		out = JSON.parse(`"${raw}"`) as string;
		if (escaped && out.includes("\\")) {
			out = JSON.parse(`"${out}"`) as string;
		}
	} catch {}
	return out;
};

const skipJsonString = (
	input: string,
	openIdx: number,
	escaped: boolean,
): JsonSpan => {
	const valStart = openIdx + (escaped ? 2 : 1);
	let i = valStart;
	while (i < input.length) {
		const ch = input.charCodeAt(i);
		if (!escaped && ch === 92) {
			i += 2;
			continue;
		}
		if (ch === 34) {
			let bs = 0;
			while (escaped && i - bs > valStart && input[i - bs - 1] === "\\") {
				bs += 1;
			}
			if (!escaped || bs % 4 === 1) {
				return { closed: true, contentEnd: i - (bs % 4), end: i + 1 };
			}
			if (bs % 2 === 0) return { closed: false, contentEnd: i, end: i + 1 };
		}
		i += 1;
	}
	return { closed: false, contentEnd: input.length, end: input.length };
};

const skipJsonContainer = (
	input: string,
	openIdx: number,
	escaped: boolean,
): JsonSpan => {
	let depth = 1;
	let i = openIdx + 1;
	while (i < input.length) {
		const ch = input.charCodeAt(i);
		if (input.startsWith(escaped ? '\\"' : '"', i)) {
			const s = skipJsonString(input, i, escaped);
			if (!s.closed) return s;
			i = s.end;
			continue;
		}
		if (escaped && ch === 92) {
			i += 2;
			continue;
		}
		if (ch === 34) return { closed: false, contentEnd: i, end: i + 1 };
		i += 1;
		if (ch === 91 || ch === 123) {
			depth += 1;
		} else if (ch === 93 || ch === 125) {
			depth -= 1;
			if (depth === 0) return { closed: true, contentEnd: i, end: i };
		}
	}
	return { closed: false, contentEnd: input.length, end: input.length };
};

const applyEdits = (input: string, edits: JsonEdit[]): string => {
	if (edits.length === 0) return input;
	edits.sort((a, b) => a.start - b.start || b.end - a.end);
	let out = "";
	let cursor = 0;
	for (const e of edits) {
		if (e.start < cursor) continue;
		out += input.slice(cursor, e.start);
		out += e.rep;
		cursor = e.end;
	}
	return out + input.slice(cursor);
};

const findJsonSecrets = (
	input: string,
	escaped: boolean,
	isSensitiveKey: (key: string) => boolean,
	isSensitiveHeaderName: (name: string) => boolean,
): JsonEdit[] => {
	const len = input.length;
	const quote = escaped ? '\\"' : '"';
	const hidden = `${quote}[REDACTED]${quote}`;
	const edits: JsonEdit[] = [];
	const stack: JsonFrame[] = [];

	function closeFrame(frame: JsonFrame, endPos: number): void {
		if (
			frame.kind === "arr" &&
			frame.hdrTuple &&
			frame.elemCount === 2 &&
			frame.tupleEdit !== undefined
		) {
			edits.push(frame.tupleEdit);
		}
		const { attach } = frame;
		attach?.onClose({ start: attach.start, end: endPos, rep: attach.rep });
	}

	const flushStack = (endPos: number) => {
		for (const frame of stack.reverse()) {
			closeFrame(frame, endPos);
		}
		stack.length = 0;
	};

	const pushContainer = (isArr: boolean, attach?: AttachTarget) => {
		stack.push(
			isArr
				? { kind: "arr", elemCount: 0, hdrTuple: false, attach }
				: { kind: "obj", headerSens: false, pending: [], attach },
		);
	};

	/** Counts an element, which is hidden when it is the value of a header. */
	function countElement(arr: ArrFrame, edit?: JsonEdit): void {
		if (arr.elemCount === 1 && arr.hdrTuple) {
			arr.tupleEdit = edit;
		} else if (arr.elemCount > 1) {
			arr.hdrTuple = false;
		}
		arr.elemCount += 1;
	}

	const emitValueSpan = (
		valStart: number,
		target: JsonEdit[],
		failClosed: boolean,
	): number => {
		const first = input.charCodeAt(valStart);
		if (input.startsWith(quote, valStart)) {
			const vs = skipJsonString(input, valStart, escaped);
			if (vs.closed || failClosed) {
				target.push({
					start: valStart + quote.length,
					end: vs.contentEnd,
					rep: "[REDACTED]",
				});
			}
			if (!vs.closed) {
				flushStack(vs.contentEnd);
			}
			return vs.end;
		}
		if (first === 91 || first === 123) {
			const rep = first === 91 ? `[${hidden}]` : hidden;
			if (!failClosed) {
				pushContainer(first === 91, {
					start: valStart,
					rep,
					onClose: (e) => target.push(e),
				});
				return valStart + 1;
			}
			const c = skipJsonContainer(input, valStart, escaped);
			target.push({ start: valStart, end: c.contentEnd, rep });
			if (!c.closed) {
				flushStack(c.contentEnd);
			}
			return c.end;
		}
		if (isNumberStart(first)) {
			const numEnd = skip(numberRest, input, valStart);
			target.push({
				start: valStart,
				end: numEnd,
				rep: hidden,
			});
			return numEnd;
		}
		return valStart;
	};

	let i = 0;
	while (i < len) {
		const ch = input.charCodeAt(i);
		const top = stack[stack.length - 1];

		if (ch === 92) {
			let bs = 0;
			while (i + bs < len && input.charCodeAt(i + bs) === 92) bs += 1;
			if (
				!(escaped && bs === 1 && i + 1 < len && input.charCodeAt(i + 1) === 34)
			) {
				const next = input.charCodeAt(i + bs);
				i +=
					!escaped && bs % 2 === 1 && next === 34
						? bs + 1
						: escaped &&
								bs === 1 &&
								(next === 110 || next === 114 || next === 116)
							? 2
							: bs;
				continue;
			}
		} else if (escaped && ch === 34) {
			flushStack(i);
			i += 1;
			continue;
		}

		if (ch === 123 || ch === 91) {
			let attach: AttachTarget | undefined;
			if (top?.kind === "arr") {
				if (top.elemCount === 1 && top.hdrTuple) {
					const arr = top;
					attach = {
						start: i,
						rep: ch === 91 ? `[${hidden}]` : hidden,
						onClose: (e) => {
							arr.tupleEdit = e;
						},
					};
				}
				countElement(top);
			}
			pushContainer(ch === 91, attach);
			i += 1;
			continue;
		}

		if (ch === 125 || ch === 93) {
			if (
				top !== undefined &&
				((ch === 125 && top.kind === "obj") ||
					(ch === 93 && top.kind === "arr"))
			) {
				stack.pop();
				closeFrame(top, i + 1);
			}
			i += 1;
			continue;
		}

		if (input.startsWith(quote, i)) {
			const s = skipJsonString(input, i, escaped);
			const start = i + quote.length;
			const isHeaderValue =
				top?.kind === "arr" && top.elemCount === 1 && top.hdrTuple;
			if (!s.closed) {
				if (isHeaderValue) {
					edits.push({ start, end: s.contentEnd, rep: "[REDACTED]" });
				}
				flushStack(s.contentEnd);
				i = s.end;
				continue;
			}

			const after = skipWs(input, s.end, escaped);
			// No JSON string ends here, so this quote did not open one.
			if (
				after < len &&
				(top === undefined ? after === s.end : !isHeaderValue) &&
				!(escaped ? /[:,}\]"]/ : /[:,}\]]/).test(input.charAt(after))
			) {
				i = start;
				continue;
			}

			if (after < len && input.charCodeAt(after) === 58) {
				const key = decodeJsonStr(input.slice(start, s.contentEnd), escaped);
				const valStart = skipWs(input, after + 1, escaped);
				if (valStart >= len) break;

				const keyLower = key.toLowerCase();
				const inObj = top?.kind === "obj" ? top : undefined;
				i = valStart;
				if (
					isSensitiveKey(key) ||
					(inObj?.headerSens && keyLower === "value")
				) {
					i = emitValueSpan(valStart, edits, true);
				} else if (inObj !== undefined && keyLower === "value") {
					i = emitValueSpan(valStart, inObj.pending, false);
				} else if (
					inObj !== undefined &&
					keyLower === "name" &&
					input.startsWith(quote, valStart)
				) {
					const vs = skipJsonString(input, valStart, escaped);
					const name = input.slice(valStart + quote.length, vs.contentEnd);
					i = vs.end;
					if (!vs.closed) {
						flushStack(vs.contentEnd);
					} else if (isSensitiveHeaderName(decodeJsonStr(name, escaped))) {
						inObj.headerSens = true;
						edits.push(...inObj.pending);
						inObj.pending.length = 0;
					}
				}
				continue;
			}

			if (top?.kind === "arr") {
				const text = decodeJsonStr(input.slice(start, s.contentEnd), escaped);
				if (top.elemCount === 0 && isSensitiveHeaderName(text)) {
					top.hdrTuple = true;
				}
				countElement(top, { start, end: s.contentEnd, rep: "[REDACTED]" });
			}
			i = s.end;
			continue;
		}

		if (top?.kind === "arr") {
			const end = skip(isNumberStart(ch) ? numberRest : literal, input, i);
			if (end > i) {
				countElement(
					top,
					isNumberStart(ch) ? { start: i, end, rep: hidden } : undefined,
				);
				i = end;
				continue;
			}
		}

		i += 1;
	}

	flushStack(len);
	return edits;
};

/** The text without one level of JSON escapes, and where each character was. */
function unescapeJson(text: string): { text: string; at: number[] } {
	const at: number[] = [];
	let out = "";
	for (let i = 0; i < text.length; i += 1) {
		at.push(i);
		if (/^\\["\\]/.test(text.slice(i, i + 2))) i += 1;
		out += text[i];
	}
	at.push(text.length);
	return { text: out, at };
}

export const scrubJsonSensitiveValues = (
	input: string,
	isSensitiveKey: (key: string) => boolean,
	isSensitiveHeaderName: (name: string) => boolean,
): string => {
	if (!input.includes('"')) return input;
	function find(text: string, escaped: boolean): JsonEdit[] {
		return findJsonSecrets(
			text,
			escaped,
			isSensitiveKey,
			isSensitiveHeaderName,
		);
	}
	// JSON in a string in a string reads like JSON in a string once one level of
	// escapes is undone. Each level halves the backslashes.
	function findDeeper(text: string): JsonEdit[] {
		if (!text.includes('\\\\\\"')) return [];
		const inner = unescapeJson(text);
		return [...find(inner.text, true), ...findDeeper(inner.text)].map(
			({ start, end, rep }) => ({
				start: inner.at[start] ?? 0,
				end: inner.at[end] ?? 0,
				rep: rep.replace(/["\\]/g, "\\$&"),
			}),
		);
	}
	const plain = applyEdits(input, find(input, false));
	if (!plain.includes('\\"')) return plain;
	const scrubbed = applyEdits(plain, find(plain, true));
	return applyEdits(scrubbed, findDeeper(scrubbed));
};
