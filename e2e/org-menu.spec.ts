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
	orgInvitePagePath,
	orgPagePath,
	paths,
	SignedUp,
} from "../packages/contract/src/web-api.ts";
import { createLogger } from "../src/runtime/log.ts";
import { startServer } from "../src/server/start.ts";
import {
	createTestDatabase,
	stopTestPostgres,
} from "../src/server/test-postgres.ts";
import { e2e } from "./contract.ts";
import { expect, test, uniqueEmail } from "./people.ts";
import { scriptedRunners } from "./runners.ts";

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
let secondTeamId: OrgId | undefined;
let secondTeamName = "";
let memberEmail = "";

const currentTeamId = (): OrgId => {
	if (teamId === undefined) throw new Error("signup created no team");
	return teamId;
};

function currentSecondTeamId(): OrgId {
	if (secondTeamId === undefined) {
		throw new Error("seed created no second team");
	}
	return secondTeamId;
}

function closedEnv(databaseUrl: string) {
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
	env.DATABASE_URL = databaseUrl;
	return env;
}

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
		const databaseUrl = await createTestDatabase();
		const dataDir = mkdtempSync(join(tmpdir(), "pupa-org-menu-"));
		const ownerEmail = uniqueEmail("Owner");
		memberEmail = uniqueEmail("Mate");

		const seedServer = await startServer({
			dataDir,
			mode: {
				databaseUrl,
				host: "127.0.0.1",
				publicUrl: undefined,
				orgSignup: true,
			},
			port: 0,
			runners: scriptedRunners,
			log: createLogger(() => {}),
		});
		try {
			const seedApi = await playwright.request.newContext({
				baseURL: seedServer.url,
				extraHTTPHeaders: headers,
			});
			try {
				const signedUp = await seedApi.post(paths.signup, {
					data: {
						email: ownerEmail,
						displayName: "Owner",
						password: e2e.password,
						orgName: "封闭团队",
					},
				});
				expect(signedUp.status()).toBe(201);
				const { orgId } = SignedUp.parse(await signedUp.json());
				teamId = orgId;
				teamName = "封闭团队";

				const createdSecond = await seedApi.post(paths.orgs, {
					data: { name: "第二团队" },
				});
				expect(createdSecond.status()).toBe(201);
				const second = Org.parse(await createdSecond.json());
				secondTeamId = second.id;
				secondTeamName = second.name;
			} finally {
				await seedApi.dispose();
			}
		} finally {
			await seedServer.close();
		}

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
			{ env: closedEnv(databaseUrl), stdio: ["ignore", "pipe", "pipe"] },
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
		const loggedIn = await api.post(paths.login, {
			data: { email: ownerEmail, password: e2e.password },
		});
		expect(loggedIn.status()).toBe(200);
		const invited = await api.post(paths.orgInvites(currentTeamId()), {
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
		await expect(page).toHaveURL(orgPagePath(currentTeamId()));
		memberState = await context.storageState();
		await context.close();
	});

	test.afterAll(async () => {
		await api?.dispose();
		await stopServer?.();
		await stopTestPostgres();
	});

	test("the owner still opens 团队成员 and cannot create a team", async ({
		browser,
	}) => {
		const owner = await pageAs(browser, ownerState);
		await orgRegion(owner).getByRole("button", { name: teamName }).click();
		const menu = owner.getByRole("dialog", { name: "团队菜单" });
		await expect(menu.getByRole("button", { name: "团队成员" })).toBeVisible();
		await expect(menu.getByRole("button", { name: "创建团队" })).toHaveCount(0);
		expect(
			(
				await owner.request.post(paths.orgs, {
					data: { name: "第三团队" },
				})
			).status(),
		).toBe(403);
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
		const invited = await api.post(paths.orgInvites(currentSecondTeamId()), {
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
		await expect(member).toHaveURL(orgPagePath(currentSecondTeamId()));
		await orgRegion(member)
			.getByRole("button", { name: secondTeamName })
			.click();
		const menu = member.getByRole("dialog", { name: "团队菜单" });
		await expect(menu.getByRole("heading", { name: "切换团队" })).toBeVisible();
		await expect(menu.getByRole("link", { name: teamName })).toBeVisible();
		await expect(
			menu.getByRole("link", { name: secondTeamName }),
		).toBeVisible();
		await expect(menu.getByRole("button", { name: "团队成员" })).toHaveCount(0);
		await expect(menu.getByRole("button", { name: "创建团队" })).toHaveCount(0);
		await context.close();
	});
});
