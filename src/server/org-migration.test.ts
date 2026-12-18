import assert from "node:assert/strict";
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import pg from "pg";
import { z } from "zod";
import {
	type DeliveryId,
	newId,
	type UserId,
} from "../../packages/contract/src/ids.ts";
import { Email } from "../../packages/contract/src/web-api.ts";
import { defaultOrgId, type Store } from "./store.ts";
import { openPostgresStore, postgresMigrations } from "./store-postgres.ts";
import { createTestDatabase } from "./test-postgres.ts";

const dirs: string[] = [];
after(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const tempDir = () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-org-migration-"));
	dirs.push(dir);
	return dir;
};

type Raw = {
	rows(sql: string): Promise<unknown[]>;
	script(sql: string): Promise<void>;
	close(): Promise<void>;
};

const versionOf = (name: string) => Number(name.split("_")[0]);
const lock = "LOCK TABLE invites, deliveries IN ACCESS EXCLUSIVE MODE;";
const postgresBackfill = readFileSync(
	join(postgresMigrations, "007_orgs_backfill.sql"),
	"utf8",
)
	.replace(lock, "")
	.trim();
const catchUpAt = postgresBackfill.indexOf("-- The catch-up:");
assert.ok(catchUpAt > 0);
const catchUp = postgresBackfill.slice(catchUpAt);

const drivers: ReadonlyArray<{
	name: string;
	migrations: string;
	backfill: string;
	refusedAt: number;
	create(): Promise<string>;
	open(where: string, migrations?: string): Promise<Store>;
	raw(where: string): Promise<Raw>;
}> = [
	{
		name: "PostgreSQL",
		migrations: postgresMigrations,
		backfill: postgresBackfill,
		refusedAt: 7,
		create: createTestDatabase,
		open: openPostgresStore,
		raw: async (where) => {
			const client = new pg.Client({ connectionString: where });
			await client.connect();
			return {
				rows: async (sql) => (await client.query(sql)).rows,
				script: async (sql) => {
					await client.query(sql);
				},
				close: () => client.end(),
			};
		},
	},
];

const migrationsFolder = (
	{ migrations }: (typeof drivers)[number],
	pick: { before: number } | { edit: (sql: string) => string },
) => {
	const dir = tempDir();
	for (const name of readdirSync(migrations)) {
		const sql = readFileSync(join(migrations, name), "utf8");
		if ("before" in pick) {
			if (versionOf(name) < pick.before) writeFileSync(join(dir, name), sql);
			continue;
		}
		const edited = pick.edit(sql);
		if (sql.includes(catchUp)) assert.notEqual(edited, sql, name);
		writeFileSync(join(dir, name), edited);
	}
	return dir;
};

const at = (minute: number) =>
	new Date(Date.UTC(2026, 9, 1, 9, minute)).toISOString();

type Person = { id: UserId; name: string; admin: boolean };
type Room = { id: DeliveryId; title: string; seated: Person[] };

const team = () => {
	const person = (name: string, admin = false): Person => ({
		id: newId.user(),
		name,
		admin,
	});
	const [ana, bo, cy, di, ed, fay, gus, hal] = [
		person("ana"),
		person("bo", true),
		person("cy"),
		person("di"),
		person("ed"),
		person("fay"),
		person("gus"),
		person("hal"),
	];
	const room = (title: string, seated: Person[]): Room => ({
		id: newId.delivery(),
		title,
		seated,
	});
	const launch = room("launch", [bo, ana, fay]);
	const pricing = room("pricing", [ana, cy]);
	const support = room("support", [cy, di, fay]);
	return {
		ana,
		bo,
		cy,
		launch,
		pricing,
		support,
		people: [ana, bo, cy, di, ed, fay, gus, hal],
		rooms: [
			launch,
			pricing,
			support,
			room("hiring", [di, ed]),
			room("retro", [bo, fay]),
			room("empty", []),
		],
	};
};
type Team = ReturnType<typeof team>;

