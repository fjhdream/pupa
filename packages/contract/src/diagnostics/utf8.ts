const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });

export const formatTextUtf8Bytes = (text: string): number =>
	textEncoder.encode(text).byteLength;

const sliceUtf8Boundary = (bytes: Uint8Array, limit: number): string => {
	let end = Math.min(bytes.byteLength, limit);
	while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
	return textDecoder.decode(bytes.subarray(0, end));
};

export const truncateUtf8 = (
	text: string,
	maxBytes: number,
	suffix = "",
): string => {
	const limit = Math.max(0, Math.floor(maxBytes));
	const bytes = textEncoder.encode(text);
	if (bytes.byteLength <= limit) return text;
	if (suffix === "") return sliceUtf8Boundary(bytes, limit);
	const sBytes = textEncoder.encode(suffix);
	if (sBytes.byteLength >= limit) return sliceUtf8Boundary(sBytes, limit);
	return sliceUtf8Boundary(bytes, limit - sBytes.byteLength) + suffix;
};
