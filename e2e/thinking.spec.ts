import type { Locator, Page } from "@playwright/test";
import type { DeliveryId } from "../packages/contract/src/ids.ts";
import {
	contractQuery,
	contractVersion,
} from "../packages/contract/src/version.ts";
import { paths } from "../packages/contract/src/web-api.ts";
import { openMachinesDialog } from "./account.ts";
import { expect, test } from "./people.ts";
import { composer, createDelivery } from "./room.ts";

const mark = (root: Locator, name: "gauge" | "bolt" | "brackets") =>
	root.locator(`svg use[href$="#${name}"]`);

const choice = (root: Locator, name: string) =>
	root.getByRole("radio", { name, exact: true }).locator("xpath=..");

const memberLabel = (page: Page, handle: string) =>
	page
		.getByRole("dialog", { name: "成员" })
		.getByRole("listitem")
		.filter({ hasText: `@${handle}` })
		.locator(".thinking-label");

const openMembers = (page: Page) =>
	page.getByRole("button", { name: /^成员（/ }).click();

const postedJson = async (
	page: Page,
	path: string,
	action: () => Promise<void>,
) => {
	const sent = page.waitForRequest(
		(call) => call.method() === "POST" && call.url().includes(path),
	);
	await action();
	return (await sent).postDataJSON() as unknown;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const queuedThinking = async (
	page: Page,
	deliveryId: DeliveryId,
	count: number,
) => {
	const url = `${paths.events(deliveryId)}?after=0&${contractQuery}=${contractVersion.web}`;
	const found: unknown = await page.evaluate(`(async () => {
		const source = new EventSource(${JSON.stringify(url)});
		const found = [];
		try {
			await new Promise((resolve) => {
				const timer = setTimeout(() => resolve(undefined), 8000);
				source.onmessage = (message) => {
					const event = JSON.parse(message.data);
					if (event.kind !== "run.queued") return;
					found.push(event.run && "thinking" in event.run ? event.run.thinking : null);
					if (found.length >= ${count}) {
						clearTimeout(timer);
						resolve(undefined);
					}
				};
			});
		} finally {
			source.close();
		}
		return found;
	})()`);
	if (!Array.isArray(found)) throw new Error("queued runs were not a list");
	return found;
};

test("Claude shows effort and ultracode on the row, in the member list, and in @", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "Claude 的思考");
	await page.setViewportSize({ width: 1280, height: 1800 });
	await page.goto(`/d/${delivery.id}`);
	await page
		.locator(".room-header")
		.getByRole("button", { name: "添加 Agent" })
		.click();
	const dialog = page.getByRole("dialog", { name: "添加 Agent" });
	await dialog.getByText("高级设置").click();
	const effort = dialog.getByRole("button", { name: /思考强度/ });
	const ultracode = dialog.getByRole("button", { name: /超级编码/ });
	await expect(effort).toHaveAccessibleName("思考强度 medium");
	await expect(mark(effort, "gauge")).toBeVisible();
	await expect(ultracode).toHaveAccessibleName("超级编码 off");
	await expect(mark(ultracode, "brackets")).toHaveCount(0);
	await expect(dialog.getByRole("button", { name: /速度/ })).toHaveCount(0);

	await effort.click();
	await expect(
		dialog.getByRole("radio", { name: "medium", exact: true }),
	).toBeChecked();
	await expect(mark(choice(dialog, "high"), "gauge")).toBeVisible();
	await dialog.getByRole("radio", { name: "high", exact: true }).check();
	await expect(effort).toHaveAccessibleName("思考强度 high");

	await ultracode.click();
	await expect(
		dialog.getByRole("radio", { name: "off", exact: true }),
	).toBeChecked();
	await expect(choice(dialog, "off").locator("svg")).toHaveCount(0);
	await expect(mark(choice(dialog, "ultracode"), "brackets")).toBeVisible();
	await dialog.getByRole("radio", { name: "ultracode", exact: true }).check();
	await expect(ultracode).toHaveAccessibleName("超级编码 ultracode");
	await expect(mark(ultracode, "brackets")).toBeVisible();

	const added = await postedJson(page, paths.agents(delivery.id), () =>
		dialog.getByRole("button", { name: "添加 Agent" }).click(),
	);
	expect(added).toMatchObject({
		runner: "claude-code",
		thinking: { runner: "claude-code", effort: "high", ultracode: true },
	});
	await expect(dialog).toBeHidden();

	await openMembers(page);
	const saved = memberLabel(page, "claude");
	await expect(saved).toHaveText("high · ultracode");
	await expect(mark(saved, "gauge")).toBeVisible();
	await expect(mark(saved, "brackets")).toBeVisible();

	await composer(page).fill("@");
	const option = page
		.getByRole("listbox", { name: "提及成员" })
		.getByRole("option")
		.filter({ hasText: "@claude" });
	const mentioned = option.locator(".thinking-label");
	await expect(mentioned).toHaveText("high · ultracode");
	await expect(mark(mentioned, "gauge")).toBeVisible();
	await expect(mark(mentioned, "brackets")).toBeVisible();
});

