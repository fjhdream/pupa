import type { Page } from "@playwright/test";
import { paths } from "../packages/contract/src/web-api.ts";
import { openMachinesDialog } from "./account.ts";
import { e2e } from "./contract.ts";
import { expect, test, uniqueEmail } from "./people.ts";
import {
	expandRunGroup,
	roomTitle,
	runCard,
	runGroup,
	send,
	shot,
	timeline,
} from "./room.ts";

type Team = { org: string; owner: string; email: string };

const orgRegion = (page: Page) =>
	page.getByRole("region", { name: "当前团队" });

const openOrgMenu = async (page: Page) => {
	await orgRegion(page).getByRole("button").first().click();
	return page.getByRole("dialog", { name: "团队菜单" });
};

const deliveryNav = (page: Page) =>
	page.getByRole("navigation", { name: "交付" });

const idAfter = (page: Page, prefix: string) =>
	new URL(page.url()).pathname.slice(prefix.length);

async function fillSignUp(page: Page, team: Team) {
	await page.goto("/");
	await page
		.getByRole("region", { name: "登录" })
		.getByRole("button", { name: "创建团队" })
		.click();
	const form = page.getByRole("region", { name: "创建团队" });
	await form.getByLabel("团队名称").fill(team.org);
	await form.getByLabel("邮箱").fill(team.email);
	await form.getByLabel("名字", { exact: true }).fill(team.owner);
	await form.getByLabel("密码", { exact: true }).fill(e2e.password);
	return form;
}

const signUpTeam = async (page: Page, team: Team) => {
	const form = await fillSignUp(page, team);
	await form.getByRole("button", { name: "创建团队并进入" }).click();
	await expect(page).toHaveURL(/\/o\/org_[0-9a-z]{16}$/);
	await expect(orgRegion(page)).toContainText(team.org);
	await expect(page.getByRole("heading", { name: "还没有交付" })).toBeVisible();
	return idAfter(page, "/o/");
};

const newDelivery = async (page: Page, title: string) => {
	await page
		.getByRole("complementary")
		.getByRole("button", { name: "新建交付" })
		.click();
	const dialog = page.getByRole("dialog", { name: "新建交付" });
	await dialog.getByLabel("标题").fill(title);
	await dialog.getByRole("button", { name: "创建交付" }).click();
	await expect(roomTitle(page, title)).toBeVisible();
	return idAfter(page, "/d/");
};

const expectHidden = async (page: Page, deliveryId: string, title: string) => {
	await page.goto("/");
	await expect(deliveryNav(page)).toBeVisible();
	await expect(deliveryNav(page)).not.toContainText(title);
	await page.goto(`/d/${deliveryId}`);
	await expect(
		page.getByRole("heading", { name: "找不到这个交付" }),
	).toBeVisible();
	const listed = await page.request.get(paths.deliveries);
	expect(JSON.stringify(await listed.json())).not.toContain(deliveryId);
};

