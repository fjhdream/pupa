import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { APIRequestContext, Browser, Page } from "@playwright/test";
import type { OrgId } from "../packages/contract/src/ids.ts";
import {
	contractHeader,
	contractVersion,
} from "../packages/contract/src/version.ts";
import {
	CreatedOrgInvite,
	Org,
	OrgList,
	orgInvitePagePath,
	orgPagePath,
	paths,
} from "../packages/contract/src/web-api.ts";
import { e2e } from "./contract.ts";
import { expect, test, uniqueEmail } from "./people.ts";

const port = 8791;
const url = `http://127.0.0.1:${port}`;
const headers = { [contractHeader]: contractVersion.web };

const orgRegion = (page: Page) =>
	page.getByRole("region", { name: "当前团队" });

let stopServer: (() => Promise<void>) | undefined;
let api: APIRequestContext | undefined;
let ownerState: Awaited<ReturnType<APIRequestContext["storageState"]>>;
let memberState: Awaited<ReturnType<APIRequestContext["storageState"]>>;
let teamId: OrgId | undefined;
let teamName = "";
let memberEmail = "";

const currentTeamId = (): OrgId => {
	if (teamId === undefined) throw new Error("setup created no team");
	return teamId;
};

const closedEnv = () => {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (
			value === undefined ||
			key === "DATABASE_URL" ||
			key.startsWith("PUPA_")
		) {
			continue;
		}
		env[key] = value;
	}
	env.PORT = String(port);
	return env;
};

const waitUntil = async (child: ChildProcess, log: () => string) => {
	const deadline = Date.now() + 30_000;
	while (Date.now() < deadline) {
		if (child.exitCode !== null) {
			throw new Error(
				`closed-signup server exited ${child.exitCode}\n${log()}`,
			);
		}
		try {
			const response = await fetch(`${url}${paths.session}`, { headers });
			if (response.ok) return;
		} catch {
			// The process is still binding the port.
		}
		await new Promise((resolve) => setTimeout(resolve, 200));
	}
	throw new Error(`closed-signup server did not answer\n${log()}`);
};

const pageAs = async (
	browser: Browser,
	storage: Awaited<ReturnType<APIRequestContext["storageState"]>>,
) => {
	const context = await browser.newContext({
		baseURL: url,
		storageState: storage,
		extraHTTPHeaders: headers,
		locale: "zh-CN",
		viewport: { width: 1280, height: 820 },
	});
	const page = await context.newPage();
	await page.goto(orgPagePath(currentTeamId()));
	await expect(orgRegion(page)).toContainText(teamName);
	return page;
};

