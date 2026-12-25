import { type ChildProcessByStdio, spawn } from "node:child_process";
import { once } from "node:events";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
	type APIRequestContext,
	type BrowserContext,
	test as base,
	expect,
	type Page,
} from "@playwright/test";
import type { DeliveryId } from "../packages/contract/src/ids.ts";
import {
	CreatedInvite,
	type Delivery,
	invitePagePath,
	paths,
} from "../packages/contract/src/web-api.ts";
import { e2e } from "./contract.ts";
import { fakePrograms } from "./fake-programs.ts";
import { roomTitle } from "./room.ts";

export const signedOut = { cookies: [], origins: [] };

let made = 0;

export const uniqueEmail = (name: string) => {
	made += 1;
	const local = name.toLowerCase().replace(/[^a-z]+/g, ".");
	return `${local}.${Date.now().toString(36)}${made}@example.com`;
};

export const inviteLink = async (
	request: APIRequestContext,
	deliveryId: DeliveryId,
	email: string,
) => {
	const response = await request.post(paths.invites(deliveryId), {
		data: { email },
	});
	expect(response.status()).toBe(201);
	return invitePagePath(CreatedInvite.parse(await response.json()).token);
};

export const signUpOnInvitePage = async (page: Page, name: string) => {
	await page.getByLabel("名字", { exact: true }).fill(name);
	await page.getByLabel("密码", { exact: true }).fill(e2e.password);
	await page.getByRole("button", { name: "创建账号并加入" }).click();
};

type Person = { page: Page; email: string; name: string };

type People = {
	open(): Promise<Page>;
	signedInAs(email: string): Promise<Page>;
	join(delivery: Delivery, name: string): Promise<Person>;
};

export type MachineMountOption = {
	name: string;
	dir: string;
	label?: string;
};

export type StartMachineOptions = {
	workspacesRoot?: string;
	mounts?: readonly MachineMountOption[];
	useSavedToken?: boolean;
	env?: Record<string, string | undefined>;
};

export type Machine = {
	projectDir: string;
	workspacesRoot: string;
	output(): string;
	exited: Promise<number | null>;
	stop(): Promise<void>;
};

export type Machines = {
	start(
		command: string,
		token: string,
		options?: StartMachineOptions,
	): Promise<Machine>;
};

const fakeProgramsFile = fileURLToPath(
	new URL("./fake-programs.ts", import.meta.url),
);
const tokenPrompt = {
	first: "Machine token (input hidden): ",
	saved: "Machine token (input hidden, press Enter to use the saved one): ",
};
// Node has no pty, so python3's pty module plays the terminal a person types into.
// On macOS Python 3.9 the master returns EOF instead of EIO when the child
// exits. Normalize it so pty.spawn reaps the child instead of waiting on stdin.
const inTerminal = `
import os, pty, sys
def read_master(fd):
    data = os.read(fd, 1024)
    if not data:
        raise OSError("terminal closed")
    return data
sys.exit(pty.spawn(['/bin/sh', '-c', sys.argv[1]], master_read=read_master) >> 8)
`;

const shellQuoted = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

type Terminal = ChildProcessByStdio<Writable, Readable, null>;

const askedForToken = (terminal: Terminal, machine: Machine) =>
	new Promise<void>((resolve, reject) => {
		const fail = (why: string) =>
			reject(new Error(`${why} Its terminal showed:\n${machine.output()}`));
		const timer = setTimeout(
			() => fail("The machine program did not ask for the token in 10 s."),
			10_000,
		);
		const onOutput = () => {
			const shown = machine.output();
			if (!Object.values(tokenPrompt).some((text) => shown.includes(text))) {
				return;
			}
			clearTimeout(timer);
			terminal.stdout.off("data", onOutput);
			resolve();
		};
		terminal.stdout.on("data", onOutput);
		void machine.exited.then((code) => {
			clearTimeout(timer);
			fail(
				`The machine program exited with code ${code} before it asked for the token.`,
			);
		});
	});

const stopMachine = async (
	terminal: Terminal,
	exited: Promise<number | null>,
) => {
	if (terminal.exitCode !== null || terminal.signalCode !== null) return;
	terminal.stdin.write("\u0003");
	const kill = setTimeout(() => terminal.kill("SIGKILL"), 10_000);
	await exited;
	clearTimeout(kill);
};

