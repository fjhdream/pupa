import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect } from "node:util";
import { redactValue, scrubText } from "./redact.ts";

const secret = "hunter2SECRETvalue";

function json(value: unknown): string {
	return JSON.stringify(value);
}

function encoded(text: string, times: number): string {
	return times === 0 ? text : encodeURIComponent(encoded(text, times - 1));
}

function checkAll(rows: ReadonlyArray<readonly [string, string]>) {
	for (const [input, scrubbed] of rows) {
		assert.equal(scrubText(input), scrubbed);
	}
}

test("a secret in JSON is found however deep the JSON is quoted or nested", () => {
	for (const value of [{ cookie: secret }, { name: "cookie", value: secret }]) {
		let quoted = json(value);
		for (let level = 0; level < 5; level += 1) {
			const scrubbed = scrubText(quoted);
			assert.ok(!scrubbed.includes(secret), `quoted ${level} times`);
			let read: unknown = scrubbed;
			for (let i = 0; i <= level; i += 1) {
				read = JSON.parse(String(read));
			}
			assert.deepEqual(Object.values(read as object).at(-1), "[REDACTED]");
			quoted = json(quoted);
		}
		const deep = "[".repeat(200) + json(value) + "]".repeat(200);
		assert.ok(!scrubText(deep).includes(secret));
	}
	assert.ok(
		!scrubText(
			json(json({ a: json({ cookie: secret }) })).slice(0, -4),
		).includes(secret),
	);
});

test("a stray quote or a color code before JSON does not hide its secrets", () => {
	const body = json({ password: secret });
	const reset = "\u001b[0m";
	for (const text of [
		`display [5" screen] ${body}`,
		`[5" and 6" screens ${body}`,
		`\u001b[31m5" ${body}`,
		`{"cookie"${reset}:${reset} ${reset}"${secret}"${reset}}`,
		`["cookie", "${secret}" cut`,
	]) {
		assert.ok(!scrubText(text).includes(secret), text);
	}
});

test("a key counts as sensitive however long and escaped it is", () => {
	const key = `${"a".repeat(600)}_c\\u006fokie`;
	assert.ok(!scrubText(`{"${key}":"${secret}"}`).includes(secret));
});

test("a header is found inside a line, a quoted argument and a JSON string", () => {
	checkAll([
		[
			`curl -H 'X-Api-Key: ${secret}' https://x.test`,
			"curl -H 'X-Api-Key: [REDACTED]' https://x.test",
		],
		[
			`curl -H "Cookie: sid=${secret}" https://x.test`,
			'curl -H "Cookie: [REDACTED]" https://x.test',
		],
		[`sent X-Api-Key: ${secret}; retrying`, "sent X-Api-Key: [REDACTED]"],
		[
			json({ raw: `GET /\r\nCookie: a="${secret}"; b=1\r\nHost: x.test` }),
			json({ raw: "GET /\r\nCookie: [REDACTED]\r\nHost: x.test" }),
		],
	]);
});

test("a header or a key in one JSON string leaves the next strings alone", () => {
	const hidden = "[REDACTED]";
	const password = `a'${secret}"${secret}`;
	for (const [note, scrubbed] of [
		["'Cookie: hello", `'Cookie: ${hidden}`],
		["Cookie: hello\\", `Cookie: ${hidden}`],
		["see Cookie: hello", `see Cookie: ${hidden}`],
		["Basic auth, Authorization: Basic abc=", null],
		["-----BEGIN PRIVATE KEY-----\nNote: hello", "[REDACTED_PRIVATE_KEY]"],
	] as const) {
		const read = JSON.parse(scrubText(json({ note, password, after: "ok" })));
		assert.equal(read.password, hidden, note);
		assert.equal(read.after, "ok", note);
		if (scrubbed !== null) {
			assert.equal(read.note, scrubbed);
		}
	}
});

