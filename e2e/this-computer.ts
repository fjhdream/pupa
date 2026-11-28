// What a person on this computer, and another computer on its network,
// observe of a Pupa running in local mode: the desktop app or pnpm local.
import { execFileSync } from "node:child_process";
import { request } from "node:http";
import { connect } from "node:net";
import { hostname, networkInterfaces, userInfo } from "node:os";
import { expect, type Page } from "@playwright/test";
import type { DeliveryId } from "../packages/contract/src/ids.ts";
import { paths } from "../packages/contract/src/web-api.ts";
import { e2e } from "./contract.ts";
import { roomTitle, send, timeline } from "./room.ts";

export const personName = userInfo().username.trim().slice(0, 60) || "我";
export const computerName = hostname().trim().slice(0, 60) || "这台电脑";

export const readyButton = (page: Page) =>
	page.getByRole("complementary").getByRole("button", { name: "新建交付" });

export const expectSignedInHere = async (page: Page) => {
	await expect(readyButton(page)).toBeVisible();
	await expect(page.getByRole("region", { name: "当前账号" })).toContainText(
		personName,
	);
	await expect(
		page.getByRole("region", { name: "创建管理员账号" }),
	).toHaveCount(0);
	await expect(page.getByRole("region", { name: "登录 Pupa" })).toHaveCount(0);
	await expect(page.getByLabel("设置码")).toHaveCount(0);
	await expect(page.getByLabel("密码", { exact: true })).toHaveCount(0);
};

// The address another computer on the network would use for this one.
export const networkAddress = () =>
	Object.values(networkInterfaces())
		.flat()
		.find((entry) => entry?.family === "IPv4" && !entry.internal)?.address;

export const noNetworkAddress =
	"This computer has no network address besides loopback, so no other computer could try to reach it.";

export const connectTo = (host: string, port: number) =>
	new Promise<string>((resolve) => {
		const socket = connect({ host, port, timeout: 5_000 });
		socket.once("connect", () => {
			socket.destroy();
			resolve("connected");
		});
		socket.once("timeout", () => {
			socket.destroy();
			resolve("timed out");
		});
		socket.once("error", (error: NodeJS.ErrnoException) =>
			resolve(error.code ?? error.message),
		);
	});

// A request that reaches the server under another host name, as a page on
// another computer or a DNS-rebinding page would send it.
export const statusUnderHost = (url: string, host: string) =>
	new Promise<number>((resolve, reject) => {
		const target = new URL(url);
		const sent = request(
			{
				hostname: target.hostname,
				port: target.port,
				path: paths.session,
				headers: { host },
			},
			(response) => {
				response.resume();
				resolve(response.statusCode ?? 0);
			},
		);
		sent.once("error", reject);
		sent.end();
	});

// Shared servers answer these. A local one has no accounts, people or
// other machines, so even its signed-in person finds none of them.
export const sharedOnlyRequests = (deliveryId: DeliveryId) => [
	{
		method: "POST",
		path: paths.setup,
		data: {
			email: "someone@example.com",
			displayName: "Someone",
			password: e2e.password,
		},
	},
	{
		method: "POST",
		path: paths.login,
		data: { email: "someone@example.com", password: e2e.password },
	},
	{ method: "POST", path: paths.logout, data: {} },
	{
		method: "POST",
		path: paths.password,
		data: { currentPassword: e2e.password, newPassword: `${e2e.password}!` },
	},
	{ method: "GET", path: paths.users },
	{ method: "POST", path: paths.invites(deliveryId), data: {} },
	{ method: "POST", path: paths.machines, data: { name: "另一台电脑" } },
];

export const statusFromPage = (
	page: Page,
	{ method, path, data }: { method: string; path: string; data?: object },
) =>
	page.evaluate(
		async ({ method, path, body }) =>
			(
				await fetch(path, {
					method,
					...(body === undefined
						? {}
						: { body, headers: { "content-type": "application/json" } }),
				})
			).status,
		{
			method,
			path,
			body: data === undefined ? undefined : JSON.stringify(data),
		},
	);

export const deliveryIdOf = (page: Page) => {
	const id = /\/d\/([^/?#]+)/.exec(page.url())?.[1];
	if (id === undefined) throw new Error(`${page.url()} is not a room.`);
	return id as DeliveryId;
};

export const createDeliveryHere = async (page: Page, title: string) => {
	await readyButton(page).click();
	const dialog = page.getByRole("dialog", { name: "新建交付" });
	await dialog.getByLabel("标题").fill(title);
	await dialog.getByRole("button", { name: "创建交付" }).click();
	await expect(roomTitle(page, title)).toBeVisible();
	return deliveryIdOf(page);
};

const agentNames = { "Claude Code": "Claude", Codex: "Codex" };

export const addAgentHere = async (
	page: Page,
	program: keyof typeof agentNames,
) => {
	await page
		.locator(".room-header")
		.getByRole("button", { name: "添加 Agent" })
		.click();
	const dialog = page.getByRole("dialog", { name: "添加 Agent" });
	await dialog.getByRole("radio", { name: program, exact: true }).check();
	const here = dialog.getByRole("radio", { name: computerName, exact: true });
	await expect(here).toBeChecked();
	await expect(here).toHaveAccessibleDescription(/在线.*可以正常使用/);
	await expect(dialog.getByRole("radio", { name: "服务器" })).toHaveCount(0);
	await expect(dialog.getByText(/我同意交付里的所有人/)).toHaveCount(0);
	await dialog.getByRole("button", { name: "添加 Agent" }).click();
	await expect(dialog).toBeHidden();
	await expect(
		timeline(page).getByText(`${agentNames[program]} 加入了交付`),
	).toContainText(`在「${computerName}」上运行`);
};

export const agentReply = (page: Page, text: string) =>
	timeline(page).locator('article[data-author="agent"]').filter({
		hasText: text,
	});

export const chatWithBothAgents = async (page: Page) => {
	await addAgentHere(page, "Claude Code");
	await addAgentHere(page, "Codex");

	await send(page, "@claude 写个文件");
	const claude = agentReply(page, e2e.scriptedReply.replaceAll("`", ""));
	await expect(claude).toBeVisible();
	await expect(claude.getByText("Claude", { exact: true })).toBeVisible();

	await send(page, "@codex 看看工作目录");
	const codex = agentReply(page, e2e.localCodexReply);
	await expect(codex).toBeVisible();
	await expect(codex.getByText("Codex", { exact: true })).toBeVisible();
};

// The PostgreSQL servers running a cluster in one of these data folders.
export const postgresFor = (dataDirs: readonly string[]) =>
	execFileSync("ps", ["-A", "-ww", "-o", "pid=,command="], {
		encoding: "utf8",
	})
		.split("\n")
		.filter(
			(line) =>
				/\/postgres -D /.test(line) &&
				dataDirs.some((dir) => line.includes(`-D ${dir}/postgres `)),
		)
		.map((line) => Number(line.trim().split(/\s+/)[0]));
