import { type APIRequestContext, expect, type Page } from "@playwright/test";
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
): Promise<Delivery> => {
	const response = await request.post(paths.deliveries, { data: { title } });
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

export const timeline = (page: Page) =>
	page.getByRole("log", { name: "交付动态" });

export const messageFrom = (page: Page, text: string) =>
	timeline(page).getByRole("article").filter({ hasText: text });

export const roomTitle = (page: Page, title: string) =>
	page.getByRole("heading", { level: 1, name: title, exact: true });

export const shot = (page: Page, name: string) =>
	page.screenshot({ path: `e2e/screenshots/${name}.png`, fullPage: true });
