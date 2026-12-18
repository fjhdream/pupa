import { expect, test } from "@playwright/test";
import { createDelivery } from "./room.ts";

test("adding an agent offers current models for each CLI", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "模型选择");
	await page.goto(`/d/${delivery.id}`);
	await page
		.locator(".room-header")
		.getByRole("button", { name: "添加 Agent" })
		.click();
	const dialog = page.getByRole("dialog", { name: "添加 Agent" });
	const select = dialog.getByLabel("模型");
	for (const [program, value] of [
		["Codex", "gpt-6.3-astra"],
		["Grok CLI", "grok-4.7-build-fast"],
		["Antigravity CLI", "gemini-pro-orchestrator-neon"],
		["Claude Code", "opus"],
	] as const) {
		await dialog.getByRole("radio", { name: program, exact: true }).check();
		const options = await select
			.locator("option")
			.evaluateAll((items) => items.map((item) => item.getAttribute("value")));
		expect.soft(options, program).toContain(value);
		if (options.includes(value)) {
			await select.selectOption(value);
			await expect(select).toHaveValue(value);
		}
	}
});
