import { createHash } from "node:crypto";
import type { signedS3Fetch } from "./s3-signing.ts";

type S3Request = Parameters<typeof signedS3Fetch>[0];

export interface BucketRule {
	readonly name: "lifecycle" | "CORS";
	readonly query: "lifecycle" | "cors";
	readonly document: "LifecycleConfiguration" | "CORSConfiguration";
	readonly element: "Rule" | "CORSRule";
	readonly id: string;
	readonly xml: string;
}

function escapeXml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&apos;");
}

export function stagingExpiryRule(days: number): BucketRule {
	const id = "pupa-expire-uncommitted-staging";
	return {
		name: "lifecycle",
		query: "lifecycle",
		document: "LifecycleConfiguration",
		element: "Rule",
		id,
		xml: [
			"<Rule>",
			`<ID>${id}</ID>`,
			"<Filter><Prefix>staging/</Prefix></Filter>",
			"<Status>Enabled</Status>",
			`<Expiration><Days>${days}</Days></Expiration>`,
			"</Rule>",
		].join(""),
	};
}

export function directTransferRule(
	allowedOrigins: readonly string[] = [],
): BucketRule {
	const id = "pupa-direct-object-transfer";
	const origins = allowedOrigins.length > 0 ? allowedOrigins : ["*"];
	return {
		name: "CORS",
		query: "cors",
		document: "CORSConfiguration",
		element: "CORSRule",
		id,
		xml: [
			"<CORSRule>",
			`<ID>${id}</ID>`,
			...origins.map(
				(origin) => `<AllowedOrigin>${escapeXml(origin)}</AllowedOrigin>`,
			),
			"<AllowedMethod>PUT</AllowedMethod>",
			"<AllowedMethod>GET</AllowedMethod>",
			"<AllowedMethod>HEAD</AllowedMethod>",
			"<AllowedHeader>*</AllowedHeader>",
			"<ExposeHeader>ETag</ExposeHeader>",
			"<ExposeHeader>Content-Length</ExposeHeader>",
			"<ExposeHeader>Content-Range</ExposeHeader>",
			"<MaxAgeSeconds>3600</MaxAgeSeconds>",
			"</CORSRule>",
		].join(""),
	};
}

function ruleIdOf(ruleXml: string): string | undefined {
	return /<ID>([\s\S]*?)<\/ID>/.exec(ruleXml)?.[1]?.trim();
}

function compactXml(xml: string): string {
	return xml.replace(/\s+/g, "");
}

// Adds a rule to a bucket that others may use too: their rules stay.
export async function installBucketRule(
	send: (
		request: Pick<S3Request, "method" | "query" | "headers" | "body">,
	) => Promise<Response>,
	bucket: string,
	{ name, query, document, element, id, xml }: BucketRule,
): Promise<void> {
	const current = await send({ method: "GET", query: [[query, ""]] });
	let attributes = "";
	let rules: string[] = [];
	if (current.ok) {
		const text = await current.text();
		attributes = new RegExp(`<${document}([^>]*)>`).exec(text)?.[1] ?? "";
		rules =
			text.match(
				new RegExp(`<${element}\\b[^>]*>[\\s\\S]*?</${element}>`, "g"),
			) ?? [];
	} else {
		await current.body?.cancel();
		if (current.status !== 404) {
			throw new Error(
				`Failed to read S3 ${name} rules on bucket ${bucket} (HTTP ${current.status}).`,
			);
		}
	}
	if (
		rules.some(
			(rule) => ruleIdOf(rule) === id && compactXml(rule) === compactXml(xml),
		)
	) {
		return;
	}
	const body = [
		'<?xml version="1.0" encoding="UTF-8"?>',
		`<${document}${attributes}>`,
		...rules.filter((rule) => ruleIdOf(rule) !== id),
		xml,
		`</${document}>`,
	].join("");
	const saved = await send({
		method: "PUT",
		query: [[query, ""]],
		headers: {
			"content-type": "application/xml",
			"content-md5": createHash("md5").update(body, "utf8").digest("base64"),
		},
		body,
	});
	await saved.body?.cancel();
	if (!saved.ok) {
		throw new Error(
			`Failed to configure S3 ${name} rule on bucket ${bucket} (HTTP ${saved.status}).`,
		);
	}
}
