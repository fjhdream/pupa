import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { idPrefix } from "../packages/contract/src/ids.ts";
import { DeliveryList, paths } from "../packages/contract/src/web-api.ts";
import { openMachinesDialog } from "./account.ts";
import { e2e } from "./contract.ts";
import {
	expect,
	type MachineMountOption,
	type Machines,
	test,
} from "./people.ts";
import {
	expandRunGroup,
	roomTitle,
	runCard,
	runGroup,
	send,
	timeline,
} from "./room.ts";

const startRegisteredMachine = async (
	page: Page,
	machines: Machines,
	name: string,
	options: {
		workspacesRoot: string;
		mounts?: readonly MachineMountOption[];
	},
) => {
	const dialog = await openMachinesDialog(page);
	await dialog.getByLabel("机器名称").fill(name);
	await dialog.getByRole("button", { name: "添加机器" }).click();
	const token = await dialog
		.getByRole("textbox", { name: "令牌" })
		.inputValue();
	const command =
		(await dialog
			.getByRole("figure", { name: "启动命令" })
			.locator("pre")
			.textContent()) ?? "";
	const machine = await machines.start(command, token, options);
	const row = dialog.getByRole("listitem").filter({ hasText: name });
	await expect(row).toContainText("在线", { timeout: 20_000 });
	await expect(
		row
			.getByRole("list", { name: "连接状态" })
			.getByRole("listitem")
			.filter({ hasText: "Codex" }),
	).toContainText("可用", { timeout: 20_000 });
	return { dialog, row, machine };
};

const openMemberPanel = async (page: Page) => {
	const dialog = page.getByRole("dialog", { name: "成员" });
	if (!(await dialog.isVisible())) {
		await page.getByRole("button", { name: /^成员（/ }).click();
		await expect(dialog).toBeVisible();
	}
	return dialog;
};

const agentMemberRow = (panel: Locator, handle: string) =>
	panel
		.getByRole("list", { name: "成员" })
		.getByRole("listitem")
		.filter({ hasText: `@${handle}` });

const hasFileRecursive = (dir: string, filename: string): boolean => {
	if (!existsSync(dir)) return false;
	if (existsSync(join(dir, filename))) return true;
	return readdirSync(dir, { withFileTypes: true }).some(
		(entry) =>
			entry.isDirectory() && hasFileRecursive(join(dir, entry.name), filename),
	);
};

