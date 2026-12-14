import { expect, test } from "@playwright/test";
import { paths, UploadedArtifact } from "../packages/contract/src/web-api.ts";
import { artifactNameHeader } from "../packages/contract/src/workspaces.ts";
import { createDelivery } from "./room.ts";

test("replacing a final version requires fresh confirmation in files and proof", async ({
	page,
	request,
}) => {
	const { id } = await createDelivery(request, "校样");
	const upload = async (data: string) => {
		const response = await request.post(paths.uploadArtifact(id), {
			headers: {
				[artifactNameHeader]: "proof.md",
				"content-type": "text/markdown",
			},
			data,
		});
		return UploadedArtifact.parse(await response.json()).artifact.id;
	};
	const first = await upload("一");
	const second = await upload("二");
	await upload("三");
	await expect(
		await request.post(paths.acceptArtifact(id, first), { data: {} }),
	).toBeOK();
	await page.setViewportSize({ width: 320, height: 640 });
	await page.goto(`/d/${id}`);
	const files = page.getByRole("region", { name: "房间产物" });
	await files.getByRole("button", { name: /交付文件/ }).click();
	const change = files.getByRole("button", { name: /改采纳 v3.*当前终稿 v1/ });
	const dialog = page.getByRole("dialog", { name: "改采纳为终稿？" });
	await change.click();
	await dialog.getByRole("button", { name: "取消" }).click();
	await expect(change).toBeFocused();
	await change.click();
	await expect(dialog).toBeVisible();
	await expect(
		await request.post(paths.acceptArtifact(id, second), { data: {} }),
	).toBeOK();
	await expect(dialog).not.toBeAttached();
	await files.getByRole("button", { name: "预览 proof.md v3" }).click();
	const proof = page.getByRole("dialog", { name: /文件预览/ });
	const replace = proof.getByRole("button", { name: /改采纳 v3.*当前终稿 v2/ });
	await replace.click();
	await expect(dialog).toContainText(/当前终稿为 v2.*改采纳 v3/);
	await page.keyboard.press("Escape");
	await expect(replace).toBeFocused();
	await proof.getByLabel("选择文件版本").selectOption(first);
	await proof.getByRole("button", { name: /改采纳 v1.*当前终稿 v2/ }).click();
	await expect(dialog).toContainText(/当前终稿为 v2.*改采纳 v1/);
	await dialog.getByRole("button", { name: "确认改采纳" }).click();
	await expect(proof.getByText("终稿", { exact: true })).toBeVisible();
});
