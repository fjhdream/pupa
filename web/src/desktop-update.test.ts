import assert from "node:assert/strict";
import { test } from "node:test";

test("an outdated session and live room direct bundled clients to the app updater", async (t) => {
	const hint = "检查更新并重启以更新。";
	Object.defineProperty(globalThis, "document", {
		configurable: true,
		value: {
			querySelector: (selector: string) =>
				selector === 'meta[name="pupa-desktop"]'
					? { dataset: { hint, title: "桌面更新" } }
					: null,
		},
	});
	t.after(() => {
		Reflect.deleteProperty(globalThis, "document");
	});
	const { api, errorText, isOutdated, onOutdated } = await import("./api.ts");
	const { roomBanner } = await import("./features/rooms/room-banner.ts");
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

	assert.equal(errorText(session.error), hint);
	assert.equal(roomBanner("live", true, false), hint);
});