test("a header value may hold quotes", () => {
	checkAll([
		[`sent Cookie: a="${secret}"; b=${secret}`, "sent Cookie: [REDACTED]"],
		[
			`curl -H 'Cookie: a="${secret}"; b=${secret}' https://x.test`,
			"curl -H 'Cookie: [REDACTED]' https://x.test",
		],
		[
			json(json({ raw: `GET /\r\nCookie: a="${secret}"\r\nHost: x.test` })),
			json(json({ raw: "GET /\r\nCookie: [REDACTED]\r\nHost: x.test" })),
		],
	]);
});

test("a URL loses its secret under every usual name and place", () => {
	checkAll([
		[`https://x.test/?pass=${secret}`, "https://x.test/?pass=[REDACTED]"],
		[
			`https://x.test/#access_token=${secret}&a=1`,
			"https://x.test/#access_token=[REDACTED]&a=1",
		],
		[
			"https://x.test/?bypass=1&passage=2",
			"https://x.test/?bypass=1&passage=2",
		],
		[
			`x ${encoded(`?token=${secret}`, 3)} y`,
			"x [REDACTED_URL_ENCODED_SECRET] y",
		],
		[
			`x ${encoded(`?token=${secret}`, 5)} y`,
			"x [REDACTED_URL_ENCODED_SECRET] y",
		],
	]);
});

test("a tailnet address ends at the punctuation after it", () => {
	checkAll([
		["via 100.64.1.5. Next", "via <tailnet-redacted>. Next"],
		["via 100.64.1.5...", "via <tailnet-redacted>..."],
		["version 100.64.1.5.6", "version 100.64.1.5.6"],
		["fd7a:115c:a1e0:1:2:3:4:5: refused", "<tailnet-redacted>: refused"],
	]);
});

test("text cut at the size limit does not end in half a secret", () => {
	const long = `Authorization: Bearer ${"b".repeat(16_300)}\n`;
	const start = `${long}${" ".repeat(16_384 - long.length - 22)}postgres://ada:hunter2`;
	assert.equal(start.length, 16_384);
	const scrubbed = scrubText(`${start}@db/x ${"y ".repeat(12_000)}`);
	assert.ok(!scrubbed.includes("hunter2"));
	assert.match(scrubbed, /^Authorization: \[REDACTED\]/);
});

test("the note about cut text counts what is missing", () => {
	const scrubbed = scrubText("y ".repeat(100), {
		identityMode: "strict",
		maxStringChars: 128,
	});
	const missing = scrubbed.match(/TRUNCATED (\d+) chars/)?.[1];
	const kept = scrubbed.replace(/\.\.\.\[.*\]\.\.\./, "").length;
	assert.equal(Number(missing), 200 - kept);
});

test("the longest listed secret goes first", () => {
	const extraLiteralSecrets = ["hunter2", "hunter2-long"];
	assert.equal(
		scrubText("pw hunter2-long, hunter2", {
			identityMode: "strict",
			extraLiteralSecrets,
		}),
		"pw [REDACTED_SECRET], [REDACTED_SECRET]",
	);
});

test("an encrypted private key goes whole, whatever its size", () => {
	const lines = Array.from({ length: 200 }, () => "KEYBODY".padEnd(64, "A"));
	const key = [
		"-----BEGIN RSA PRIVATE KEY-----",
		"Proc-Type: 4,ENCRYPTED",
		"DEK-Info: AES-256-CBC,ABCDEF",
		"",
		...lines,
		"-----END RSA PRIVATE KEY-----",
	].join("\n");
	checkAll([
		[`a ${key} b`, "a [REDACTED_PRIVATE_KEY] b"],
		[json({ a: key }), json({ a: "[REDACTED_PRIVATE_KEY]" })],
	]);
	assert.ok(!scrubText(key.slice(0, -40)).includes("KEYBODY"));
});