test("a new team signs up, brings in a colleague, works with an agent on a colleague's computer, and no other team sees its deliveries", async ({
	people,
	machines,
	baseURL,
}) => {
	test.setTimeout(90_000);
	const one: Team = {
		org: "一号团队",
		owner: "Olivia Park",
		email: uniqueEmail("Olivia Park"),
	};
	const caiEmail = uniqueEmail("Cai Wen");

	const olivia = await people.open();
	await olivia.goto("/");
	await expect(
		olivia
			.getByRole("region", { name: "登录" })
			.getByRole("button", { name: "创建团队" }),
	).toBeVisible();
	await shot(olivia, "teams-01-sign-in");
	const orgOne = await signUpTeam(olivia, one);
	await shot(olivia, "teams-02-signed-up");

	const menu = await openOrgMenu(olivia);
	await menu.getByRole("button", { name: "团队成员" }).click();
	const members = olivia.getByRole("dialog", { name: "团队成员" });
	await expect(members.getByRole("listitem")).toHaveCount(1);
	await expect(members.getByRole("listitem")).toContainText("所有者");
	await members.getByRole("button", { name: "邀请加入团队" }).click();
	const invite = olivia.getByRole("dialog", { name: "邀请加入团队" });
	await expect(invite).toHaveAccessibleName(`邀请加入团队「${one.org}」`);
	await expect(invite.getByRole("combobox", { name: "角色" })).toHaveValue(
		"member",
	);
	await invite.getByLabel("邮箱").fill(caiEmail);
	await invite.getByRole("button", { name: "生成邀请链接" }).click();
	const orgLink = await invite
		.getByRole("textbox", { name: "邀请链接" })
		.inputValue();
	expect(new URL(orgLink).pathname).toMatch(/^\/join\/inv_/);
	await expect(invite).toHaveAccessibleName(`邀请加入团队「${one.org}」`);
	await expect(invite).toContainText(caiEmail);
	await expect(invite).toContainText("加入后为成员");
	await expect(invite.locator("time")).toHaveText(/日.*\d{2}:\d{2}/);
	await shot(olivia, "teams-03-org-invite");
	await invite.getByRole("button", { name: "完成" }).click();
	await members.getByRole("button", { name: "完成" }).click();

	const cai = await people.open();
	await cai.goto(orgLink);
	await expect(
		cai.getByRole("region", { name: `加入「${one.org}」` }),
	).toContainText(`${one.owner} 邀请你加入团队`);
	await cai.getByLabel("名字", { exact: true }).fill("Cai Wen");
	await cai.getByLabel("密码", { exact: true }).fill(e2e.password);
	await cai.getByRole("button", { name: "创建账号并加入" }).click();
	await expect(cai).toHaveURL(`/o/${orgOne}`);
	await expect(orgRegion(cai)).toContainText(one.org);
	await shot(cai, "teams-04-colleague-joined");

	const title = "一号团队的交付";
	const deliveryOne = await newDelivery(olivia, title);
	await olivia.getByRole("button", { name: "邀请成员" }).click();
	const roomInvite = olivia.getByRole("dialog", { name: "邀请成员" });
	await expect(roomInvite).toHaveAccessibleName(`邀请成员加入交付「${title}」`);
	await roomInvite.getByLabel("邮箱").fill(caiEmail);
	await roomInvite.getByRole("button", { name: "生成邀请链接" }).click();
	const roomLink = await roomInvite
		.getByRole("textbox", { name: "邀请链接" })
		.inputValue();
	await expect(roomInvite).toHaveAccessibleName(`邀请成员加入交付「${title}」`);
	await expect(roomInvite).toContainText(caiEmail);
	await expect(roomInvite.locator("time")).toHaveText(/日.*\d{2}:\d{2}/);
	await roomInvite.getByRole("button", { name: "完成" }).click();
	await cai.goto(roomLink);
	await cai.getByRole("button", { name: "加入交付" }).click();
	await expect(roomTitle(cai, title)).toBeVisible();
	await expect(
		deliveryNav(cai).getByRole("link", { name: title }),
	).toBeVisible();
	await expect(deliveryNav(cai)).not.toContainText("其他团队的交付");

	const machinesDialog = await openMachinesDialog(cai);
	await machinesDialog.getByLabel("机器名称").fill("Cai 的笔记本");
	await machinesDialog.getByRole("button", { name: "添加机器" }).click();
	const token = await machinesDialog
		.getByRole("textbox", { name: "令牌" })
		.inputValue();
	const command = machinesDialog
		.getByRole("figure", { name: "启动命令" })
		.locator("pre");
	await expect(command).toHaveText(
		`pnpm -C <Pupa 的代码目录> machine --server ${baseURL}`,
	);
	await machines.start((await command.textContent()) ?? "", token);
	await expect(
		machinesDialog.getByRole("listitem").filter({ hasText: "Cai 的笔记本" }),
	).toContainText("在线");
	await machinesDialog.getByRole("button", { name: "完成" }).click();

	await cai
		.locator(".room-header")
		.getByRole("button", { name: "添加 Agent" })
		.click();
	const addAgent = cai.getByRole("dialog", { name: "添加 Agent" });
	await expect(addAgent.getByRole("radio", { name: "服务器" })).toHaveCount(0);
	await addAgent.getByRole("radio", { name: "Codex", exact: true }).check();
	await addAgent.getByLabel("名称").fill("Cai 的 Codex");
	await expect(addAgent.getByLabel("提及名")).toHaveValue("cai-codex");
	await addAgent
		.getByRole("checkbox", {
			name: "我同意交付里的所有人让它在「Cai 的笔记本」上运行命令",
		})
		.check();
	await addAgent.getByRole("button", { name: "添加 Agent" }).click();
	await expect(addAgent).toBeHidden();

	await send(olivia, "@cai-codex 在项目目录里写一份说明");
	for (const viewer of [olivia, cai]) {
		const group = runGroup(viewer);
		await expect(group).toHaveAttribute("data-state", "succeeded");
		await expandRunGroup(group);
		await expect(runCard(viewer, "Cai 的 Codex")).toHaveAttribute(
			"data-state",
			"succeeded",
		);
		await expect(timeline(viewer)).toContainText(e2e.machineReply);
	}
	await shot(olivia, "teams-05-machine-reply");

	const two: Team = {
		org: "二号团队",
		owner: "Tomás Ruiz",
		email: uniqueEmail("Tomas Ruiz"),
	};
	const tomas = await people.open();
	const orgTwo = await signUpTeam(tomas, two);
	const deliveryTwo = await newDelivery(tomas, "二号团队的交付");
	await shot(tomas, "teams-06-second-team");

	await expectHidden(tomas, deliveryOne, title);
	await shot(tomas, "teams-07-other-team-delivery-not-found");
	for (const viewer of [olivia, cai]) {
		await expectHidden(viewer, deliveryTwo, "二号团队的交付");
	}
	for (const [viewer, orgId] of [
		[tomas, orgOne],
		[olivia, orgTwo],
	] as const) {
		await viewer.goto(`/o/${orgId}`);
		await expect(
			viewer.getByRole("heading", { name: "找不到这个团队" }),
		).toBeVisible();
	}
});