export const test = base.extend<{ people: People; machines: Machines }>({
	people: async ({ browser, request }, use) => {
		const contexts: BrowserContext[] = [];
		const open = async () => {
			const context = await browser.newContext({ storageState: signedOut });
			contexts.push(context);
			return context.newPage();
		};
		await use({
			open,
			signedInAs: async (email) => {
				const page = await open();
				const response = await page.request.post(paths.login, {
					data: { email, password: e2e.password },
				});
				expect(response.status()).toBe(200);
				return page;
			},
			join: async (delivery, name) => {
				const email = uniqueEmail(name);
				const page = await open();
				await page.goto(await inviteLink(request, delivery.id, email));
				await signUpOnInvitePage(page, name);
				await expect(roomTitle(page, delivery.title)).toBeVisible();
				return { page, email, name };
			},
		});
		for (const context of contexts) await context.close();
	},
	// biome-ignore lint/correctness/noEmptyPattern: Playwright reads a fixture's dependencies from this pattern.
	machines: async ({}, use) => {
		const fakeBin = mkdtempSync(join(tmpdir(), "pupa-e2e-bin-"));
		for (const name of Object.keys(fakePrograms)) {
			writeFileSync(
				join(fakeBin, name),
				`#!/bin/sh\nexec "${process.execPath}" "${fakeProgramsFile}" ${name} "$@"\n`,
				{ mode: 0o755 },
			);
		}
		const isolatedPath = [fakeBin, process.env.PATH ?? ""]
			.filter((part) => part !== "")
			.join(delimiter);
		const home = mkdtempSync(join(tmpdir(), "pupa-e2e-home-"));
		const dirs = [fakeBin, home];
		const started: { machine: Machine; token: string }[] = [];
		await use({
			start: async (command, token, options = {}) => {
				const projectDir = mkdtempSync(join(tmpdir(), "pupa-e2e-project-"));
				dirs.push(projectDir);
				let workspacesRoot: string;
				if (options.workspacesRoot !== undefined) {
					mkdirSync(options.workspacesRoot, { recursive: true });
					workspacesRoot = realpathSync(options.workspacesRoot);
				} else {
					const createdRoot = mkdtempSync(
						join(tmpdir(), "pupa-e2e-workspaces-"),
					);
					dirs.push(createdRoot);
					workspacesRoot = realpathSync(createdRoot);
				}
				const extraArgs = [
					"--foreground",
					`--dir ${shellQuoted(workspacesRoot)}`,
					...(options.mounts ?? []).map((mount) => {
						const key =
							mount.label === undefined
								? mount.name
								: `${mount.name}:${mount.label}`;
						return `--mount ${shellQuoted(`${key}=${mount.dir}`)}`;
					}),
				];
				const fullCommand = `${command.trim()} -s -- ${extraArgs.join(" ")}`;
				const extraEnv: Record<string, string> = {};
				for (const [key, value] of Object.entries(options.env ?? {})) {
					if (value !== undefined) extraEnv[key] = value;
				}
				const terminal = spawn("python3", ["-c", inTerminal, fullCommand], {
					cwd: projectDir,
					env: {
						...process.env,
						HOME: home,
						NO_PROXY: "127.0.0.1",
						no_proxy: "127.0.0.1",
						...extraEnv,
						PATH: isolatedPath,
					},
					stdio: ["pipe", "pipe", "inherit"],
				});
				let shown = "";
				terminal.stdout.setEncoding("utf8");
				terminal.stdout.on("data", (chunk: string) => {
					shown += chunk;
				});
				const exited = once(terminal, "exit").then(([code]) =>
					typeof code === "number" ? code : null,
				);
				const machine: Machine = {
					projectDir,
					workspacesRoot,
					output: () => shown,
					exited,
					stop: () => stopMachine(terminal, exited),
				};
				started.push({ machine, token });
				await askedForToken(terminal, machine);
				if (options.useSavedToken) {
					expect(machine.output()).toContain(tokenPrompt.saved);
				}
				terminal.stdin.write(options.useSavedToken ? "\r" : `${token}\r`);
				return machine;
			},
		});
		for (const { machine, token } of started) {
			await machine.stop();
			expect(machine.output()).not.toContain(token);
		}
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	},
});

export { expect };
