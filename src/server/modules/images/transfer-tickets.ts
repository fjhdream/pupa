import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { AttachmentMediaType } from "../../../../packages/contract/src/images.ts";
import { isSafeObjectKey } from "./object-keys.ts";

export const objectTransferPrefix = "/object-transfer";

const TransferTicket = z.discriminatedUnion("action", [
	z.object({
		action: z.literal("put"),
		objectKey: z.string().min(1),
		mediaType: AttachmentMediaType,
		bytes: z.number().int().positive(),
		expiresAtMs: z.number().int().positive(),
	}),
	z.object({
		action: z.literal("get"),
		objectKey: z.string().min(1),
		mediaType: AttachmentMediaType,
		name: z.string().min(1),
		expiresAtMs: z.number().int().positive(),
	}),
]);
export type TransferTicket = z.infer<typeof TransferTicket>;

function signatureOf(secret: Uint8Array, body: string): string {
	return createHmac("sha256", secret).update(body).digest("base64url");
}

export function signTransferTicket(
	secret: Uint8Array,
	ticket: TransferTicket,
): string {
	const body = Buffer.from(JSON.stringify(ticket), "utf8").toString(
		"base64url",
	);
	return `${body}.${signatureOf(secret, body)}`;
}

export function readTransferTicket(
	secret: Uint8Array,
	token: string,
	nowMs: number,
): TransferTicket | undefined {
	const dot = token.indexOf(".");
	if (dot <= 0 || dot !== token.lastIndexOf(".")) return undefined;
	const body = token.slice(0, dot);
	const given = Buffer.from(token.slice(dot + 1), "utf8");
	const expected = Buffer.from(signatureOf(secret, body), "utf8");
	if (
		given.byteLength !== expected.byteLength ||
		!timingSafeEqual(given, expected)
	) {
		return undefined;
	}
	try {
		const jsonText = Buffer.from(body, "base64url").toString("utf8");
		const parsed = TransferTicket.safeParse(JSON.parse(jsonText));
		return parsed.success &&
			parsed.data.expiresAtMs > nowMs &&
			isSafeObjectKey(parsed.data.objectKey)
			? parsed.data
			: undefined;
	} catch {
		return undefined;
	}
}
