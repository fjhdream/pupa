import assert from "node:assert/strict";
import { test } from "node:test";
import { api, errorText, isOutdated, onOutdated } from "./api.ts";
import { roomBanner } from "./features/rooms/room-banner.ts";

test("an outdated session and live room direct bundled clients to the app updater", async (t) => {
	let bundled = true;
	Object.defineProperty(globalThis, "document", {
		configurable: true,
		value: {
			querySelector: (selector: string) =>
				bundled && selector === 'meta[name="pupa-desktop"][content="bundled"]'
					? {}
					: null,
		},
	});
	t.after(() => {
		Reflect.deleteProperty(globalThis, "document");
	});
	const changed = t.mock.fn();
	t.after(onOutdated(changed));
	t.mock.method(globalThis, "fetch", async () =>
		Response.json(
			{ error: { code: "client_outdated", message: "Refresh the page." } },
			{ status: 426 },
		),
	);

	const session = await api.session();
	assert.equal(session.ok, false);
	assert.equal(isOutdated(), true);
	assert.equal(changed.mock.callCount(), 1);

	const hint = errorText(session.error);
	assert.match(hint, /检查更新.*重启以更新/);
	assert.doesNotMatch(hint, /刷新/);
	assert.equal(roomBanner("live", true, false), hint);

	bundled = false;
	assert.equal(errorText(session.error), "Pupa 已经更新，请刷新页面。");
});
