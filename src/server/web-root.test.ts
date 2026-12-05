import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	contractHeader,
	contractVersion,
} from "../../packages/contract/src/version.ts";
import { paths } from "../../packages/contract/src/web-api.ts";
import { startPupa, tempDir } from "./testing.ts";

test("without a page to serve, the server answers only /api", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	assert.equal(
		(
			await pupa.app.request(paths.session, {
				headers: { [contractHeader]: contractVersion.web },
			})
		).status,
		200,
	);
	assert.equal((await pupa.app.request("/")).status, 404);
});

test("the server serves the page its host names, and a rebuilt page without a restart", async (t) => {
	const root = join(tempDir(), "web");
	mkdirSync(root, { recursive: true });
	writeFileSync(join(root, "index.html"), "<p>first build</p>");
	const pupa = await startPupa({ web: { root } });
	t.after(() => pupa.close());

	const page = async (path: string) => {
		const response = await pupa.app.request(path);
		assert.equal(response.status, 200);
		return response.text();
	};
	assert.equal(await page("/"), "<p>first build</p>");
	assert.equal(await page("/d/dlv_whatever"), "<p>first build</p>");
	assert.equal(
		(
			await pupa.app.request(paths.session, {
				headers: { [contractHeader]: contractVersion.web },
			})
		).status,
		200,
	);

	writeFileSync(join(root, "index.html"), "<p>second build</p>");
	assert.equal(await page("/"), "<p>second build</p>");
});

test("a page folder that was never built is logged, and only /api is served", async (t) => {
	const root = join(tempDir(), "missing-web");
	const pupa = await startPupa({ web: { root } });
	t.after(() => pupa.close());
	assert.equal((await pupa.app.request("/")).status, 404);
	assert.ok(pupa.logged.some((entry) => entry.event === "server.web_missing"));
});
