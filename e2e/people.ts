import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type APIRequestContext,
	type BrowserContext,
	test as base,
	expect,
	type Page,
} from "@playwright/test";
import {
	CreatedInvite,
	type Delivery,
	invitePagePath,
	paths,
} from "../src/shared/api.ts";
import type { DeliveryId } from "../src/shared/ids.ts";
import { e2e } from "./contract.ts";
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

type Machines = {
	start(
		command: string,
		token: string,
	): { exited: Promise<number | null>; stop(): Promise<void> };
};

const machineCommand = /^pnpm machine --server (\S+) --dir <你的项目目录>$/;

const stopProcess = async (child: ChildProcess) => {
	if (child.exitCode !== null || child.signalCode !== null) return;
	const exited = once(child, "exit");
	child.kill("SIGTERM");
	await exited;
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
	machines: async ({ baseURL }, use) => {
		const children: ChildProcess[] = [];
		const dirs: string[] = [];
		await use({
			start: (command, token) => {
				const match = machineCommand.exec(command.trim());
				if (match === null) throw new Error(`Unexpected command: ${command}`);
				const [, server = ""] = match;
				expect(server).toBe(baseURL);
				const dir = mkdtempSync(join(tmpdir(), "pupa-e2e-machine-"));
				dirs.push(dir);
				const child = spawn(
					process.execPath,
					["e2e/machine.ts", "--server", server, "--dir", dir],
					{ stdio: ["pipe", "ignore", "inherit"] },
				);
				const exited = once(child, "exit").then(([code]) =>
					typeof code === "number" ? code : null,
				);
				child.stdin?.end(`${token}\n`);
				children.push(child);
				return { exited, stop: () => stopProcess(child) };
			},
		});
		for (const child of children) await stopProcess(child);
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	},
});

export { expect };