const seedSql = (people: Team) => {
	const statements = people.people.map(
		(person, index) =>
			`INSERT INTO users (id, email, display_name, password_hash, is_admin, created_at)
			VALUES ('${person.id}', '${person.name}@example.com', '${person.name}', 'hash', ${person.admin ? "TRUE" : "FALSE"}, '${at(index + 1)}');`,
	);
	people.rooms.forEach((room, index) => {
		const members = room.seated.map((person, seat) => ({
			id: newId.member(),
			kind: "human",
			userId: person.id,
			handle: person.name,
			displayName: person.name,
			role: seat === 0 ? "owner" : "member",
		}));
		statements.push(
			`INSERT INTO deliveries (id, title, brief, workspace_dir, owner_id, created_at)
			VALUES ('${room.id}', '${room.title}', '', '/work/${room.title}', '${members[0]?.id ?? newId.member()}', '${at(20 + index)}');`,
		);
		members.forEach((member, seat) => {
			statements.push(
				`INSERT INTO events (delivery_id, seq, at, payload)
				VALUES ('${room.id}', ${seat + 1}, '${at(30)}', '${JSON.stringify({ kind: "member.joined", member })}');`,
				`INSERT INTO room_members (delivery_id, member_id, kind, user_id, handle, display_name, role, agent_json, joined_seq)
				VALUES ('${room.id}', '${member.id}', 'human', '${member.userId}', '${member.handle}', '${member.displayName}', '${member.role}', NULL, ${seat + 1});`,
			);
		});
	});
	const invite = (
		token: string,
		room: Room,
		by: Person,
		acceptedAt: string | null,
	) =>
		`INSERT INTO invites (token_hash, delivery_id, email, created_by, created_at, expires_at, accepted_at)
		VALUES ('${token}', '${room.id}', '${token}@example.com', '${by.id}', '${at(40)}', '2099-01-01T00:00:00.000Z', ${acceptedAt === null ? "NULL" : `'${acceptedAt}'`});`;
	statements.push(
		invite("from-the-admin", people.launch, people.bo, null),
		invite("from-a-member", people.pricing, people.ana, null),
		invite("accepted", people.support, people.cy, at(41)),
	);
	return statements.join("\n");
};

const openableBefore = async (raw: Raw) => {
	const Row = z.object({ user_id: z.string(), delivery_id: z.string() });
	const openable = new Map<string, string[]>();
	for (const row of await raw.rows(
		"SELECT m.user_id, d.id AS delivery_id FROM deliveries d JOIN room_members m ON m.delivery_id = d.id AND m.kind = 'human'",
	)) {
		const { user_id, delivery_id } = Row.parse(row);
		openable.set(user_id, [...(openable.get(user_id) ?? []), delivery_id]);
	}
	for (const ids of openable.values()) ids.sort();
	return openable;
};

const differences = async (
	store: Store,
	{ people, rooms }: Team,
	before: Map<string, string[]>,
) => {
	const found = {
		access: [] as string[],
		membership: [] as string[],
		deliveries: [] as string[],
	};
	for (const person of people) {
		const opens = (await store.deliveriesForUser(person.id))
			.map(({ id }) => id)
			.sort();
		if (!isDeepStrictEqual(opens, before.get(person.id) ?? [])) {
			found.access.push(person.name);
		}
		const expected = [
			{
				id: defaultOrgId,
				name: "默认团队",
				role: person.admin ? "owner" : "member",
				capabilities: ["server_agents"],
			},
		];
		if (!isDeepStrictEqual(await store.orgsOf(person.id), expected)) {
			found.membership.push(person.name);
		}
	}
	for (const room of rooms) {
		if ((await store.delivery(room.id))?.orgId !== defaultOrgId) {
			found.deliveries.push(room.title);
		}
	}
	return found;
};

const noDifferences = { access: [], membership: [], deliveries: [] };

const orgRows = async (raw: Raw) => ({
	orgs: await raw.rows("SELECT * FROM orgs ORDER BY id"),
	members: await raw.rows("SELECT * FROM org_members ORDER BY org_id, user_id"),
	capabilities: await raw.rows(
		"SELECT * FROM org_capabilities ORDER BY org_id, capability",
	),
	deliveries: await raw.rows("SELECT id, org_id FROM deliveries ORDER BY id"),
});

const highestMigration = async (raw: Raw) =>
	z
		.object({ version: z.coerce.number() })
		.parse(
			(
				await raw.rows("SELECT max(version) AS version FROM schema_migrations")
			)[0],
		).version;

