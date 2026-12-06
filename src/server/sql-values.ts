import { z } from "zod";
export const SqlBoolean = z
	.union([z.boolean(), z.literal(0), z.literal(1)])
	.transform(Boolean);

export const parseJson = (text: string): unknown => JSON.parse(text);

export const safeParseJson = (text: string): unknown => {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
};

export const IdRow = z.object({ id: z.string() });
