export class InvalidStoredTextError extends Error {
	override readonly name = "InvalidStoredTextError";

	constructor() {
		super("This text cannot contain a NUL character.");
	}
}

function hasNul(value: unknown): boolean {
	if (typeof value === "string") return value.includes("\0");
	if (Array.isArray(value)) return value.some(hasNul);
	return false;
}

export function assertStoredText(params: readonly unknown[]) {
	if (params.some(hasNul)) throw new InvalidStoredTextError();
}

export function isInvalidStoredText(error: unknown): boolean {
	if (error instanceof InvalidStoredTextError) return true;
	if (typeof error !== "object" || error === null || !("code" in error)) {
		return false;
	}
	return error.code === "22021";
}
