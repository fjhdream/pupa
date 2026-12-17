import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { Handle } from "../../packages/contract/src/events.ts";
import {
	type ArtifactId,
	type DeliveryId,
	type EditionId,
	type MachineId,
	type MemberId,
	type MessageId,
	newId,
	type RunId,
	type UserId,
} from "../../packages/contract/src/ids.ts";
import {
	ArtifactName,
	type Sha256,
} from "../../packages/contract/src/workspaces.ts";
import { compareHlc, createHybridLogicalClock } from "./hlc.ts";
import type { MeshOp } from "./ops.ts";
import { projectDelivery } from "./projector.ts";

function fakeSha(seed: number): Sha256 {
	return seed.toString(16).padStart(64, "0") as Sha256;
}

function makeFixedId<T extends string>(prefix: string, index: number): T {
	return `${prefix}_${index.toString(36).padStart(16, "0")}` as T;
}

test("PBT: HybridLogicalClock is strictly monotonic under arbitrary tick and receive sequences", () => {
	fc.assert(
		fc.property(
			fc.array(
				fc.oneof(
					fc.record({
						kind: fc.constant("tick" as const),
						deltaMs: fc.integer({ min: -5000, max: 5000 }),
					}),
					fc.record({
						kind: fc.constant("receive" as const),
						deltaMs: fc.integer({ min: -5000, max: 5000 }),
						remoteOffsetMs: fc.integer({ min: -3000, max: 10000 }),
						remoteLogical: fc.integer({ min: 0, max: 50 }),
						remoteNode: fc.constantFrom("node-a", "node-b", "node-c"),
					}),
				),
				{ minLength: 2, maxLength: 60 },
			),
			(steps) => {
				let nowMs = 1_700_000_000_000;
				const clock = createHybridLogicalClock("node-local", {
					now: () => nowMs,
				});
				let prev = clock.tick();
				for (const step of steps) {
					nowMs = Math.max(0, nowMs + step.deltaMs);
					const next =
						step.kind === "tick"
							? clock.tick()
							: clock.receive({
									wallMs: Math.max(0, nowMs + step.remoteOffsetMs),
									logical: step.remoteLogical,
									nodeId: step.remoteNode,
								});
					assert.ok(
						compareHlc(prev, next) < 0,
						`HLC regressed: ${JSON.stringify(prev)} -> ${JSON.stringify(next)}`,
					);
					prev = next;
				}
			},
		),
		{ numRuns: 100 },
	);
});

