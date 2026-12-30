import { expect, type Page, test } from "@playwright/test";
import { e2e } from "./contract.ts";
import {
	createRoomWithAgent,
	expandRunGroup,
	messageFrom,
	runGroup,
	send,
	timeline,
} from "./room.ts";

function proposal(page: Page) {
	return page.getByRole("region", { name: "验收标准" });
}

test("an agent proposes a check and the person decides it", async ({
	page,
	request,
}) => {
	const delivery = await createRoomWithAgent(request, "延迟报告的验收");
	await page.goto(`/d/${delivery.id}`);

	await send(page, `@claude ${e2e.checkProposeTrigger}`);
	const run = runGroup(page);
	await expect(run).toHaveAttribute("data-state", "succeeded");
	await expandRunGroup(run);

	// The reply reads as prose: the fence became a row, not raw JSON.
	await expect(messageFrom(page, e2e.checkReplyText)).toBeVisible();
	await expect(messageFrom(page, "pupa-check")).toHaveCount(0);

	const card = proposal(page);
	await expect(card.getByText(e2e.checkTitle)).toBeVisible();
	await expect(card.getByText(e2e.checkCommand)).toBeVisible();
	await expect(timeline(page).getByText("提出 1 条验收标准")).toBeVisible();

	await card
		.getByRole("button", {
			name: `采用验收标准：${e2e.checkTitle}`,
			exact: true,
		})
		.click();
	await expect(card.getByText("已采用")).toBeVisible();
	await expect(card.getByText(e2e.ana.displayName)).toBeVisible();
	await expect(card.getByRole("button", { name: /^采用验收标准/ })).toHaveCount(
		0,
	);

	// The decision is in the room, not in this tab.
	await page.reload();
	await expect(proposal(page).getByText("已采用")).toBeVisible();
});

test("deciding one check leaves another one's request under way", async ({
	page,
	request,
}) => {
	const delivery = await createRoomWithAgent(request, "两条验收");
	await page.goto(`/d/${delivery.id}`);
	await send(
		page,
		`@claude ${e2e.checkProposeTrigger} ${e2e.checkPairTrigger}`,
	);
	const card = proposal(page);
	const accept = card.getByRole("button", {
		name: `采用验收标准：${e2e.checkTitle}`,
		exact: true,
	});
	const declineFirst = card.getByRole("button", {
		name: `不采用验收标准：${e2e.checkTitle}`,
	});
	const declineSecond = card.getByRole("button", {
		name: `不采用验收标准：${e2e.checkPairTitle}`,
	});
	await expect(declineSecond).toBeVisible();

	const release = Promise.withResolvers<void>();
	await page.route(
		`**/api/deliveries/${delivery.id}/checks/*`,
		async (route) => {
			await release.promise;
			await route.continue();
		},
		{ times: 1 },
	);
	await accept.click();
	await expect(accept).toBeDisabled();
	await declineSecond.click();
	await expect(card.getByText("未采用")).toBeVisible();
	await expect(accept).toBeDisabled();
	await expect(declineFirst).toBeDisabled();
	release.resolve();
	await expect(card.getByText("已采用")).toBeVisible();
});