test("Codex keeps a this-send effort on the queued run, and Grok CLI submits no thinking", async ({
	page,
	request,
	machines,
}) => {
	test.setTimeout(60_000);
	const delivery = await createDelivery(request, "Codex 的思考");
	await page.setViewportSize({ width: 1280, height: 1800 });
	await page.goto(`/d/${delivery.id}`);

	const machineName = "这台笔记本";
	const machinesDialog = await openMachinesDialog(page);
	await machinesDialog.getByLabel("机器名称").fill(machineName);
	await machinesDialog.getByRole("button", { name: "添加机器" }).click();
	const token = await machinesDialog
		.getByRole("textbox", { name: "令牌" })
		.inputValue();
	const command =
		(await machinesDialog
			.getByRole("figure", { name: "启动命令" })
			.locator("pre")
			.textContent()) ?? "";
	process.env.PUPA_E2E_CURSOR_LOGGED_IN = "1";
	try {
		await machines.start(command, token);
	} finally {
		delete process.env.PUPA_E2E_CURSOR_LOGGED_IN;
	}
	const machineRow = machinesDialog
		.getByRole("listitem")
		.filter({ hasText: machineName });
	const program = (name: string) =>
		machineRow
			.getByRole("list", { name: "连接状态" })
			.getByRole("listitem")
			.filter({ hasText: name });
	await expect(program("Codex")).toContainText("可用");
	await expect(program("Grok CLI")).toContainText("可用");
	await machinesDialog.getByRole("button", { name: "完成" }).click();

	await page
		.locator(".room-header")
		.getByRole("button", { name: "添加 Agent" })
		.click();
	const dialog = page.getByRole("dialog", { name: "添加 Agent" });
	await dialog.getByRole("radio", { name: "Codex", exact: true }).check();
	await expect(dialog.getByLabel("名称")).toHaveValue("Codex");
	const model = dialog.getByLabel("模型");
	await dialog.getByRole("radio", { name: machineName }).check();
	await expect(model.getByRole("option")).toHaveText([
		"GPT-6.3 Astra（默认）",
		"gpt-7-test",
	]);
	await model.selectOption("gpt-7-test");
	await dialog.getByText("高级设置").click();
	const effort = dialog.getByRole("button", { name: /思考强度/ });
	const speed = dialog.getByRole("button", { name: /速度/ });
	await expect(effort).toHaveAccessibleName("思考强度");
	await expect(mark(effort, "gauge")).toHaveCount(0);
	await expect(speed).toHaveAccessibleName("速度");
	await expect(mark(speed, "bolt")).toHaveCount(0);
	await expect(dialog.getByRole("button", { name: /超级编码/ })).toHaveCount(0);

	await effort.click();
	for (const id of ["low", "medium", "high", "xhigh", "max"]) {
		await expect(
			dialog.getByRole("radio", { name: id, exact: true }),
		).not.toBeChecked();
	}
	await expect(mark(choice(dialog, "high"), "gauge")).toBeVisible();
	await dialog.getByRole("radio", { name: "high", exact: true }).check();
	await expect(effort).toHaveAccessibleName("思考强度 high");
	await expect(mark(effort, "gauge")).toBeVisible();

	await speed.click();
	await expect(
		dialog.getByRole("radio", { name: "关", exact: true }),
	).toBeChecked();
	await expect(choice(dialog, "关").locator("svg")).toHaveCount(0);
	await expect(mark(choice(dialog, "fast"), "bolt")).toBeVisible();
	await expect(mark(choice(dialog, "ultrafast"), "bolt")).toBeVisible();
	await dialog.getByRole("radio", { name: "fast", exact: true }).check();
	await expect(speed).toHaveAccessibleName("速度 fast");
	await expect(mark(speed, "bolt")).toBeVisible();

	await dialog
		.getByRole("checkbox", {
			name: `我同意交付里的所有人让它在「${machineName}」上运行命令`,
		})
		.check();
	const added = await postedJson(page, paths.agents(delivery.id), () =>
		dialog.getByRole("button", { name: "添加 Agent" }).click(),
	);
	expect(added).toMatchObject({
		runner: "codex",
		model: "gpt-7-test",
		thinking: {
			runner: "codex",
			modelReasoningEffort: "high",
			serviceTier: "fast",
		},
	});
	await expect(dialog).toBeHidden();

	await openMembers(page);
	const saved = memberLabel(page, "codex");
	await expect(saved).toHaveText("high · fast");
	await expect(mark(saved, "gauge")).toBeVisible();
	await expect(mark(saved, "bolt")).toBeVisible();

	await composer(page).fill("@");
	const option = page
		.getByRole("listbox", { name: "提及成员" })
		.getByRole("option")
		.filter({ hasText: "@codex" });
	const mentioned = option.locator(".thinking-label");
	await expect(mentioned).toHaveText("high · fast");
	await expect(mark(mentioned, "gauge")).toBeVisible();
	await expect(mark(mentioned, "bolt")).toBeVisible();

	await composer(page).fill("@codex 看一下");
	const once = page.locator(".mention-once");
	const onceEffort = once.getByRole("button", { name: /思考强度/ });
	await expect(once).toContainText("这一次 · Codex");
	await expect(onceEffort).toHaveAccessibleName("思考强度 high");
	await expect(once.getByRole("button", { name: /速度/ })).toHaveAccessibleName(
		"速度 fast",
	);
	await onceEffort.click();
	await once.getByRole("radio", { name: "xhigh", exact: true }).check();
	await expect(onceEffort).toHaveAccessibleName("思考强度 xhigh");

	const sent = await postedJson(page, paths.messages(delivery.id), () =>
		composer(page).press("Enter"),
	);
	expect(sent).toMatchObject({
		thinking: [
			{
				thinking: {
					runner: "codex",
					modelReasoningEffort: "xhigh",
					serviceTier: "fast",
				},
			},
		],
	});
	await expect(composer(page)).toHaveValue("");
	await expect(saved).toHaveText("high · fast");

	await page
		.locator(".room-header")
		.getByRole("button", { name: "添加 Agent" })
		.click();
	await dialog.getByRole("radio", { name: "Grok CLI", exact: true }).check();
	await dialog.getByRole("radio", { name: machineName }).check();
	await expect(model.getByRole("option")).toHaveText([
		"Grok 4.7（默认）",
		"Grok 4.7 Build Fast",
	]);
	await model.selectOption("grok-4.7-build-fast");
	await dialog.getByText("高级设置").click();
	await expect(dialog.getByRole("button", { name: /思考强度/ })).toHaveCount(0);
	await expect(dialog.getByRole("button", { name: /速度/ })).toHaveCount(0);
	await expect(dialog.getByRole("button", { name: /超级编码/ })).toHaveCount(0);
	await expect(dialog.getByText("思考与速度")).toHaveCount(0);
	await dialog
		.getByRole("checkbox", {
			name: `我同意交付里的所有人让它在「${machineName}」上运行命令`,
		})
		.check();
	const cursorAdded = await postedJson(page, paths.agents(delivery.id), () =>
		dialog.getByRole("button", { name: "添加 Agent" }).click(),
	);
	expect(isRecord(cursorAdded)).toBe(true);
	if (!isRecord(cursorAdded)) return;
	expect(cursorAdded.runner).toBe("cursor");
	expect(cursorAdded.model).toBe("grok-4.7-build-fast");
	expect(cursorAdded).not.toHaveProperty("thinking");
	await expect(dialog).toBeHidden();

	await expect(memberLabel(page, "grok")).toHaveCount(0);

	await composer(page).fill("@grok 看一下");
	await expect(page.locator(".mention-once")).toHaveCount(0);
	const cursorSent = await postedJson(page, paths.messages(delivery.id), () =>
		composer(page).press("Enter"),
	);
	expect(isRecord(cursorSent)).toBe(true);
	if (!isRecord(cursorSent)) return;
	expect(cursorSent).not.toHaveProperty("thinking");
	await expect(composer(page)).toHaveValue("");

	const queued = await queuedThinking(page, delivery.id, 2);
	expect(queued).toEqual([
		{
			runner: "codex",
			modelReasoningEffort: "xhigh",
			serviceTier: "fast",
		},
		null,
	]);
});