test("PBT: projectDelivery satisfies Strong Eventual Consistency across all permutations and duplicates", () => {
	const deliveryId = makeFixedId<DeliveryId>("dlv", 1);
	const ownerUserId = makeFixedId<UserId>("usr", 1);
	const ownerMemberId = makeFixedId<MemberId>("mem", 1);
	const guestUserId = makeFixedId<UserId>("usr", 2);
	const guestMemberId = makeFixedId<MemberId>("mem", 2);
	const machineA = makeFixedId<MachineId>("mch", 1);
	const machineB = makeFixedId<MachineId>("mch", 2);

	const opSpecArb = fc.array(
		fc.oneof(
			fc.record({
				kind: fc.constant("message" as const),
				origin: fc.constantFrom("node-a", "node-b", "node-c"),
				wallOffset: fc.integer({ min: 10, max: 5000 }),
				text: fc.string({ minLength: 1, maxLength: 40 }),
			}),
			fc.record({
				kind: fc.constant("artifact" as const),
				origin: fc.constantFrom("node-a", "node-b", "node-c"),
				wallOffset: fc.integer({ min: 10, max: 5000 }),
				name: fc.constantFrom("plan.md", "spec.md", "notes.txt"),
				bytes: fc.integer({ min: 1, max: 4096 }),
			}),
			fc.record({
				kind: fc.constant("agent" as const),
				origin: fc.constantFrom("node-a", "node-b"),
				wallOffset: fc.integer({ min: 10, max: 5000 }),
				handle: fc.constantFrom("claude", "codex"),
			}),
			fc.record({
				kind: fc.constant("context" as const),
				origin: fc.constantFrom("node-a", "node-b"),
				wallOffset: fc.integer({ min: 10, max: 5000 }),
				focus: fc
					.string({ minLength: 1, maxLength: 30 })
					.filter((s) => s.trim() !== ""),
			}),
			fc.record({
				kind: fc.constant("edition" as const),
				origin: fc.constantFrom("node-a", "node-b"),
				wallOffset: fc.integer({ min: 10, max: 5000 }),
				summary: fc
					.string({ minLength: 1, maxLength: 30 })
					.filter((s) => s.trim() !== ""),
			}),
		),
		{ minLength: 2, maxLength: 25 },
	);

	fc.assert(
		fc.property(
			opSpecArb,
			fc.integer({ min: 1, max: 100000 }),
			(specs, seed) => {
				const baseTime = 1_750_000_000_000;
				const seqByOrigin = new Map<string, number>();
				function nextOriginSeq(origin: string): number {
					const next = (seqByOrigin.get(origin) ?? 0) + 1;
					seqByOrigin.set(origin, next);
					return next;
				}

				const ops: MeshOp[] = [
					{
						opId: "mop_0000_created",
						deliveryId,
						originNodeId: "node-a",
						originSeq: nextOriginSeq("node-a"),
						hlc: { wallMs: baseTime, logical: 0, nodeId: "node-a" },
						at: new Date(baseTime).toISOString(),
						payload: {
							kind: "delivery.created",
							delivery: {
								id: deliveryId,
								title: "Multi-Master Delivery",
								brief: "SEC test",
								ownerId: ownerMemberId,
								ownerUserId,
								ownerHandle: Handle.parse("alice"),
								ownerDisplayName: "Alice",
								createdAt: new Date(baseTime).toISOString(),
							},
						},
					},
					{
						opId: "mop_0001_guest",
						deliveryId,
						originNodeId: "node-b",
						originSeq: nextOriginSeq("node-b"),
						hlc: { wallMs: baseTime + 5, logical: 0, nodeId: "node-b" },
						at: new Date(baseTime + 5).toISOString(),
						payload: {
							kind: "member.joined",
							member: {
								id: guestMemberId,
								kind: "human",
								userId: guestUserId,
								handle: Handle.parse("bob"),
								displayName: "Bob",
								role: "member",
							},
						},
					},
				];

				specs.forEach((spec, index) => {
					const wallMs = baseTime + spec.wallOffset;
					const originSeq = nextOriginSeq(spec.origin);
					const opId = `mop_${String(index + 10).padStart(4, "0")}_${spec.origin}`;
					const hlc = { wallMs, logical: index, nodeId: spec.origin };
					const at = new Date(wallMs).toISOString();

					switch (spec.kind) {
						case "message": {
							const body = spec.text.trim() === "" ? "hi" : spec.text;
							ops.push({
								opId,
								deliveryId,
								originNodeId: spec.origin,
								originSeq,
								hlc,
								at,
								payload: {
									kind: "message.posted",
									message: {
										id: makeFixedId<MessageId>("msg", index + 10),
										authorId:
											spec.origin === "node-a" ? ownerMemberId : guestMemberId,
										body,
										mentions: [],
									},
								},
							});
							break;
						}
						case "artifact": {
							const name = ArtifactName.parse(spec.name);
							const sha256 = fakeSha(index + 1);
							ops.push({
								opId,
								deliveryId,
								originNodeId: spec.origin,
								originSeq,
								hlc,
								at,
								payload: {
									kind: "artifact.published",
									artifact: {
										id: makeFixedId<ArtifactId>("art", index + 10),
										lineageKey: name,
										name,
										version: 1,
										parentArtifactId: null,
										source: {
											kind: "file",
											mediaType: "text/markdown",
											bytes: spec.bytes,
											sha256,
										},
										createdBy:
											spec.origin === "node-a" ? ownerMemberId : guestMemberId,
										runId: null,
										workspaceId: null,
									},
									blobSha256: sha256,
								},
							});
							break;
						}
						case "agent": {
							ops.push({
								opId,
								deliveryId,
								originNodeId: spec.origin,
								originSeq,
								hlc,
								at,
								payload: {
									kind: "member.joined",
									member: {
										id: makeFixedId<MemberId>("mem", index + 100),
										kind: "agent",
										handle: Handle.parse(spec.handle),
										displayName: `Agent ${index}`,
										agent: {
											runner: "claude-code",
											model: "claude-sonnet-5-5",
											host: {
												kind: "machine",
												machineId:
													spec.origin === "node-a" ? machineA : machineB,
												machineName:
													spec.origin === "node-a" ? "MacBook" : "LinuxBox",
											},
											permissions: {
												permissionMode: "default",
												permissionPrompts: "none",
												allowRead: [],
												allowDomains: [],
												allowEnv: [],
											},
										},
									},
								},
							});
							break;
						}
						case "context": {
							ops.push({
								opId,
								deliveryId,
								originNodeId: spec.origin,
								originSeq,
								hlc,
								at,
								payload: {
									kind: "context.patched",
									authorId: ownerMemberId,
									patches: [
										{ op: "set", field: "focus", value: spec.focus.trim() },
									],
								},
							});
							break;
						}
						case "edition": {
							ops.push({
								opId,
								deliveryId,
								originNodeId: spec.origin,
								originSeq,
								hlc,
								at,
								payload: {
									kind: "edition.finalized",
									edition: {
										id: makeFixedId<EditionId>("edn", index + 10),
										number: 1,
										summary: spec.summary.trim(),
										artifactIds: [],
										basedOnEditionId: null,
									},
									finalizedBy: ownerMemberId,
									strategy: "manual",
								},
							});
							break;
						}
						default: {
							const unreachable: never = spec;
							void unreachable;
							break;
						}
					}
				});

				// Deterministic shuffle using seed + duplicate injection.
				const reversed = [...ops].reverse();
				const shuffled = [...ops].sort((left, right) => {
					const lh = (left.opId.charCodeAt(4) * 31 + seed) % 97;
					const rh = (right.opId.charCodeAt(4) * 31 + seed) % 97;
					return lh - rh;
				});
				const withDuplicates = [...shuffled, ...ops.slice(0, 3)];

				const p1 = projectDelivery(ops);
				const p2 = projectDelivery(reversed);
				const p3 = projectDelivery(shuffled);
				const p4 = projectDelivery(withDuplicates);

				assert.ok(p1 !== undefined);
				assert.ok(p2 !== undefined);
				assert.ok(p3 !== undefined);
				assert.ok(p4 !== undefined);

				// All permutations and duplicate sets converge to identical events and state.
				assert.deepEqual(p2.events, p1.events);
				assert.deepEqual(p3.events, p1.events);
				assert.deepEqual(p4.events, p1.events);
				assert.deepEqual(p2.delivery, p1.delivery);
				assert.deepEqual(p3.delivery, p1.delivery);
				assert.deepEqual(p4.delivery, p1.delivery);
				assert.equal(p2.opOrderHash, p1.opOrderHash);
				assert.equal(p3.opOrderHash, p1.opOrderHash);
				assert.equal(p4.opOrderHash, p1.opOrderHash);

				// Artifact versions within every lineage must be strictly 1..k without gaps or duplicates.
				const versionsByLineage = new Map<string, number[]>();
				for (const artifact of p1.state.artifacts.values()) {
					const list = versionsByLineage.get(artifact.lineageKey) ?? [];
					list.push(artifact.version);
					versionsByLineage.set(artifact.lineageKey, list);
				}
				for (const versions of versionsByLineage.values()) {
					const sortedVersions = [...versions].sort((a, b) => a - b);
					assert.deepEqual(
						sortedVersions,
						sortedVersions.map((_, idx) => idx + 1),
					);
				}

				// Edition numbers must be strictly 1..m without collisions.
				const editionNumbers = [...p1.state.editions.values()]
					.map((e) => e.number)
					.sort((a, b) => a - b);
				assert.deepEqual(
					editionNumbers,
					editionNumbers.map((_, idx) => idx + 1),
				);

				// Handles across all members must be unique.
				const handles = p1.state.members.map((m) => m.handle);
				assert.equal(new Set(handles).size, handles.length);
			},
		),
		{ numRuns: 80 },
	);
});

