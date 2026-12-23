type JsonSpanEnd =
	| {
			readonly kind: "closed";
			readonly end: number;
			readonly keepStart: number;
	  }
	| { readonly kind: "outer"; readonly end: number }
	| { readonly kind: "eof" };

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

const quotedRedacted = (escaped: boolean): string =>
	escaped ? '\\"[REDACTED]\\"' : '"[REDACTED]"';

const containerRedacted = (isArr: boolean, escaped: boolean): string =>
	isArr
		? escaped
			? '[\\"[REDACTED]\\"]'
			: '["[REDACTED]"]'
		: quotedRedacted(escaped);

const isNumberStart = (ch: number): boolean =>
	ch === 45 || (ch >= 48 && ch <= 57);

const scanNumberEnd = (input: string, start: number): number => {
	let i = start + 1;
	while (i < input.length) {
		const c = input.charCodeAt(i);
		if (
			(c >= 48 && c <= 57) ||
			c === 46 ||
			c === 101 ||
			c === 69 ||
			c === 43 ||
			c === 45
		) {
			i += 1;
		} else {
			break;
		}
	}
	return i;
};

const ansiColor = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]{0,32}m`, "y");

const skipWs = (input: string, start: number, escaped: boolean): number => {
	let i = start;
	while (i < input.length) {
		const ch = input.charCodeAt(i);
		if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
			i += 1;
			continue;
		}
		if (escaped && ch === 92 && i + 1 < input.length) {
			const n = input.charCodeAt(i + 1);
			if (n === 110 || n === 114 || n === 116) {
				i += 2;
				continue;
			}
		}
		ansiColor.lastIndex = i;
		if (ch === 27 && ansiColor.test(input)) {
			i = ansiColor.lastIndex;
			continue;
		}
		break;
	}
	return i;
};

const isStrOpen = (input: string, idx: number, escaped: boolean): boolean =>
	escaped
		? input.charCodeAt(idx) === 92 &&
			idx + 1 < input.length &&
			input.charCodeAt(idx + 1) === 34
		: input.charCodeAt(idx) === 34;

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

const skipJsonStringEnd = (
	input: string,
	openIdx: number,
	escaped: boolean,
): JsonSpanEnd => {
	if (!escaped) {
		let i = openIdx + 1;
		while (i < input.length) {
			const ch = input.charCodeAt(i);
			if (ch === 92) {
				i += 2;
				continue;
			}
			if (ch === 34) return { kind: "closed", end: i + 1, keepStart: i };
			i += 1;
		}
		return { kind: "eof" };
	}
	const valStart = openIdx + 2;
	let i = valStart;
	while (i < input.length) {
		if (input.charCodeAt(i) === 34) {
			let bs = 0;
			for (let j = i - 1; j >= valStart && input.charCodeAt(j) === 92; j -= 1) {
				bs += 1;
			}
			if (bs % 2 === 0) return { kind: "outer", end: i };
			if (bs % 4 === 1) {
				return { kind: "closed", end: i + 1, keepStart: i - 1 };
			}
		}
		i += 1;
	}
	return { kind: "eof" };
};

const skipJsonContainerEnd = (
	input: string,
	openIdx: number,
	escaped: boolean,
):
	| { readonly kind: "closed"; readonly end: number }
	| { readonly kind: "outer"; readonly end: number }
	| { readonly kind: "eof" } => {
	let depth = 1;
	let i = openIdx + 1;
	while (i < input.length) {
		const ch = input.charCodeAt(i);
		if (!escaped) {
			if (ch === 34) {
				const s = skipJsonStringEnd(input, i, false);
				if (s.kind === "eof") return { kind: "eof" };
				i = s.end;
				continue;
			}
		} else {
			if (ch === 92 && i + 1 < input.length && input.charCodeAt(i + 1) === 34) {
				const s = skipJsonStringEnd(input, i, true);
				if (s.kind !== "closed") return s;
				i = s.end;
				continue;
			}
			if (ch === 92) {
				i += 2;
				continue;
			}
			if (ch === 34) return { kind: "outer", end: i };
		}
		if (ch === 91 || ch === 123) {
			depth += 1;
		} else if (ch === 93 || ch === 125) {
			depth -= 1;
			if (depth === 0) return { kind: "closed", end: i + 1 };
		}
		i += 1;
	}
	return { kind: "eof" };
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
	const qLen = escaped ? 2 : 1;
	const edits: JsonEdit[] = [];
	const stack: JsonFrame[] = [];

	const flushStack = (endPos: number) => {
		for (let k = stack.length - 1; k >= 0; k -= 1) {
			const f = stack[k];
			if (f === undefined) continue;
			if (
				f.kind === "arr" &&
				f.hdrTuple &&
				f.elemCount === 2 &&
				f.tupleEdit !== undefined
			) {
				edits.push(f.tupleEdit);
			}
			f.attach?.onClose({
				start: f.attach.start,
				end: endPos,
				rep: f.attach.rep,
			});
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

	const emitValueSpan = (
		valStart: number,
		target: JsonEdit[],
		failClosed: boolean,
	): number => {
		const first = input.charCodeAt(valStart);
		if (isStrOpen(input, valStart, escaped)) {
			const vs = skipJsonStringEnd(input, valStart, escaped);
			if (vs.kind === "closed") {
				target.push({
					start: valStart + qLen,
					end: vs.keepStart,
					rep: "[REDACTED]",
				});
				return vs.end;
			}
			if (failClosed) {
				target.push({
					start: valStart + qLen,
					end: vs.kind === "outer" ? vs.end : len,
					rep: "[REDACTED]",
				});
			}
			if (vs.kind === "outer") {
				flushStack(vs.end);
				return vs.end + 1;
			}
			return len;
		}
		if (first === 91 || first === 123) {
			const rep = containerRedacted(first === 91, escaped);
			if (!failClosed) {
				pushContainer(first === 91, {
					start: valStart,
					rep,
					onClose: (e) => target.push(e),
				});
				return valStart + 1;
			}
			const c = skipJsonContainerEnd(input, valStart, escaped);
			target.push({
				start: valStart,
				end: c.kind === "eof" ? len : c.end,
				rep,
			});
			if (c.kind === "closed") return c.end;
			if (c.kind === "outer") {
				flushStack(c.end);
				return c.end + 1;
			}
			return len;
		}
		if (isNumberStart(first)) {
			const numEnd = scanNumberEnd(input, valStart);
			target.push({
				start: valStart,
				end: numEnd,
				rep: quotedRedacted(escaped),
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
						rep: containerRedacted(ch === 91, escaped),
						onClose: (e) => {
							arr.tupleEdit = e;
						},
					};
				}
				top.elemCount += 1;
				if (top.elemCount > 2) top.hdrTuple = false;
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
				if (
					top.kind === "arr" &&
					top.hdrTuple &&
					top.elemCount === 2 &&
					top.tupleEdit !== undefined
				) {
					edits.push(top.tupleEdit);
				}
				top.attach?.onClose({
					start: top.attach.start,
					end: i + 1,
					rep: top.attach.rep,
				});
			}
			i += 1;
			continue;
		}

		if (isStrOpen(input, i, escaped)) {
			const s = skipJsonStringEnd(input, i, escaped);
			const bodyStart = i + qLen;
			if (s.kind !== "closed") {
				if (top?.kind === "arr" && top.elemCount === 1 && top.hdrTuple) {
					edits.push({
						start: bodyStart,
						end: s.kind === "outer" ? s.end : len,
						rep: "[REDACTED]",
					});
				}
				if (s.kind === "outer") {
					flushStack(s.end);
					i = s.end + 1;
					continue;
				}
				break;
			}

			const after = skipWs(input, s.end, escaped);
			const isHeaderValue =
				top?.kind === "arr" && top.elemCount === 1 && top.hdrTuple;
			if (
				after < len &&
				(top === undefined ? after === s.end : !isHeaderValue)
			) {
				const nc = input.charCodeAt(after);
				const endsJson = escaped && nc === 34;
				// No JSON string ends here, so this quote did not open one.
				if (nc !== 58 && nc !== 44 && nc !== 125 && nc !== 93 && !endsJson) {
					i += qLen;
					continue;
				}
			}

			if (after < len && input.charCodeAt(after) === 58) {
				const key = decodeJsonStr(input.slice(bodyStart, s.keepStart), escaped);
				const valStart = skipWs(input, after + 1, escaped);
				if (valStart >= len) break;

				const keyLower = key.toLowerCase();
				const inObj = top?.kind === "obj" ? top : undefined;
				if (
					isSensitiveKey(key) ||
					(inObj?.headerSens && keyLower === "value")
				) {
					i = emitValueSpan(valStart, edits, true);
					continue;
				}
				if (inObj !== undefined && keyLower === "name") {
					if (isStrOpen(input, valStart, escaped)) {
						const vs = skipJsonStringEnd(input, valStart, escaped);
						if (vs.kind === "closed") {
							if (
								isSensitiveHeaderName(
									decodeJsonStr(
										input.slice(valStart + qLen, vs.keepStart),
										escaped,
									),
								)
							) {
								inObj.headerSens = true;
								edits.push(...inObj.pending);
								inObj.pending.length = 0;
							}
							i = vs.end;
							continue;
						}
						if (vs.kind === "outer") {
							flushStack(vs.end);
							i = vs.end + 1;
							continue;
						}
						break;
					}
					i = valStart;
					continue;
				}
				if (inObj !== undefined && keyLower === "value") {
					i = emitValueSpan(valStart, inObj.pending, false);
					continue;
				}
				i = valStart;
				continue;
			}

			if (top?.kind === "arr") {
				const rawVal = decodeJsonStr(
					input.slice(bodyStart, s.keepStart),
					escaped,
				);
				if (top.elemCount === 0 && isSensitiveHeaderName(rawVal)) {
					top.hdrTuple = true;
				} else if (top.elemCount === 1 && top.hdrTuple) {
					top.tupleEdit = {
						start: bodyStart,
						end: s.keepStart,
						rep: "[REDACTED]",
					};
				} else if (top.elemCount >= 2) {
					top.hdrTuple = false;
				}
				top.elemCount += 1;
			}
			i = s.end;
			continue;
		}

		if (top?.kind === "arr") {
			if (isNumberStart(ch)) {
				const numEnd = scanNumberEnd(input, i);
				if (top.elemCount === 1 && top.hdrTuple) {
					top.tupleEdit = {
						start: i,
						end: numEnd,
						rep: quotedRedacted(escaped),
					};
				} else if (top.elemCount >= 2) {
					top.hdrTuple = false;
				}
				top.elemCount += 1;
				i = numEnd;
				continue;
			}
			if (
				(ch === 116 && input.startsWith("true", i)) ||
				(ch === 102 && input.startsWith("false", i)) ||
				(ch === 110 && input.startsWith("null", i))
			) {
				top.elemCount += 1;
				if (top.elemCount > 2) top.hdrTuple = false;
				i += ch === 102 ? 5 : 4;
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