test("008 repeats only the catch-up, and Postgres locks invites before deliveries first", () => {
	assert.ok(
		readFileSync(
			join(postgresMigrations, "008_orgs_contract.sql"),
			"utf8",
		).startsWith(`${lock}\n\n${catchUp}\n\n`),
	);
	for (const name of [
		"006_orgs.sql",
		"007_orgs_backfill.sql",
		"008_orgs_contract.sql",
	]) {
		const statements = readFileSync(join(postgresMigrations, name), "utf8")
			.split("\n")
			.filter((line) => line.trim() !== "" && !line.startsWith("--"));
		assert.equal(statements[0], lock, name);
	}
});

for (const driver of drivers) {
	const latestVersion = Math.max(
		...readdirSync(driver.migrations)
			.filter((file) => file.endsWith(".sql"))
			.map(versionOf),
	);
	describe(`the org migration on ${driver.name}`, () => {
		const beforeOrgs = async (people: Team) => {
			const where = await driver.create();
			await (
				await driver.open(where, migrationsFolder(driver, { before: 6 }))
			).close();
			const raw = await driver.raw(where);
			try {
				await raw.script(seedSql(people));
				return { where, before: await openableBefore(raw) };
			} finally {
				await raw.close();
			}
		};

		test("every person opens the same deliveries as before, all inside the default org", async () => {
			const people = team();
			const { where, before } = await beforeOrgs(people);
			assert.deepEqual(
				before,
				new Map(
					people.people.flatMap((person) => {
						const seatedIn = people.rooms
							.filter((room) => room.seated.includes(person))
							.map((room) => room.id)
							.sort();
						return seatedIn.length === 0 ? [] : [[person.id, seatedIn]];
					}),
				),
			);
			const raw = await driver.raw(where);
			const invites = await raw.rows(
				"SELECT * FROM invites ORDER BY token_hash",
			);
			await raw.close();

			const beforeDrop = await driver.open(
				where,
				migrationsFolder(driver, { before: 16 }),
			);
			await beforeDrop.close();

			const preDropRaw = await driver.raw(where);
			try {
				const rows = await orgRows(preDropRaw);
				await preDropRaw.script(driver.backfill);
				assert.deepEqual(await orgRows(preDropRaw), rows);
			} finally {
				await preDropRaw.close();
			}

			const store = await driver.open(where);
			assert.deepEqual(await differences(store, people, before), noDifferences);
			await store.close();

			const migrated = await driver.raw(where);
			try {
				assert.deepEqual(
					await migrated.rows("SELECT * FROM invites ORDER BY token_hash"),
					invites,
				);
			} finally {
				await migrated.close();
			}
		});

		test("the acceptance index picks up existing artifacts and only top-level acceptance events", async () => {
			const people = team();
			const { where } = await beforeOrgs(people);
			const before = driver.name === "PostgreSQL" ? 10 : 8;
			const previous = migrationsFolder(driver, { before });
			await (await driver.open(where, previous)).close();
			const room = people.launch.id;
			const artifact = newId.artifact();
			const raw = await driver.raw(where);
			try {
				await raw.script(`
					INSERT INTO room_artifacts (id, delivery_id, lineage_key, name, version,
						media_type, bytes, sha256, object_key, created_by, created_at)
					VALUES ('${artifact}', '${room}', 'a.md', 'a.md', 1,
						'text/markdown', 1, '${"a".repeat(64)}', 'private', '${newId.member()}', '${at(31)}');
					INSERT INTO events (delivery_id, seq, at, payload) VALUES
						('${room}', 4, '${at(32)}', '{"lineageKey":"a.md", "kind": "artifact.accepted", "artifactId":"${artifact}"}'),
						('${room}', 5, '${at(33)}', '{"kind":"message.posted","nested":{"kind":"artifact.accepted"},"lineageKey":"a.md"}'),
						('${room}', 6, '${at(34)}', 'invalid json'),
						('${room}', 7, '${at(35)}', '{"kind":"message.posted","body":"\\u0000"}');
				`);
			} finally {
				await raw.close();
			}
			const store = await driver.open(where);
			try {
				const list = await store.deliveriesForUser(people.bo.id);
				assert.equal(list.find(({ id }) => id === room)?.reviewStatus, "final");
			} finally {
				await store.close();
			}
		});

		test("an empty database gets the default org, dated by the migration, holding server agents and nobody yet", async () => {
			const where = await driver.create();
			const opening = Date.now();
			await (await driver.open(where)).close();
			const opened = Date.now();
			const raw = await driver.raw(where);
			try {
				const orgs = z
					.array(
						z.object({
							id: z.literal(defaultOrgId),
							name: z.literal("默认团队"),
							created_at: z.iso.datetime(),
						}),
					)
					.length(1)
					.parse(await raw.rows("SELECT id, name, created_at FROM orgs"));
				const made = Date.parse(orgs[0]?.created_at ?? "");
				assert.ok(opening - 1000 <= made && made <= opened + 1000, `${made}`);
				assert.deepEqual(
					(await raw.rows("SELECT capability FROM org_capabilities")).map(
						(row) => z.object({ capability: z.string() }).parse(row).capability,
					),
					["server_agents"],
				);
				assert.deepEqual(await raw.rows("SELECT user_id FROM org_members"), []);
			} finally {
				await raw.close();
			}
		});

		test("a backfill that skips one person is reported", async () => {
			const people = team();
			const { where, before } = await beforeOrgs(people);
			const from =
				"FROM orgs CROSS JOIN users\nWHERE orgs.id = 'org_0000000000000000'";
			const store = await driver.open(
				where,
				migrationsFolder(driver, {
					edit: (sql) =>
						sql.replaceAll(from, `${from} AND users.id <> '${people.cy.id}'`),
				}),
			);
			try {
				assert.deepEqual(await differences(store, people, before), {
					...noDifferences,
					membership: ["cy"],
				});
			} finally {
				await store.close();
			}
		});

		const fileSupport =
			(people: Team, orgId: string, prelude = "") =>
			(sql: string) =>
				sql.replaceAll(
					"UPDATE deliveries SET org_id = 'org_0000000000000000'\n",
					`${prelude}UPDATE deliveries SET org_id = '${orgId}' WHERE id = '${people.support.id}' AND org_id IS NULL;\nUPDATE deliveries SET org_id = 'org_0000000000000000'\n`,
				);

		test("a backfill that files one delivery in another org is reported", async () => {
			const people = team();
			const { where, before } = await beforeOrgs(people);
			const stray = "org_0000000000000001";
			const store = await driver.open(
				where,
				migrationsFolder(driver, {
					edit: fileSupport(
						people,
						stray,
						`INSERT INTO orgs (id, name, created_at) VALUES ('${stray}', 'stray', '${at(0)}') ON CONFLICT (id) DO NOTHING;\n`,
					),
				}),
			);
			try {
				assert.deepEqual(await differences(store, people, before), {
					...noDifferences,
					deliveries: ["support"],
				});
			} finally {
				await store.close();
			}
		});

		test("a backfill that files one delivery in an org that does not exist is refused", async () => {
			const people = team();
			const { where } = await beforeOrgs(people);
			await assert.rejects(
				driver.open(
					where,
					migrationsFolder(driver, {
						edit: fileSupport(people, "org_zzzzzzzzzzzzzzzz"),
					}),
				),
			);
			const raw = await driver.raw(where);
			try {
				assert.equal(await highestMigration(raw), driver.refusedAt);
			} finally {
				await raw.close();
			}
		});

		test("a capability this version does not know is left out, not an error", async () => {
			const where = await driver.create();
			const first = await driver.open(where);
			const owner = {
				id: newId.user(),
				email: Email.parse("owner@example.com"),
				displayName: "owner",
			};
			await first.insertUserIfAbsent(
				{ user: owner, passwordHash: "hash" },
				at(1),
				{ orgId: defaultOrgId, role: "owner" },
			);
			await first.close();
			const raw = await driver.raw(where);
			await raw.script(
				`INSERT INTO org_capabilities (org_id, capability, granted_at) VALUES ('${defaultOrgId}', 'retired_power', '${at(2)}')`,
			);
			await raw.close();

			const store = await driver.open(where);
			try {
				assert.deepEqual(
					(await store.orgsOf(owner.id)).map((org) => org.capabilities),
					[["server_agents"]],
				);
			} finally {
				await store.close();
			}
		});

		if (driver.name === "PostgreSQL") {
			test("008 a release after 007 files what a node without orgs wrote and leaves real orgs alone", async () => {
				const { where } = await beforeOrgs(team());
				const ivy = {
					id: newId.user(),
					email: Email.parse("ivy@example.com"),
					displayName: "ivy",
				};
				const acme = { id: newId.org(), name: "acme", createdAt: at(50) };
				const released = await driver.open(
					where,
					migrationsFolder(driver, { before: 8 }),
				);
				await released.close();

				const kit = newId.user();
				const stray = newId.delivery();
				const old = await driver.raw(where);
				try {
					await old.script(
						`INSERT INTO users (id, email, display_name, password_hash, is_admin, created_at)
						VALUES ('${ivy.id}', 'ivy@example.com', 'ivy', 'hash', FALSE, '${at(50)}');
						INSERT INTO orgs (id, name, created_at)
						VALUES ('${acme.id}', 'acme', '${at(50)}');
						INSERT INTO org_members (org_id, user_id, role, created_at)
						VALUES ('${acme.id}', '${ivy.id}', 'owner', '${at(50)}');
						DELETE FROM org_capabilities WHERE org_id = '${defaultOrgId}' AND capability = 'server_agents';
						INSERT INTO users (id, email, display_name, password_hash, is_admin, created_at)
						VALUES ('${kit}', 'kit@example.com', 'kit', 'hash', FALSE, '${at(52)}');
						INSERT INTO deliveries (id, title, brief, workspace_dir, owner_id, created_at)
						VALUES ('${stray}', 'stray', '', '/work/stray', '${newId.member()}', '${at(53)}');`,
					);
				} finally {
					await old.close();
				}

				const store = await driver.open(where);
				try {
					assert.deepEqual(
						{
							ivy: await store.orgsOf(ivy.id),
							kit: await store.orgsOf(kit),
							stray: (await store.delivery(stray))?.orgId,
						},
						{
							ivy: [
								{ id: acme.id, name: "acme", role: "owner", capabilities: [] },
							],
							kit: [
								{
									id: defaultOrgId,
									name: "默认团队",
									role: "member",
									capabilities: [],
								},
							],
							stray: defaultOrgId,
						},
					);
				} finally {
					await store.close();
				}
				const raw = await driver.raw(where);
				try {
					assert.equal(await highestMigration(raw), latestVersion);
				} finally {
					await raw.close();
				}
			});

			test("016 drops cluster_setup and users.is_admin while preserving existing accounts and team memberships", async () => {
				const where = await driver.create();
				const prior = await driver.open(
					where,
					migrationsFolder(driver, { before: 16 }),
				);
				await prior.close();
				const ownerId = newId.user();
				const orgId = newId.org();
				const rawBefore = await driver.raw(where);
				try {
					await rawBefore.script(
						`INSERT INTO cluster_setup (id, code, created_at) VALUES ('gw-1', 'ABCD-EFGH-JKLM', '${at(1)}');
						INSERT INTO users (id, email, display_name, password_hash, is_admin, created_at)
						VALUES ('${ownerId}', 'keep@example.com', 'Keep Owner', 'hash-keep', TRUE, '${at(2)}');
						INSERT INTO orgs (id, name, created_at) VALUES ('${orgId}', 'Keep Team', '${at(2)}');
						INSERT INTO org_members (org_id, user_id, role, created_at) VALUES ('${orgId}', '${ownerId}', 'owner', '${at(2)}');`,
					);
				} finally {
					await rawBefore.close();
				}

				const upgraded = await driver.open(where);
				try {
					const account = await upgraded.accountById(ownerId);
					assert.deepEqual(account, {
						user: {
							id: ownerId,
							email: Email.parse("keep@example.com"),
							displayName: "Keep Owner",
						},
						passwordHash: "hash-keep",
					});
					assert.deepEqual(await upgraded.orgsOf(ownerId), [
						{ id: orgId, name: "Keep Team", role: "owner", capabilities: [] },
					]);
				} finally {
					await upgraded.close();
				}

				const rawAfter = await driver.raw(where);
				try {
					assert.equal(await highestMigration(rawAfter), latestVersion);
					const setupTable = await rawAfter.rows(
						"SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = 'cluster_setup'",
					);
					assert.deepEqual(setupTable, []);
					const isAdminCol = await rawAfter.rows(
						"SELECT column_name FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'is_admin'",
					);
					assert.deepEqual(isAdminCol, []);
				} finally {
					await rawAfter.close();
				}
			});
		}
	});
}