test("a secret in base64 is found beside the word REDACTED", () => {
	const token = btoa("pmt_abcdefgh123");
	assert.equal(scrubText(`v ${token}REDACTED`), "v [REDACTED_BASE64_SECRET]");
	assert.equal(scrubText("v REDACTED_PRIVATE_KEY"), "v REDACTED_PRIVATE_KEY");
});

test("a signature spread over lines is hidden", () => {
	const signature = "1234567890abcdef";
	assert.equal(
		scrubText(
			`AWS4-HMAC-SHA256\nCredential=x,\n  SignedHeaders=host,\n  Signature=${signature}`,
		),
		"AWS4-HMAC-SHA256 [REDACTED]",
	);
});

test("the keys of an object are scrubbed like the keys of a map", () => {
	const entries = [
		["pmt_abcdefgh123456", 1],
		["ada@example.com", 2],
		["plain", 3],
	] as const;
	const expected = {
		"[REDACTED_TOKEN]": 1,
		"<email-redacted>@example.com": 2,
		plain: 3,
	};
	assert.deepEqual(redactValue(Object.fromEntries(entries)), expected);
	assert.deepEqual(redactValue(new Map<string, number>(entries)), expected);
});

test("a pair whose first item cannot be read does not stop the redaction", () => {
	const pair: unknown[] = ["x", 1];
	Object.defineProperty(pair, 0, {
		get() {
			throw new Error("unreadable");
		},
	});
	assert.deepEqual(redactValue({ pair }), { pair: ["[UnreadableItem]", 1] });
});

test("a large set is read only as far as it is shown", () => {
	let read = 0;
	class Counted extends Set<number> {
		override *[Symbol.iterator]() {
			for (const item of super.values()) {
				read += 1;
				yield item;
			}
			return undefined;
		}
	}
	const large = new Counted(Array.from({ length: 1000 }, (_, i) => i));
	const shown = redactValue(large) as unknown[];
	assert.equal(shown.at(-1), "[TRUNCATED 872 items]");
	assert.equal(read, 129);
});

test("text without a secret stays as it is", () => {
	for (const text of [
		json({ list: ["a", 1, true, null, { b: "c" }], s: 'say "hi" now' }),
		json({ body: json({ note: json({ size: '5"' }) }) }),
		"100% of 50%25 done, see https://x.test/a?b=1#c",
		'5" and 6" screens, "quoted" text',
	]) {
		assert.equal(scrubText(text), text);
	}
});

test("a printed object hides its sensitive values and keeps the rest", () => {
	for (const shape of [
		{ user: "ana", password: secret, port: 5432 },
		{ user: "ana", auth: { dbPassword: secret }, hasToken: "kept" },
		{ headers: { "x-api-key": secret, age: "1" } },
		{ first: "a".repeat(80), privateKey: secret, last: "b".repeat(80) },
		new Map([["client_secret", secret]]),
	]) {
		const text = inspect(shape);
		const shown = text.replace(secret, "[REDACTED]");
		assert.equal(scrubText(text), shown);
		assert.equal(scrubText(json({ text })), json({ text: shown }));
	}
	checkAll([
		[
			`{ 'set-cookie': [ '${secret}', "it's ]${secret}" ], age: '1' }`,
			"{ 'set-cookie': [[REDACTED]], age: '1' }",
		],
		[
			`{'user': 'ana', 'password': '${secret}', 'token': b'${secret}'}`,
			"{'user': 'ana', 'password': '[REDACTED]', 'token': b'[REDACTED]'}",
		],
		[`{ password: '${secret}`, "{ password: '[REDACTED]"],
		[
			`{"user" => "ana", "client_secret" => "${secret}", "age" => 1}`,
			'{"user" => "ana", "client_secret" => "[REDACTED]", "age" => 1}',
		],
		[
			`{"it's": 1, "password": 'a "${secret}"', "ok": "kept"}`,
			`{"it's": 1, "password": '[REDACTED]', "ok": "kept"}`,
		],
	]);
});