test("a rate-limited sign-up or team creation names that request and keeps what was typed", async ({
	people,
}) => {
	const limited = {
		status: 429,
		headers: { "retry-after": "1800" },
		json: {
			error: {
				code: "too_many_attempts",
				message:
					"Too many sign-up or team creation attempts. Wait a moment and try again.",
			},
		},
	};
	const team: Team = {
		org: "限流团队",
		owner: "Rana Aziz",
		email: uniqueEmail("Rana Aziz"),
	};

	const rana = await people.open();
	await rana.route(paths.signup, (route) => route.fulfill(limited));
	const form = await fillSignUp(rana, team);
	await form.getByRole("button", { name: "创建团队并进入" }).click();
	await expect(form.getByRole("alert")).toHaveText(
		"注册请求太多了，请稍后再试。",
	);
	await expect(form.getByLabel("团队名称")).toHaveValue(team.org);
	await shot(rana, "teams-08-sign-up-rate-limited");

	const language = rana.getByRole("combobox", { name: /^(语言|Language)$/ });
	await language.selectOption("en");
	await expect(rana.getByRole("alert")).toHaveText(
		"Too many sign-up requests. Try again later.",
	);
	await language.selectOption("zh-CN");

	await rana.unroute(paths.signup);
	await form.getByRole("button", { name: "创建团队并进入" }).click();
	await expect(rana).toHaveURL(/\/o\/org_[0-9a-z]{16}$/);

	await rana.route(paths.orgs, (route) =>
		route.request().method() === "POST"
			? route.fulfill(limited)
			: route.fallback(),
	);
	const menu = await openOrgMenu(rana);
	await menu.getByRole("button", { name: "创建团队" }).click();
	const dialog = rana.getByRole("dialog", { name: "创建团队" });
	await dialog.getByLabel("团队名称").fill("限流团队二");
	await dialog.getByRole("button", { name: "创建团队" }).click();
	await expect(dialog.getByRole("alert")).toHaveText(
		"创建团队的请求太多了，请稍后再试。",
	);
	await expect(dialog.getByLabel("团队名称")).toHaveValue("限流团队二");
	await shot(rana, "teams-09-team-creation-rate-limited");
});
