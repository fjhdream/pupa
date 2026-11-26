import type { Page } from "@playwright/test";

export const accountRegion = (page: Page) =>
	page.getByRole("region", { name: "当前账号" });

export const accountMenu = (page: Page) =>
	page.getByRole("dialog", { name: "账号菜单" });

export const openAccountMenu = async (page: Page) => {
	const account = accountRegion(page);
	if (!(await accountMenu(page).isVisible())) {
		await account.getByRole("button").click();
	}
	return account;
};
