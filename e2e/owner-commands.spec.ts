import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { MachineList, paths } from "../packages/contract/src/web-api.ts";
import { openMachinesDialog } from "./account.ts";
import { e2e } from "./contract.ts";
import { expect, test } from "./people.ts";
import { addAgent, createDelivery, send, shot, timeline } from "./room.ts";

function ask(page: Page) {
	return page.getByRole("region", { name: /^Ana 的 Codex 想用.+的权限运行$/ });
}

test("an agent asks the owner of its computer to push, and only that owner can answer", async ({
	page,
	request,
	people,
	machines,
}) => {
	test.setTimeout(120_000);
	const root = mkdtempSync(join(tmpdir(), "pupa-e2e-owner-commands-"));
	const remote = join(root, "remote.git");
	const gitConfig = join(root, "gitconfig");
	// The remote here is a directory, which git refuses unless its owner agrees.
	writeFileSync(
		gitConfig,
		'[user]\n\tname = Ana\n\temail = ana@example.com\n[protocol "file"]\n\tallow = always\n',
	);
	const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: gitConfig };
	function git(...args: string[]) {
		return execFileSync("git", args, { env: gitEnv, encoding: "utf8" });
	}
	const seed = join(root, "seed");
	git("init", "--quiet", "--bare", "--initial-branch=main", remote);
	git("init", "--quiet", "--initial-branch=main", seed);
	git("-C", seed, "commit", "--quiet", "--allow-empty", "-m", "First");
	git("-C", seed, "push", "--quiet", remote, "main");
	function pushed() {
		return git("-C", remote, "branch", "--format=%(refname:short)")
			.trim()
			.split("\n");
	}

	const delivery = await createDelivery(request, "请主人代跑命令");
	const ben = await people.join(delivery, "Ben Okafor");
	await page.goto(`/d/${delivery.id}`);
	const computer = `Ana 的电脑 ${Date.now().toString(36)}`;
	const dialog = await openMachinesDialog(page);
	await dialog.getByLabel("机器名称").fill(computer);
	await dialog.getByRole("button", { name: "添加机器" }).click();
	const token = await dialog
		.getByRole("textbox", { name: "令牌" })
		.inputValue();
	const command =
		(await dialog
			.getByRole("figure", { name: "启动命令" })
			.locator("pre")
			.textContent()) ?? "";
	const options = {
		workspacesRoot: join(root, "workspaces"),
		env: { GIT_CONFIG_GLOBAL: gitConfig, E2E_REMOTE: remote },
	};
	const machine = await machines.start(command, token, options);
	const row = dialog.getByRole("listitem").filter({ hasText: computer });
	await expect(
		row
			.getByRole("list", { name: "连接状态" })
			.getByRole("listitem")
			.filter({ hasText: "Codex" }),
	).toContainText("可用", { timeout: 20_000 });
	const known = MachineList.parse(
		await (await request.get(paths.machines)).json(),
	).machines;
	const machineId = known.find(({ name }) => name === computer)?.id;
	if (machineId === undefined) throw new Error("The computer is not listed.");
	await dialog.getByRole("button", { name: "完成" }).click();
	await addAgent(request, delivery.id, {
		handle: "ana-codex",
		displayName: "Ana 的 Codex",
		runner: "codex",
		model: "gpt-6.3-astra",
		host: { kind: "machine", machineId, acceptsRoomCommands: true },
	});

	// A yes in time runs the command, and the same run goes on.
	await send(page, `@ana-codex ${e2e.ownerPushTrigger} topic-yes`);
	await expect(ask(page)).toContainText("git push -u origin topic-yes");
	// The same command does something else in another folder.
	await expect(ask(page)).toContainText("在 work/site 目录运行");
	await expect(
		ask(page).getByRole("button", { name: "允许" }),
	).toHaveAccessibleDescription(
		"git push -u origin topic-yes 在 work/site 目录运行",
	);
	await expect(ask(page)).not.toContainText(e2e.ownerPushReason);
	await expect(ask(ben.page)).toContainText("等 Ana Lima 批准");
	await expect(ask(ben.page).getByRole("button", { name: "允许" })).toHaveCount(
		0,
	);
	expect(pushed()).toEqual(["main"]);
	let othersAnswer: number | undefined;
	await page.route(/\/commands\//, async (route) => {
		const sent = route.request();
		const response = await ben.page.request.post(sent.url(), {
			data: sent.postDataJSON(),
		});
		othersAnswer = response.status();
		await route.continue();
	});
	await ask(page).getByRole("button", { name: "允许" }).click();
	await expect(ask(page)).toHaveCount(0);
	await expect(timeline(page)).toContainText(
		"topic-yes: The owner allowed this command and it ran once. Exit code 0.",
	);
	expect(othersAnswer).toBe(403);
	await page.unroute(/\/commands\//);
	expect(pushed()).toEqual(["main", "topic-yes"]);

	// A no leaves the commit on the computer, and the room says so.
	await send(page, `@ana-codex ${e2e.ownerPushTrigger} topic-no`);
	await ask(page).getByRole("button", { name: "详情" }).click();
	await expect(ask(page)).toContainText(e2e.ownerPushReason);
	await expect(ask(page)).toContainText(computer);
	await shot(page, "owner-commands-01-details");
	await ask(page).getByRole("button", { name: "拒绝" }).click();
	await expect(timeline(page)).toContainText(
		"topic-no: The owner refused this command, so it did not run.",
	);
	await expect(timeline(page)).toContainText("1 个提交没推送");
	expect(pushed()).toEqual(["main", "topic-yes"]);

	// Without an answer the run ends and the request stays. A yes given while
	// the computer is away is used once it is back.
	await send(page, `@ana-codex ${e2e.ownerPushTrigger} topic-late`);
	await expect(timeline(page)).toContainText(
		"topic-late: The owner has not answered yet",
		{ timeout: e2e.ownerHoldMs + 15_000 },
	);
	await expect(ask(page)).toContainText("git push -u origin topic-late");
	await shot(page, "owner-commands-02-still-open");
	await machine.stop();
	await expect
		.poll(
			async () =>
				MachineList.parse(
					await (await request.get(paths.machines)).json(),
				).machines.find(({ id }) => id === machineId)?.online,
			{ timeout: 20_000 },
		)
		.toBe(false);
	await ask(page).getByRole("button", { name: "允许" }).click();
	await expect(timeline(page)).toContainText(
		`已允许。「${computer}」上线后继续。`,
	);
	expect(pushed()).toEqual(["main", "topic-yes"]);
	await shot(page, "owner-commands-03-waits-for-the-computer");
	await machines.start(command, token, options);
	await expect(timeline(page)).toContainText(
		"topic-late: The owner allowed this command and it ran once. Exit code 0.",
		{ timeout: 30_000 },
	);
	await expect(ask(page)).toHaveCount(0);
	expect(pushed()).toEqual(["main", "topic-late", "topic-yes"]);
	await shot(page, "owner-commands-04-done");
	rmSync(root, { recursive: true, force: true });
});