test("projectDelivery deduplicates run.queued and tracks remote run.cancel_requested", () => {
	const deliveryId = newId.delivery();
	const ownerId = newId.member();
	const agentId = newId.member();
	const messageId = newId.message();
	const runId: RunId = newId.run();
	const now = "2026-12-16T12:00:00.000Z";
	const baseOps: MeshOp[] = [
		{
			opId: "op1",
			deliveryId,
			originNodeId: "node-a",
			originSeq: 1,
			hlc: { wallMs: 1000, logical: 0, nodeId: "node-a" },
			at: now,
			payload: {
				kind: "delivery.created",
				delivery: {
					id: deliveryId,
					title: "Cancel test",
					brief: "",
					ownerId,
					ownerUserId: newId.user(),
					ownerHandle: Handle.parse("alice"),
					ownerDisplayName: "Alice",
					createdAt: now,
				},
			},
		},
		{
			opId: "op2",
			deliveryId,
			originNodeId: "node-a",
			originSeq: 2,
			hlc: { wallMs: 1001, logical: 0, nodeId: "node-a" },
			at: now,
			payload: {
				kind: "run.queued",
				run: { id: runId, agentId, triggerMessageId: messageId },
			},
		},
		{
			opId: "op3",
			deliveryId,
			originNodeId: "node-b",
			originSeq: 1,
			hlc: { wallMs: 1002, logical: 0, nodeId: "node-b" },
			at: now,
			payload: {
				kind: "run.cancel_requested",
				runId,
				requestedBy: ownerId,
			},
		},
	];
	const projected = projectDelivery(baseOps);
	assert.ok(projected !== undefined);
	assert.equal(projected.state.runs.size, 1);
	assert.equal(projected.cancelRequestedRuns.has(runId), true);
});