test("two isolated machines collaborate via remote-desk, manual/auto sync, artifacts, acceptance, and host-mount", async ({
	page,
	request,
	people,
	machines,
}) => {
	test.setTimeout(120_000);
	const tempRoot = mkdtempSync(join(tmpdir(), "pupa-e2e-two-machines-"));
	const workspacesRoot1 = join(tempRoot, "machine-1-workspaces");
	const workspacesRoot2 = join(tempRoot, "machine-2-workspaces");
	const mount1Dir = join(tempRoot, "machine-1-mounts", "studio");
	mkdirSync(workspacesRoot1, { recursive: true });
	mkdirSync(workspacesRoot2, { recursive: true });
	mkdirSync(mount1Dir, { recursive: true });
	writeFileSync(
		join(mount1Dir, e2e.collabMountBriefName),
		"Studio Brand Guidelines 2026\n",
	);

	const startedMachines: Array<{ stop(): Promise<void> }> = [];
	try {
		const title = "双机协作方案交付";
		const brief = "Machine 1 起草，Machine 2 审阅修订，人类采纳终稿。";

		// 1. Create a delivery room with ONLY title + brief (no working directory field).
		await page.goto("/");
		await page
			.getByRole("complementary")
			.getByRole("button", { name: "新建交付" })
			.click();
		const newDelivery = page.getByRole("dialog", { name: "新建交付" });
		await expect(newDelivery.getByLabel("工作目录")).toHaveCount(0);
		await newDelivery.getByLabel("标题").fill(title);
		await newDelivery.getByLabel("交付说明").fill(brief);
		await newDelivery.getByRole("button", { name: "创建交付" }).click();
		await expect(newDelivery).toBeHidden();
		await expect(roomTitle(page, title)).toBeVisible();
		await expect(page.locator(".room-header .path")).toHaveCount(0);

		const deliveries = DeliveryList.parse(
			await (await request.get(paths.deliveries)).json(),
		).deliveries;
		const delivery = deliveries.find((item) => item.title === title);
		if (delivery === undefined) {
			throw new Error(`Delivery "${title}" not found after creation.`);
		}

		// 2. Invite Ben to the room.
		const ben = await people.join(delivery, "Ben Okafor");

		// 3. Start Machine 1 (Ben's computer) and Machine 2 (Ana's computer) on disjoint directories.
		const machine1Name = "Ben 的协作电脑";
		const machine2Name = "Ana 的审阅电脑";
		const m1 = await startRegisteredMachine(ben.page, machines, machine1Name, {
			workspacesRoot: workspacesRoot1,
			mounts: [{ name: "studio", dir: mount1Dir }],
		});
		startedMachines.push(m1.machine);
		// 4. Verify Machine 1's declared mount `studio` is visible in MachinesDialog.
		await expect(
			m1.row.getByRole("list", { name: "已授权的本机挂载目录" }),
		).toContainText("studio");
		await m1.dialog.getByRole("button", { name: "完成" }).click();
		await expect(m1.dialog).toBeHidden();

		const m2 = await startRegisteredMachine(page, machines, machine2Name, {
			workspacesRoot: workspacesRoot2,
		});
		startedMachines.push(m2.machine);
		await m2.dialog.getByRole("button", { name: "完成" }).click();
		await expect(m2.dialog).toBeHidden();

		expect(m1.machine.workspacesRoot).not.toBe(m2.machine.workspacesRoot);

		// 5. Ben adds @ben-codex on Machine 1 using remote-desk + manual sync mode.
		await ben.page
			.locator(".room-header")
			.getByRole("button", { name: "添加 Agent" })
			.click();
		const benAdd = ben.page.getByRole("dialog", { name: "添加 Agent" });
		await benAdd.getByRole("radio", { name: "Codex", exact: true }).check();
		await benAdd.getByLabel("名称").fill("Ben 的 Codex");
		await expect(benAdd.getByLabel("提及名")).toHaveValue("ben-codex");
		await benAdd.getByRole("radio", { name: machine1Name }).check();
		const settings = benAdd.locator("summary", { hasText: "高级设置" });
		await settings.click();
		// Also verify `studio` mount is visible in AddAgentDialog.
		await expect(
			benAdd.getByRole("radio", { name: "Pupa 远程工作桌" }),
		).toBeChecked();
		await expect(
			benAdd.getByRole("radio", {
				name: "studio",
				description: /本机挂载目录.*studio/,
			}),
		).toBeVisible();
		await benAdd
			.getByRole("radiogroup", { name: "同步方式" })
			.getByRole("radio", { name: "手动同步" })
			.check();
		await settings.click();
		await expect(settings).toContainText("远程工作桌 · 手动同步");
		await benAdd
			.getByRole("checkbox", {
				name: `我同意交付里的所有人让它在「${machine1Name}」上运行命令`,
			})
			.check();
		await benAdd.getByRole("button", { name: "添加 Agent" }).click();
		await expect(benAdd).toBeHidden();

		// 6. Ana adds @ana-codex on Machine 2 using remote-desk + auto sync mode.
		await page
			.locator(".room-header")
			.getByRole("button", { name: "添加 Agent" })
			.click();
		const anaAdd = page.getByRole("dialog", { name: "添加 Agent" });
		await anaAdd.getByRole("radio", { name: "Codex", exact: true }).check();
		await anaAdd.getByLabel("名称").fill("Ana 的 Codex");
		await expect(anaAdd.getByLabel("提及名")).toHaveValue("ana-codex");
		await anaAdd.getByRole("radio", { name: machine2Name }).check();
		await anaAdd.getByText("高级设置").click();
		await expect(
			anaAdd.getByRole("radio", { name: "Pupa 远程工作桌" }),
		).toBeChecked();
		await expect(
			anaAdd
				.getByRole("radiogroup", { name: "同步方式" })
				.getByRole("radio", { name: /自动同步/ }),
		).toBeChecked();
		await anaAdd
			.getByRole("checkbox", {
				name: `我同意交付里的所有人让它在「${machine2Name}」上运行命令`,
			})
			.check();
		await anaAdd.getByRole("button", { name: "添加 Agent" }).click();
		await expect(anaAdd).toBeHidden();

		// 7. Step A: Manual mode isolation + explicit push sync + autonomous pupa-sync.
		await send(ben.page, `@ben-codex ${e2e.collabDraftTrigger} 起草 Q4 方案`);
		for (const viewer of [ben.page, page]) {
			const group = runGroup(viewer).nth(0);
			await expect(group).toHaveAttribute("data-state", "succeeded", {
				timeout: 25_000,
			});
			await expect(timeline(viewer)).toContainText("outbox/report.md");
		}

		// Verify Machine 1 wrote both private-draft.txt and outbox/report.md locally.
		const m1Workspaces = readdirSync(m1.machine.workspacesRoot).filter(
			(entry) => entry.startsWith(`${idPrefix.workspace}_`),
		);
		expect(m1Workspaces).toHaveLength(1);
		const m1WsPath = join(m1.machine.workspacesRoot, m1Workspaces[0] ?? "");
		expect(
			readFileSync(join(m1WsPath, e2e.collabPrivateDraftName), "utf8"),
		).toBe(e2e.collabPrivateDraftText);
		expect(
			readFileSync(join(m1WsPath, "outbox", e2e.collabReportName), "utf8"),
		).toBe(e2e.collabReportV1);

		// Because syncMode === "manual", report.md MUST NOT be auto-published yet.
		const benArtifactPanel = ben.page.getByRole("region", { name: "房间产物" });
		const anaArtifactPanel = page.getByRole("region", { name: "房间产物" });
		await expect(benArtifactPanel).toContainText("还没有产物");
		await expect(anaArtifactPanel).toContainText("还没有产物");
		await expect(
			timeline(page).locator(
				`article[aria-label="产物 ${e2e.collabReportName}"]`,
			),
		).toHaveCount(0);

		const benPanel = await openMemberPanel(ben.page);
		const anaCodexRow = agentMemberRow(benPanel, "ana-codex");
		await expect(anaCodexRow.getByRole("button", { name: "拉取" })).toHaveCount(
			0,
		);
		await expect(anaCodexRow.getByRole("button", { name: "推送" })).toHaveCount(
			0,
		);
		await expect(anaCodexRow.locator(".workspace-rev")).toHaveCount(0);

		const benCodexRow = agentMemberRow(benPanel, "ben-codex");
		await expect(benCodexRow).toContainText("手动同步");
		await expect(benCodexRow.getByRole("button", { name: "推送" })).toHaveCount(
			0,
		);
		await expect(benCodexRow.locator(".workspace-rev")).toHaveCount(0);
		const benCodexToggle = benCodexRow.getByRole("button", {
			name: /^工作区与同步/,
		});
		await expect(benCodexToggle).toHaveAttribute("aria-expanded", "false");
		await benCodexToggle.click();
		await expect(benCodexToggle).toHaveAttribute("aria-expanded", "true");
		await expect(benCodexRow).toContainText("远程工作桌");
		await expect(
			benCodexRow.getByRole("button", { name: "恢复自动" }),
		).toBeVisible();
		await benCodexRow.getByRole("button", { name: "推送" }).click();

		for (const viewer of [ben.page, page]) {
			const panel = viewer.getByRole("region", { name: "房间产物" });
			await expect(panel).toContainText("1 份产物", { timeout: 20_000 });
			const reportCard = timeline(viewer).locator(
				`article[aria-label="产物 ${e2e.collabReportName}"]`,
			);
			await expect(reportCard).toHaveCount(1);
			await expect(reportCard.first()).toContainText("v1");
		}
		await expect(benCodexRow.locator(".workspace-synced-at")).toContainText(
			"上次同步",
			{ timeout: 20_000 },
		);
		expect(existsSync(join(m1WsPath, "outbox", e2e.collabReportName))).toBe(
			false,
		);
		expect(existsSync(join(m1WsPath, e2e.collabPrivateDraftName))).toBe(true);

		// Also verify autonomous `pupa-sync` fence works while in manual mode.
		await send(
			ben.page,
			`@ben-codex ${e2e.collabDraftTrigger} ${e2e.collabSelfSyncTrigger} 补充纪要并自主同步`,
		);
		for (const viewer of [ben.page, page]) {
			const group = runGroup(viewer).nth(1);
			await expect(group).toHaveAttribute("data-state", "succeeded", {
				timeout: 25_000,
			});
			await expect(timeline(viewer)).toContainText(
				`已写入 ${e2e.collabSelfSyncNoteName} 并触发自主同步。`,
			);
			await expect(timeline(viewer)).not.toContainText("pupa-sync");
			await expect(
				timeline(viewer).locator(
					`article[aria-label="产物 ${e2e.collabSelfSyncNoteName}"]`,
				),
			).toHaveCount(1);
		}
		await expect(anaArtifactPanel).toContainText("2 份产物", {
			timeout: 20_000,
		});

		// 8. Step B: Cross-machine handoff to Machine 2 (zero shared filesystem).
		await send(
			page,
			`@ana-codex ${e2e.collabReviewTrigger} 请审阅 report.md 并产出 v2`,
		);
		for (const viewer of [page, ben.page]) {
			const group = runGroup(viewer).nth(2);
			await expect(group).toHaveAttribute("data-state", "succeeded", {
				timeout: 25_000,
			});
			await expect(timeline(viewer)).toContainText(
				"已读取 inbox/report.md，确认未见私有草稿",
			);
			const reportCards = timeline(viewer).locator(
				`article[aria-label="产物 ${e2e.collabReportName}"]`,
			);
			await expect(reportCards).toHaveCount(2, { timeout: 20_000 });
			await expect(reportCards.nth(1)).toContainText("v2");
		}

		// Confirm Machine 2 received report.md in its own isolated inbox and NEVER saw private-draft.txt.
		const m2Workspaces = readdirSync(m2.machine.workspacesRoot).filter(
			(entry) => entry.startsWith(`${idPrefix.workspace}_`),
		);
		expect(m2Workspaces).toHaveLength(1);
		const m2WsPath = join(m2.machine.workspacesRoot, m2Workspaces[0] ?? "");
		expect(
			readFileSync(join(m2WsPath, "inbox", e2e.collabReportName), "utf8"),
		).toBe(e2e.collabReportV1);
		expect(
			hasFileRecursive(m2.machine.workspacesRoot, e2e.collabPrivateDraftName),
		).toBe(false);

		// 9. Step C: Human-only acceptance (4.4 A) + binary download verification.
		await anaArtifactPanel.getByRole("button", { name: /^房间产物/ }).click();
		const anaReportRow = anaArtifactPanel
			.getByRole("list", { name: "最新产物列表" })
			.getByRole("listitem")
			.filter({ hasText: e2e.collabReportName });
		await expect(anaReportRow).toContainText("v2");
		await anaReportRow.getByRole("button", { name: "采纳为终稿" }).click();

		// Both Ana and Ben see accepted / final badges.
		await expect(anaReportRow).toContainText("已采纳");
		await expect(anaArtifactPanel).toContainText("2 份产物 · 1 份已采纳");
		await expect(benArtifactPanel).toContainText("2 份产物 · 1 份已采纳");
		await benArtifactPanel.getByRole("button", { name: /^房间产物/ }).click();
		await expect(
			benArtifactPanel
				.getByRole("list", { name: "最新产物列表" })
				.getByRole("listitem")
				.filter({ hasText: e2e.collabReportName }),
		).toContainText("已采纳");
		for (const viewer of [page, ben.page]) {
			const v2Card = timeline(viewer)
				.locator(`article[aria-label="产物 ${e2e.collabReportName}"]`)
				.nth(1);
			await expect(v2Card).toContainText("终稿");
		}

		// Verify binary download returns exact v2 bytes for both Ana and Ben.
		const downloadHref = await anaReportRow
			.getByRole("link", { name: "下载" })
			.getAttribute("href");
		expect(downloadHref).toMatch(/\/api\/deliveries\/.*\/artifacts\/art_/);
		const expectedV2 = `${e2e.collabReportV1}${e2e.collabReportV2Suffix}`;
		for (const client of [page.request, ben.page.request]) {
			const downloaded = await client.get(downloadHref ?? "");
			expect(downloaded.status()).toBe(200);
			expect((await downloaded.body()).toString("utf8")).toBe(expectedV2);
		}

		// 10. Step D: Non-admin Ben attaches Machine 1's `host-mount:studio` and raw host paths never leak.
		await ben.page
			.locator(".room-header")
			.getByRole("button", { name: "添加 Agent" })
			.click();
		const mountAdd = ben.page.getByRole("dialog", { name: "添加 Agent" });
		await mountAdd.getByRole("radio", { name: "Codex", exact: true }).check();
		await mountAdd.getByLabel("名称").fill("Ben 的素材助手");
		await mountAdd.getByLabel("提及名").fill("ben-studio");
		await mountAdd.getByRole("radio", { name: machine1Name }).check();
		await settings.click();
		await mountAdd
			.getByRole("radio", {
				name: "studio",
				description: /本机挂载目录.*studio/,
			})
			.check();
		await settings.click();
		await expect(settings).toContainText("本机 · studio · 自动同步");
		await mountAdd
			.getByRole("checkbox", {
				name: `我同意交付里的所有人让它在「${machine1Name}」上运行命令`,
			})
			.check();
		await mountAdd.getByRole("button", { name: "添加 Agent" }).click();
		await expect(mountAdd).toBeHidden();

		const studioRow = agentMemberRow(benPanel, "ben-studio");
		await expect(studioRow).toContainText("本机挂载:studio");

		await send(
			ben.page,
			`@ben-studio ${e2e.collabMountTrigger} 读取素材简报并生成输出`,
		);
		for (const viewer of [ben.page, page]) {
			const group = runGroup(viewer).nth(3);
			await expect(group).toHaveAttribute("data-state", "succeeded", {
				timeout: 25_000,
			});
			await expandRunGroup(group);
			const card = runCard(viewer, "Ben 的素材助手");
			await expect(card).toHaveAttribute("data-state", "succeeded");
			await card.getByRole("button", { name: /^Ben 的素材助手 完成/ }).click();
			await expect(timeline(viewer)).toContainText(
				"Studio Brand Guidelines 2026",
			);
			await expect(timeline(viewer)).toContainText(e2e.collabMountOutputName);
		}

		// Confirm output was written in Ben's mounted local directory.
		expect(
			readFileSync(join(mount1Dir, e2e.collabMountOutputName), "utf8"),
		).toBe("Mounted output: Studio Brand Guidelines 2026\n");

		// Confirm raw host paths NEVER leak in timeline or member panel.
		const forbiddenPaths = [
			mount1Dir,
			realpathSync(mount1Dir),
			workspacesRoot1,
			m1.machine.workspacesRoot,
			workspacesRoot2,
			m2.machine.workspacesRoot,
		];
		for (const viewer of [ben.page, page]) {
			const roomText = (await timeline(viewer).textContent()) ?? "";
			for (const secretPath of forbiddenPaths) {
				expect(roomText).not.toContain(secretPath);
			}
		}
		const panelText = (await benPanel.textContent()) ?? "";
		for (const secretPath of forbiddenPaths) {
			expect(panelText).not.toContain(secretPath);
		}
	} finally {
		for (const machine of startedMachines) await machine.stop();
		rmSync(tempRoot, { recursive: true, force: true });
	}
});
