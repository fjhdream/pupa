import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "@pupa/contract/ids.ts";
import {
	InviteToken,
	invitePagePath,
	orgInvitePagePath,
	orgPagePath,
} from "@pupa/contract/web-api.ts";
import { deliveryHref, parseRoute } from "./route.ts";

test("reads a delivery link back into the same delivery", () => {
	const id = newId.delivery();
	assert.deepEqual(parseRoute(deliveryHref(id)), { kind: "delivery", id });
	assert.deepEqual(parseRoute(`${deliveryHref(id)}/`), {
		kind: "delivery",
		id,
	});
});

test("treats a malformed delivery id as an unknown delivery", () => {
	assert.deepEqual(parseRoute("/d/nope"), { kind: "unknown-delivery" });
});

test("reads an org page link back into the same org", () => {
	const id = newId.org();
	assert.deepEqual(parseRoute(orgPagePath(id)), { kind: "org", id });
	assert.deepEqual(parseRoute(`${orgPagePath(id)}/`), { kind: "org", id });
});

test("treats a malformed org id as an unknown org", () => {
	assert.deepEqual(parseRoute("/o/nope"), { kind: "unknown-org" });
});

test("reads an invite link back into its token", () => {
	const token = InviteToken.parse(`inv_${"a".repeat(43)}`);
	assert.deepEqual(parseRoute(invitePagePath(token)), {
		kind: "invite",
		to: "delivery",
		token,
	});
});

test("reads an org invite link back into its token", () => {
	const token = InviteToken.parse(`inv_${"b".repeat(43)}`);
	assert.deepEqual(parseRoute(orgInvitePagePath(token)), {
		kind: "invite",
		to: "org",
		token,
	});
	assert.deepEqual(parseRoute("/join/inv_short"), {
		kind: "unknown-invite",
		to: "org",
	});
});

test("treats a malformed invite token as an unknown invite", () => {
	assert.deepEqual(parseRoute("/invite/inv_short"), {
		kind: "unknown-invite",
		to: "delivery",
	});
});

test("sends every other path home", () => {
	assert.deepEqual(parseRoute("/"), { kind: "home" });
	assert.deepEqual(parseRoute("/settings"), { kind: "home" });
});
