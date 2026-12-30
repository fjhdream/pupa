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
	const files = page.getByRole("region", { name: "交付文件" });
	await files.getByRole("button", { name: /交付文件/ }).click();
	const change = files.getByRole("button", { name: "将 v3 设为终稿" });
	const dialog = page.getByRole("dialog", { name: /将 v[13] 设为终稿？/ });
	await change.click();
	await expect(dialog).toContainText(/当前终稿 v1.*新终稿 v3/);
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
	const replace = proof.getByRole("button", { name: "仅采纳 v3" });
	await replace.click();
	await expect(dialog).toContainText(/当前终稿 v2.*新终稿 v3/);
	await page.keyboard.press("Escape");
	await expect(replace).toBeFocused();
	await proof.getByLabel("选择文件版本").selectOption(first);
	await proof.getByRole("button", { name: "将 v1 设为终稿" }).click();
	await expect(dialog).toContainText(/当前终稿 v2.*新终稿 v1/);
	await dialog.getByRole("button", { name: "设为终稿 v1" }).click();
	await expect(proof.getByText("终稿", { exact: true })).toBeVisible();
});

test("a newly published version requires explicit approval of the old file", async ({
	page,
	request,
}) => {
	const { id } = await createDelivery(request, "采纳期间更新");
	async function publish(data: string) {
		const response = await request.post(paths.uploadArtifact(id), {
			headers: {
				[artifactNameHeader]: "proof.md",
				"content-type": "text/markdown",
			},
			data,
		});
		return UploadedArtifact.parse(await response.json()).artifact.id;
	}
	const first = await publish("一");
	await page.goto(`/d/${id}`);
	await page
		.getByRole("log")
		.getByRole("button", { name: "预览 proof.md v1" })
		.click();
	const proof = page.locator(".artifact-proof");
	const url = paths.acceptArtifact(id, first);
	await page.route(
		`**${url}`,
		async (route) => {
			expect(route.request().postDataJSON().expectedLatestArtifactId).toBe(
				first,
			);
			await publish("二");
			await route.continue();
		},
		{ times: 1 },
	);
	const response = page.waitForResponse((res) => res.url().endsWith(url));
	await proof.getByRole("button", { name: "仅采纳 v1" }).click();
	expect((await response).status()).toBe(409);
	await expect(proof.getByRole("alert")).toContainText("请先核对新版 v2。");
	await expect(proof.locator(".proof-stamp")).toHaveCount(0);
	await proof.getByRole("button", { name: "将 v1 设为终稿" }).click();
	const dialog = page.getByRole("dialog", { name: "将 v1 设为终稿？" });
	await expect(dialog.getByRole("button", { name: "取消" })).toBeFocused();
	await dialog.getByRole("button", { name: "设为终稿 v1" }).click();
	await expect(proof.locator(".proof-stamp")).toHaveText("终稿");
});

test("an approval that fails after switching versions is reported on the version it was for", async ({
	page,
	request,
}) => {
	const { id } = await createDelivery(request, "采纳时切换版本");
	const versions: string[] = [];
	for (const data of ["一", "二"]) {
		const response = await request.post(paths.uploadArtifact(id), {
			headers: {
				[artifactNameHeader]: "proof.md",
				"content-type": "text/markdown",
			},
			data,
		});
		versions.push(UploadedArtifact.parse(await response.json()).artifact.id);
	}
	const [first = "", second = ""] = versions;
	await page.goto(`/d/${id}`);
	await page
		.getByRole("log")
		.getByRole("button", { name: "预览 proof.md v2" })
		.click();
	const proof = page.locator(".artifact-proof");
	const version = proof.getByLabel("选择文件版本");
	const release = Promise.withResolvers<void>();
	await page.route("**/artifacts/*/accept", async (route) => {
		await release.promise;
		await route.abort();
	});
	await proof.getByRole("button", { name: "仅采纳 v2" }).click();
	await expect(proof.getByRole("button", { name: "采纳中…" })).toBeDisabled();

	await version.selectOption(first);
	await expect(proof.getByRole("heading", { name: "一" })).toHaveCount(0);
	const failed = page.waitForEvent("requestfailed");
	release.resolve();
	await failed;
	await expect(
		proof.getByRole("button", { name: "将 v1 设为终稿" }),
	).toBeEnabled();
	await expect(proof.getByRole("alert")).toHaveCount(0);
	await version.selectOption(second);
	await expect(proof.getByRole("alert")).toBeVisible();
	await expect(proof.getByRole("button", { name: "仅采纳 v2" })).toBeEnabled();
});
