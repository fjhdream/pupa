import { type APIRequestContext, expect, type Page } from "@playwright/test";
import { AddAgentResponse, Delivery, paths } from "../src/shared/api.ts";

export const createDelivery = async (
	request: APIRequestContext,
	title: string,
): Promise<Delivery> => {
	const response = await request.post(paths.deliveries, { data: { title } });
	expect(response.status()).toBe(201);
	return Delivery.parse(await response.json());
};

export const createRoomWithAgent = async (
	request: APIRequestContext,
	title: string,
): Promise<Delivery> => {
	const delivery = await createDelivery(request, title);
	const response = await request.post(paths.members(delivery.id), {
		data: {
			handle: "claude",
			displayName: "Claude",
			agent: { runner: "claude-code", model: "claude-haiku-5-5" },
		},
	});
	expect(response.status()).toBe(201);
	AddAgentResponse.parse(await response.json());
	return delivery;
};

export const composer = (page: Page) =>
	page.getByRole("textbox", { name: "消息" });

export const send = async (page: Page, text: string) => {
	await composer(page).fill(text);
	await composer(page).press("Enter");
	await expect(composer(page)).toHaveValue("");
};

export const runCard = (page: Page) =>
	page.getByRole("region", { name: /^Claude 的运行/ });

export const timeline = (page: Page) =>
	page.getByRole("log", { name: "交付动态" });
