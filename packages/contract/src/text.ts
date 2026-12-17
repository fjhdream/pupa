import type { z } from "zod";

export function noNul<T extends z.ZodType<string>>(schema: T) {
	return schema.refine(
		(value) => !value.includes("\0"),
		"cannot contain a NUL character",
	);
}
