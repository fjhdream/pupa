import {
	type APIRequestContext,
	expect,
	type Locator,
	type Page,
} from "@playwright/test";
import type { z } from "zod";
import { ApiError } from "../packages/contract/src/errors.ts";
import type { DeliveryId } from "../packages/contract/src/ids.ts";
import {
	type AddAgentRequest,
	AddAgentResponse,
	Delivery,
	paths,
} from "../packages/contract/src/web-api.ts";

export const createDelivery = async (
	request: APIRequestContext,
	title: string,
	extra: { brief?: string } = {},
): Promise<Delivery> => {
	const response = await request.post(paths.deliveries, {
		data: { title, ...extra },
	});
	expect(response.status()).toBe(201);
	return Delivery.parse(await response.json());
};

export const addAgent = async (
	request: APIRequestContext,
	deliveryId: DeliveryId,
	agent: Partial<z.input<typeof AddAgentRequest>> = {},
) => {
	const response = await request.post(paths.agents(deliveryId), {
		data: {
			handle: "claude",
			displayName: "Claude",
			model: "claude-haiku-5-5",
			host: { kind: "server" },
			...agent,
		},
	});
	expect(response.status()).toBe(201);
	return AddAgentResponse.parse(await response.json()).memberId;
};

export const createRoomWithAgent = async (
	request: APIRequestContext,
	title: string,
): Promise<Delivery> => {
	const delivery = await createDelivery(request, title);
	await addAgent(request, delivery.id);
	return delivery;
};

export const composer = (page: Page) =>
	page.getByRole("textbox", { name: "消息" });

export const send = async (page: Page, text: string) => {
	await composer(page).fill(text);
	await composer(page).press("Enter");
	await expect(composer(page)).toHaveValue("");
};

export const runCard = (page: Page, agentName = "Claude") =>
	page.getByRole("region", { name: new RegExp(`^${agentName} 的运行`) });

export const runGroup = (page: Page) =>
	page.getByRole("region", { name: /^\d+ 个 Agent/ });

export const expandRunGroup = async (group: Locator) => {
	const toggle = group.getByRole("button", { name: /^\d+ 个 Agent/ });
	if ((await toggle.getAttribute("aria-expanded")) === "false") {
		await toggle.click();
	}
};

export const clickStop = async (stop: Locator) => {
	const page = stop.page();
	await page.evaluate(`(() => {
		const mark = () => {
			if (document.body.textContent && document.body.textContent.includes("正在停止")) {
				window.__pupaSawStopping = true;
			}
		};
		new MutationObserver(mark).observe(document.body, {
			subtree: true,
			childList: true,
			characterData: true,
		});
		mark();
	})()`);
	await stop.click();
	await expect
		.poll(() => page.evaluate("window.__pupaSawStopping === true"))
		.toBe(true);
};

export const timeline = (page: Page) =>
	page.getByRole("log", { name: "交付动态" });

export const expectUnmentionable = async (
	page: Page,
	deliveryId: DeliveryId,
	agent: { handle: string; badge: string; hint: string },
) => {
	await page.getByRole("button", { name: /^成员（/ }).click();
	const row = page
		.getByRole("dialog", { name: "成员" })
		.getByRole("list", { name: "Agent" })
		.getByRole("listitem")
		.filter({ hasText: `@${agent.handle}` });
	await expect(row.getByText(agent.badge, { exact: true })).toHaveAttribute(
		"title",
		agent.hint,
		{ timeout: 20_000 },
	);

	await composer(page).fill(`@${agent.handle}`);
	const blocked = page
		.getByRole("list", { name: "还不能提及" })
		.getByRole("listitem");
	await expect(blocked).toContainText(`@${agent.handle}`);
	await expect(blocked).toContainText(agent.hint);
	await expect(page.getByRole("listbox", { name: "提及成员" })).toHaveCount(0);

	const draft = `@${agent.handle} 还在吗`;
	await composer(page).fill(draft);
	await expect(page.getByRole("button", { name: "发送" })).toBeDisabled();
	await expect(composer(page)).toHaveAccessibleDescription(agent.hint);
	await composer(page).press("Enter");
	await expect(composer(page)).toHaveValue(draft);

	const refused = await page.request.post(paths.messages(deliveryId), {
		data: { body: draft },
	});
	expect(refused.status()).toBe(409);
	expect(ApiError.parse(await refused.json()).error.code).toBe(
		"program_not_ready",
	);
	await expect(timeline(page)).not.toContainText(draft);
};

export const messageFrom = (page: Page, text: string) =>
	timeline(page).getByRole("article").filter({ hasText: text });

export const roomTitle = (page: Page, title: string) =>
	page.getByRole("heading", { level: 1, name: title, exact: true });

export const shot = (page: Page, name: string) =>
	page.screenshot({ path: `e2e/screenshots/${name}.png`, fullPage: true });
