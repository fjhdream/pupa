import { expect, test } from "@playwright/test";
import { openMachinesDialog } from "./account.ts";

test.use({ permissions: ["clipboard-read", "clipboard-write"] });

test("a denied clipboard write still copies the machine token and the start command", async ({
	page,
}) => {
	await page.goto("/");
	await page.evaluate(`(() => {
		navigator.clipboard.writeText = () =>
			Promise.reject(new DOMException("Write permission denied.", "NotAllowedError"));
	})()`);
	const dialog = await openMachinesDialog(page);
	await dialog.getByLabel("机器名称").fill("复制用的笔记本");
	await dialog.getByRole("button", { name: "添加机器" }).click();
	const token = dialog.getByRole("textbox", { name: "令牌" });
	await expect(token).toHaveValue(/^pmt_[A-Za-z0-9_-]{43}$/);
	const copyToken = dialog.getByRole("button", { name: "复制令牌" });
	await copyToken.click();
	await expect(copyToken).toHaveText("已复制");
	await expect
		.poll(async () => {
			const copied = await page.evaluate("navigator.clipboard.readText()");
			return copied === (await token.inputValue());
		})
		.toBe(true);

	const copyCommand = dialog.getByRole("button", { name: "复制命令" });
	await copyCommand.click();
	await expect(copyCommand).toHaveText("已复制");
	await expect
		.poll(() => page.evaluate("navigator.clipboard.readText()"))
		.toBe(
			`pnpm -C <Pupa 的代码目录> machine --server ${new URL(page.url()).origin}`,
		);
});
