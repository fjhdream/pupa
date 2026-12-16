import {
	contractHeader,
	contractVersion,
} from "../packages/contract/src/version.ts";
import { expect, test } from "./people.ts";

test("a page the server no longer serves asks to be refreshed, and a refresh recovers", async ({
	page,
}) => {
	const sent: string[] = [];
	await page.route("**/api/session", async (route) => {
		sent.push(route.request().headers()[contractHeader] ?? "none");
		await route.fulfill({
			status: 426,
			contentType: "application/json",
			body: JSON.stringify({
				error: {
					code: "client_outdated",
					message: "This page is too old for this server. Refresh the page.",
				},
			}),
		});
	});
	await page.goto("/");
	const notice = page.getByRole("region", { name: "Pupa 已经更新" });
	await expect(notice).toBeVisible();
	await expect(notice).toContainText("请刷新页面以使用新版本");
	expect(sent[0]).toBe(String(contractVersion.web));

	await page.unroute("**/api/session");
	await notice.getByRole("button", { name: "刷新页面" }).click();
	await expect(notice).toBeHidden();
	await expect(page.getByRole("region", { name: "当前账号" })).toBeVisible();
});
