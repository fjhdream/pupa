import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { z } from "zod";
import {
	chatWithBothAgents,
	connectTo,
	createDeliveryHere,
	expectSignedInHere,
	networkAddress,
	noNetworkAddress,
	readyButton,
	sharedOnlyRequests,
	statusFromPage,
	statusUnderHost,
} from "./this-computer.ts";

// Cookies on 127.0.0.1 are shared across ports, so the scripted project's
// signed-in Ana would otherwise come along to these servers.
test.use({ storageState: { cookies: [], origins: [] } });

const harness = fileURLToPath(new URL("./local-main.ts", import.meta.url));
const localMain = fileURLToPath(
	new URL("../src/local/main.ts", import.meta.url),
);

// A shell with no settings for a shared server.
const ownEnvironment = (extra: Record<string, string> = {}) => ({
	...Object.fromEntries(
		Object.entries(process.env).filter(
			([name]) =>
				name !== "PORT" && name !== "DATABASE_URL" && !name.startsWith("PUPA_"),
		),
	),
	...extra,
});

type Started = {
	child: ChildProcess;
	output: () => string;
	line: (matches: (line: string) => boolean) => Promise<string>;
};

const start = (script: string, env: NodeJS.ProcessEnv): Started => {
	const child = spawn(process.execPath, [script], {
		cwd: tmpdir(),
		env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	let output = "";
	const lines: string[] = [];
	const waiting = new Set<() => void>();
	for (const stream of [child.stdout, child.stderr]) {
		createInterface({ input: stream }).on("line", (line) => {
			output += `${line}\n`;
			lines.push(line);
			for (const check of waiting) check();
		});
	}
	// close, not exit, so the output is whole.
	const closed = once(child, "close");
	return {
		child,
		output: () => output,
		line: (matches) =>
			new Promise((resolve, reject) => {
				const check = () => {
					const found = lines.find(matches);
					if (found === undefined) return;
					waiting.delete(check);
					resolve(found);
				};
				waiting.add(check);
				check();
				void closed.then(() =>
					reject(new Error(`It exited before printing the line:\n${output}`)),
				);
			}),
	};
};

const stop = async ({ child }: Started) => {
	if (child.exitCode !== null || child.signalCode !== null) return;
	const closed = once(child, "close");
	child.kill("SIGTERM");
	expect(await closed).toEqual([0, null]);
};

const freePort = () =>
	new Promise<number>((resolve, reject) => {
		const probe = createServer();
		probe.once("error", reject);
		probe.listen(0, "127.0.0.1", () => {
			const address = probe.address();
			probe.close(() =>
				typeof address === "object" && address !== null
					? resolve(address.port)
					: reject(new Error("No free port.")),
			);
		});
	});

const Printed = z.object({
	url: z.string(),
	entryUrl: z.string(),
	dataDir: z.string(),
});

let pupa: Started;
let local: z.infer<typeof Printed>;

test.beforeAll(async () => {
	pupa = start(harness, ownEnvironment());
	const printed = Printed.parse(
		JSON.parse(await pupa.line((line) => line.startsWith('{"url"'))),
	);
	local = printed;
});

test.afterAll(async () => {
	if (pupa !== undefined) await stop(pupa);
});

test.afterEach(async () => {
	const info = test.info();
	if (pupa === undefined || info.status === info.expectedStatus) return;
	await info.attach("local-process.log", {
		body: pupa
			.output()
			.split("\n")
			.filter((line) => !line.includes('"entryUrl"'))
			.join("\n"),
		contentType: "text/plain",
	});
});

test("the entry link opens Pupa signed in as this computer's user, with no account or setup", async ({
	page,
}) => {
	await page.goto(local.entryUrl);
	await expectSignedInHere(page);
	expect(page.url()).toBe(`${local.url}/`);
	expect(new URL(local.url).hostname).toBe("127.0.0.1");
});

test("a browser without the entry link is told how to open Pupa, and is offered no sign-in", async ({
	page,
}) => {
	await page.goto(local.url);
	await expect(
		page.getByRole("heading", { name: "用启动链接打开 Pupa" }),
	).toBeVisible();
	await expect(page.getByText("local.open")).toBeVisible();
	await expect(page.getByLabel("邮箱")).toHaveCount(0);
	await expect(page.getByLabel("密码", { exact: true })).toHaveCount(0);
	await expect(page.getByLabel("设置码")).toHaveCount(0);
	await expect(page.getByRole("button", { name: "登录" })).toHaveCount(0);
	await expect(readyButton(page)).toHaveCount(0);
});

test("the person chats in a room with Claude Code and Codex on this computer, and each replies", async ({
	page,
}) => {
	await page.goto(local.entryUrl);
	await createDeliveryHere(page, "本机的交付");
	await chatWithBothAgents(page);
});

test("another computer cannot connect to it", async () => {
	const address = networkAddress();
	test.skip(address === undefined, noNetworkAddress);
	const port = Number(new URL(local.url).port);
	expect(await connectTo("127.0.0.1", port)).toBe("connected");
	expect(await connectTo(address ?? "", port)).toBe("ECONNREFUSED");
});

test("a request for any host name but this computer's own is refused", async () => {
	const { port } = new URL(local.url);
	for (const host of [
		"pupa.example.com",
		`${networkAddress() ?? "192.0.2.10"}:${port}`,
	]) {
		expect(await statusUnderHost(local.url, host)).toBe(403);
	}
	expect(await statusUnderHost(local.url, `localhost:${port}`)).toBe(200);
});

test("there is no setup, sign-in, password, users, invites or new machine, even for the signed-in person", async ({
	page,
}) => {
	await page.goto(local.entryUrl);
	const deliveryId = await createDeliveryHere(page, "只有这台电脑");
	for (const sent of sharedOnlyRequests(deliveryId)) {
		expect(
			[sent.method, sent.path, await statusFromPage(page, sent)].join(" "),
		).toBe([sent.method, sent.path, 404].join(" "));
	}
});

test("it keeps its data in one SQLite file in its data folder, and a second Pupa on that folder is refused", async () => {
	expect(existsSync(join(local.dataDir, "pupa.sqlite"))).toBe(true);
	const second = start(
		localMain,
		ownEnvironment({
			PUPA_DATA_DIR: local.dataDir,
			PORT: String(await freePort()),
		}),
	);
	expect(await once(second.child, "close")).toEqual([1, null]);
	expect(second.output()).toContain('"local.data_in_use"');
	expect(second.output()).not.toContain('"local.open"');
});

test.describe("pnpm local's server program", () => {
	test("starts with no database configured, and its local.open link signs a browser in", async ({
		page,
	}) => {
		const dataDir = mkdtempSync(join(tmpdir(), "pupa-e2e-pnpm-local-"));
		const port = await freePort();
		const started = start(
			localMain,
			ownEnvironment({ PUPA_DATA_DIR: dataDir, PORT: String(port) }),
		);
		try {
			const opened = z
				.object({ event: z.literal("local.open"), url: z.string() })
				.parse(
					JSON.parse(
						await started.line((line) => line.includes('"local.open"')),
					),
				);
			expect(new URL(opened.url).origin).toBe(`http://127.0.0.1:${port}`);
			await page.goto(opened.url);
			await expectSignedInHere(page);
			expect(existsSync(join(dataDir, "pupa.sqlite"))).toBe(true);
		} finally {
			await stop(started);
			rmSync(dataDir, { recursive: true, force: true });
		}
	});

	for (const [name, value] of [
		["PUPA_PUBLIC_URL", "https://pupa.example.com"],
		["DATABASE_URL", "postgres://pupa:pupa@db.example.invalid:5432/pupa"],
		["PUPA_HOST", "0.0.0.0"],
	] as const) {
		test(`refuses to start with ${name} set, and names it`, async () => {
			const dataDir = mkdtempSync(join(tmpdir(), "pupa-e2e-pnpm-local-"));
			const started = start(
				localMain,
				ownEnvironment({ PUPA_DATA_DIR: dataDir, [name]: value }),
			);
			try {
				expect(await once(started.child, "close")).toEqual([1, null]);
				const refused = started
					.output()
					.split("\n")
					.find((line) => line.includes('"local.invalid_config"'));
				expect(refused).toContain(name);
				expect(started.output()).not.toContain('"local.open"');
			} finally {
				rmSync(dataDir, { recursive: true, force: true });
			}
		});
	}
});