test.describe("team menu when sign-up is closed", () => {
	test.describe.configure({ timeout: 90_000 });

	test.beforeAll(async ({ playwright, browser }) => {
		const dataDir = mkdtempSync(join(tmpdir(), "pupa-org-menu-"));
		let shown = "";
		const child = spawn(
			process.execPath,
			[
				"e2e/serve.ts",
				"--org-signup",
				"closed",
				"--data-dir",
				dataDir,
				"--log",
			],
			{ env: closedEnv(), stdio: ["ignore", "pipe", "pipe"] },
		);
		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			shown += chunk;
		});
		child.stderr?.on("data", (chunk: string) => {
			shown += chunk;
		});
		stopServer = async () => {
			if (child.exitCode === null) {
				child.kill("SIGTERM");
				await Promise.race([
					once(child, "exit"),
					new Promise((resolve) => setTimeout(resolve, 8_000)),
				]);
				if (child.exitCode === null) child.kill("SIGKILL");
			}
			rmSync(dataDir, { recursive: true, force: true });
		};
		await waitUntil(child, () => shown);

		api = await playwright.request.newContext({
			baseURL: url,
			extraHTTPHeaders: headers,
		});
		const ownerEmail = uniqueEmail("Owner");
		memberEmail = uniqueEmail("Mate");
		const setup = await api.post(paths.setup, {
			data: {
				email: ownerEmail,
				displayName: "Owner",
				password: e2e.password,
			},
		});
		expect(setup.ok()).toBeTruthy();
		const listed = OrgList.parse(await (await api.get(paths.orgs)).json());
		const team = listed.orgs[0];
		if (team === undefined) throw new Error("setup created no team");
		teamId = team.id;
		teamName = team.name;
		const invited = await api.post(paths.orgInvites(team.id), {
			data: { email: memberEmail, role: "member" },
		});
		expect(invited.status()).toBe(201);
		const { token } = CreatedOrgInvite.parse(await invited.json());
		ownerState = await api.storageState();

		const context = await browser.newContext({
			baseURL: url,
			extraHTTPHeaders: headers,
			locale: "zh-CN",
		});
		const page = await context.newPage();
		await page.goto(orgInvitePagePath(token));
		await page.getByLabel("名字", { exact: true }).fill("Mate");
		await page.getByLabel("密码", { exact: true }).fill(e2e.password);
		await page.getByRole("button", { name: "创建账号并加入" }).click();
		await expect(page).toHaveURL(orgPagePath(team.id));
		memberState = await context.storageState();
		await context.close();
	});

	test.afterAll(async () => {
		await api?.dispose();
		await stopServer?.();
	});

	test("the owner still opens 团队成员 and 创建团队", async ({ browser }) => {
		const owner = await pageAs(browser, ownerState);
		await orgRegion(owner).getByRole("button", { name: teamName }).click();
		const menu = owner.getByRole("dialog", { name: "团队菜单" });
		await expect(menu.getByRole("button", { name: "团队成员" })).toBeVisible();
		await expect(menu.getByRole("button", { name: "创建团队" })).toBeVisible();
		await owner.context().close();
	});

	test("a member of one team does not open an empty menu", async ({
		browser,
	}) => {
		const member = await pageAs(browser, memberState);
		const region = orgRegion(member);
		await expect(region.getByRole("button")).toHaveCount(0);
		await expect(region.getByText(teamName, { exact: true })).toBeVisible();
		await region.getByText(teamName, { exact: true }).click();
		await expect(member.getByRole("dialog", { name: "团队菜单" })).toHaveCount(
			0,
		);
		await expect(
			member
				.getByRole("complementary")
				.getByRole("button", { name: "新建交付" }),
		).toBeVisible();
		expect(
			(await member.request.get(paths.orgMembers(currentTeamId()))).status(),
		).toBe(403);
		expect(
			(
				await member.request.post(paths.orgs, {
					data: { name: "成员的团队" },
				})
			).status(),
		).toBe(403);
		await member.context().close();
	});

	test("a member of two teams can switch and still cannot manage the team", async ({
		browser,
	}) => {
		if (api === undefined) throw new Error("closed-signup server is not up");
		const created = await api.post(paths.orgs, { data: { name: "第二团队" } });
		expect(created.status()).toBe(201);
		const second = Org.parse(await created.json());
		const invited = await api.post(paths.orgInvites(second.id), {
			data: { email: memberEmail, role: "member" },
		});
		expect(invited.status()).toBe(201);
		const { token } = CreatedOrgInvite.parse(await invited.json());

		const context = await browser.newContext({
			baseURL: url,
			storageState: memberState,
			extraHTTPHeaders: headers,
			locale: "zh-CN",
			viewport: { width: 1280, height: 820 },
		});
		const member = await context.newPage();
		await member.goto(orgInvitePagePath(token));
		await member.getByRole("button", { name: "加入团队" }).click();
		await expect(member).toHaveURL(orgPagePath(second.id));
		await orgRegion(member).getByRole("button", { name: second.name }).click();
		const menu = member.getByRole("dialog", { name: "团队菜单" });
		await expect(menu.getByRole("heading", { name: "切换团队" })).toBeVisible();
		await expect(menu.getByRole("link", { name: teamName })).toBeVisible();
		await expect(menu.getByRole("link", { name: second.name })).toBeVisible();
		await expect(menu.getByRole("button", { name: "团队成员" })).toHaveCount(0);
		await expect(menu.getByRole("button", { name: "创建团队" })).toHaveCount(0);
		await context.close();
	});
});
