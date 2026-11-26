import {
	type APIRequestContext,
	expect,
	type Locator,
	type Page,
} from "@playwright/test";
import type { z } from "zod";
import {
	type AddAgentRequest,
	AddAgentResponse,
	Delivery,
	paths,
} from "../src/shared/api.ts";
import type { DeliveryId } from "../src/shared/ids.ts";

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

export const messageFrom = (page: Page, text: string) =>
	timeline(page).getByRole("article").filter({ hasText: text });

export const roomTitle = (page: Page, title: string) =>
	page.getByRole("heading", { level: 1, name: title, exact: true });

export const shot = (page: Page, name: string) =>
	page.screenshot({ path: `e2e/screenshots/${name}.png`, fullPage: true });