test("a long value that is printed in parts is hidden with all its parts", () => {
	const line = `${secret} it's a "part" ${"x".repeat(60)}\n`;
	for (const value of [line + line, `it's\n${line}`, `\n${line}end`]) {
		const text = inspect({ user: "ana", password: value, port: 5432 });
		const shown = scrubText(text);
		assert.match(text, / \+\n/);
		assert.match(
			shown,
			/^\{\n {2}user: 'ana',\n {2}password: (["'`])\[REDACTED\]\1,\n {2}port: 5432\n\}$/,
		);
		assert.equal(scrubText(json({ text })), json({ text: shown }));
		const cut = json({ text }).slice('{"text":"'.length);
		assert.doesNotMatch(scrubText(cut), /SECRET|xxx/);
	}
});

test("an assignment hides its sensitive value and keeps the rest", () => {
	checkAll([
		[`DB_PASSWORD=${secret} node x`, "DB_PASSWORD=[REDACTED] node x"],
		[`API_KEY=a#${secret} # note`, "API_KEY=[REDACTED] # note"],
		[`export API_KEY="${secret} x" y`, 'export API_KEY="[REDACTED]" y'],
		[
			`password = '${secret}'\nuser = 'ana'`,
			"password = '[REDACTED]'\nuser = 'ana'",
		],
		[
			`Server=db;Password=${secret},x;Port=1`,
			"Server=db;Password=[REDACTED];Port=1",
		],
		[
			json({ a: `TOKEN="${secret}"`, b: 1 }),
			json({ a: 'TOKEN="[REDACTED]"', b: 1 }),
		],
		[
			`run --password="a b!" --client-secret="a ${secret}" C:\\dir "x"`,
			'run --password="[REDACTED]" --client-secret="[REDACTED]" C:\\dir "x"',
		],
		[
			`export API_KEY='first\n\n${secret}' next`,
			"export API_KEY='[REDACTED]' next",
		],
		[
			`password: '${secret}\nit's 'kept'\nand kept`,
			"password: '[REDACTED]\nit's 'kept'\nand kept",
		],
		[
			`"C:\\dir" "D:\\dir password='${secret}'"`,
			`"C:\\dir" "D:\\dir password='[REDACTED]'"`,
		],
	]);
});

test("a sensitive field in the value of a similar name is hidden", () => {
	checkAll([
		[`hasToken: "password='a ${secret}'"`, `hasToken: "password='[REDACTED]'"`],
		[`maxTokens=password='a ${secret}' x`, "maxTokens=password='[REDACTED]' x"],
		[
			`tokenCount: [ "password='a ${secret}'" ]`,
			`tokenCount: [ "password='[REDACTED]'" ]`,
		],
	]);
});

test("an Anthropic key that ends in a hyphen is redacted raw and percent-encoded", () => {
	const raw = "sk-ant-Aa0---AA0Aa-----";
	const encoded = Array.from(new TextEncoder().encode(raw), (byte) => {
		return `%${byte.toString(16).padStart(2, "0")}`;
	}).join("");
	assert.equal(scrubText(`at ${raw} , done`), "at [REDACTED_API_KEY] , done");
	assert.equal(
		scrubText(`at ${encoded} , done`),
		"at [REDACTED_URL_ENCODED_SECRET] , done",
	);
});

test("text that only looks like a sensitive field stays as it was", () => {
	for (const text of [
		"Unexpected token '}' in JSON",
		"password: must have 8 characters",
		"token => run(token), token === 'kept'",
		"PASSWORD=\nUSER=ana",
		"{ password: '', token: null, secret: undefined }",
		"{ note: 'Enter password:', user: 'ana' }",
		"bypass='kept' maxTokens: '8' secretary: 'Ana'",
		json({ note: "Enter password:", count: 5, next: "kept" }),
		`"Enter password": 'kept' "password" 'kept'`,
		json(json({ note: "password=", next: "kept" })),
	]) {
		assert.equal(scrubText(text), text);
	}
});
