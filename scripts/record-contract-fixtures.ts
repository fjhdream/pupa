// Records wire samples for the current contract version:
// packages/contract/src/fixtures/<client>/<major>.<minor>.json.
// A file that already exists is never overwritten, because a released
// version's samples must stay as they were. Run it after a MINOR or MAJOR bump:
//   pnpm contract:record
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TimelineEvent } from "../packages/contract/src/events.ts";
import { fixtureName } from "../packages/contract/src/fixtures/read.ts";
import { newId } from "../packages/contract/src/ids.ts";
import { imageNameHeader } from "../packages/contract/src/images.ts";
import {
	machineApi,
	machinePaths,
} from "../packages/contract/src/machine-api.ts";
import { defaultClaudePermissions } from "../packages/contract/src/permissions.ts";
import { readyReport } from "../packages/contract/src/programs.ts";
import { pathOf } from "../packages/contract/src/route.ts";
import {
	contractHeader,
	contractVersion,
	version,
} from "../packages/contract/src/version.ts";
import { paths, webApi } from "../packages/contract/src/web-api.ts";
import {
	artifactNameHeader,
	artifactSummaryHeader,
	MountName,
	Sha256,
} from "../packages/contract/src/workspaces.ts";
import type { AgentRunner } from "../src/runtime/runner.ts";
import { createScriptedRunner } from "../src/runtime/runners/scripted.ts";
import {
	clientFor,
	collect,
	createDelivery,
	eventually,
	finishedRuns,
	json,
	openEvents,
	openReadyMachine,
	password,
	sessionCookieOf,
	startPupa,
	tempDir,
} from "../src/server/testing.ts";

const fixtures = fileURLToPath(
	new URL("../packages/contract/src/fixtures/", import.meta.url),
);

type Samples = Record<string, unknown[]>;
const web = {
	requests: {} as Samples,
	replies: {} as Samples,
	events: [] as TimelineEvent[],
};

const keep = (into: Samples, name: string, value: unknown) => {
	into[name] = [...(into[name] ?? []), value];
};

const recorded = async (
	name: keyof typeof webApi,
	response: Promise<Response>,
	body?: unknown,
) => {
	const answer = await response;
	assert.ok(answer.ok, `${name} answered ${answer.status}`);
	if (body !== undefined) keep(web.requests, name, body);
	const text = await answer.clone().text();
	if (text !== "") keep(web.replies, name, JSON.parse(text));
	return answer;
};

// One check a person can agree to, proposed the way an agent proposes one.
const checkFence = [
	"先把验收写下来，再动手。",
	"```pupa-check",
	JSON.stringify({
		checks: [
			{
				// The sample runs for real when the room agrees to it, so it names
				// a command that decides the same thing on every machine.
				title: "工作区里有交付目录",
				command: "test -d .",
			},
		],
	}),
	"```",
].join("\n");

const scripted = createScriptedRunner();
const runner: AgentRunner = async (request, emit) =>
	request.prompt.includes("验收")
		? { reply: checkFence }
		: scripted(request, emit);

const dataDir = tempDir();
const pupa = await startPupa({
	runner,
	dataDir,
	orgSignup: true,
	// The sample needs the agent to read as offline. The live grace is two
	// minutes, which is longer than this script waits. Nor does it wait for an
	// owner who does not answer.
	limits: { disconnectGraceMs: 2_000, ownerCommandHoldMs: 0 },
});
// The samples go into the repository, so they name a neutral data directory
// in place of this machine's temporary one.
const neutral = (text: string) =>
	[realpathSync(dataDir), dataDir].reduce(
		(result, local) => result.replaceAll(local, "/srv/pupa/data"),
		text,
	);
try {
	const { app } = pupa;
	const anonymous = clientFor(app);
	await recorded("session", anonymous.get(paths.session));

	const firstTeam = {
		email: "ana@example.com",
		displayName: "Ana Lima",
		password,
		orgName: "Ana 的团队",
	};
	const ana = clientFor(
		app,
		sessionCookieOf(
			await recorded(
				"signup",
				anonymous.post(paths.signup, firstTeam),
				firstTeam,
			),
		),
	);
	await recorded("session", ana.get(paths.session));
	const login = { email: "ana@example.com", password };
	await recorded("login", anonymous.post(paths.login, login), login);

	const deliveryRequest = { title: "Ship the beta", brief: "周五前发布内测版" };
	const delivery = await createDelivery(ana, deliveryRequest);
	keep(web.requests, "createDelivery", deliveryRequest);
	keep(web.replies, "createDelivery", delivery);
	await recorded("deliveries", ana.get(paths.deliveries));

	for (const agent of [
		{
			handle: "claude",
			displayName: "Claude",
			model: "claude-haiku-5-5",
			host: { kind: "server" },
		},
		{
			handle: "helper",
			displayName: "Helper",
			runner: "claude-code",
			model: "claude-sonnet-5-5",
			host: { kind: "server" },
			permissions: defaultClaudePermissions,
			workspace: {
				backing: { kind: "remote-desk" as const },
				syncMode: "auto" as const,
			},
		},
	]) {
		await recorded(
			"addAgent",
			ana.post(paths.agents(delivery.id), agent),
			agent,
		);
	}
	await recorded("agentReadiness", ana.get(paths.agentReadiness(delivery.id)));

	const message = {
		body: "@claude 看一下工作目录",
		clientMessageId: newId.clientMessage(),
	};
	await recorded(
		"postMessage",
		ana.post(paths.messages(delivery.id), message),
		message,
	);
	const receipt = {
		body: "",
		clientMessageId: message.clientMessageId,
		checkOnly: true,
	};
	await recorded(
		"postMessage",
		ana.post(paths.messages(delivery.id), receipt),
		receipt,
	);
	const png = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
		"base64",
	);
	const claimRequest = {
		name: "点.png",
		mediaType: "image/png" as const,
		bytes: png.byteLength,
	};
	const createdClaim = webApi.createImageUpload.reply.parse(
		await json(
			await recorded(
				"createImageUpload",
				ana.post(paths.createImageUpload(delivery.id), claimRequest),
				claimRequest,
			),
		),
	);
	const claimPut = await app.request(createdClaim.upload.url, {
		method: createdClaim.upload.method,
		headers: createdClaim.upload.headers,
		body: png,
	});
	assert.ok(claimPut.ok, `claim PUT answered ${claimPut.status}`);
	const completedClaim = webApi.completeImageUpload.reply.parse(
		await json(
			await recorded(
				"completeImageUpload",
				ana.post(paths.completeImageUpload(delivery.id, createdClaim.image.id)),
			),
		),
	);
	await ana.delete(paths.deleteImage(delivery.id, completedClaim.image.id));

	const uploaded = webApi.uploadImage.reply.parse(
		await json(
			await recorded(
				"uploadImage",
				Promise.resolve(
					app.request(paths.uploadImage(delivery.id), {
						method: "POST",
						headers: {
							cookie: ana.cookie ?? "",
							[contractHeader]: contractVersion.web,
							"content-type": "image/png",
							[imageNameHeader]: encodeURIComponent("点.png"),
						},
						body: png,
					}),
				),
			),
		),
	);
	const withImage = {
		body: "看这张图",
		images: [uploaded.image.id],
		imageOrder: [uploaded.image.id],
		clientMessageId: newId.clientMessage(),
		sync: { pull: true, push: false },
	};
	await recorded(
		"postMessage",
		ana.post(paths.messages(delivery.id), withImage),
		withImage,
	);
	const promoteBody = {
		summary: "从聊天附件收录",
		expectedLatestSourceId: null,
	};
	await recorded(
		"promoteImage",
		ana.post(paths.promoteImage(delivery.id, uploaded.image.id), promoteBody),
		promoteBody,
	);
	const withReused = {
		body: "再次引用这张图",
		reusedImages: [uploaded.image.id],
		clientMessageId: newId.clientMessage(),
	};
	await recorded(
		"postMessage",
		ana.post(paths.messages(delivery.id), withReused),
		withReused,
	);
	const initialEvents = await collect(
		await openEvents(ana, delivery.id),
		finishedRuns(1),
	);
	const claudeJoined = initialEvents.find(
		(event) =>
			event.kind === "member.joined" &&
			event.member.kind === "agent" &&
			event.member.handle === "claude",
	);
	assert.ok(
		claudeJoined?.kind === "member.joined" &&
			claudeJoined.member.kind === "agent" &&
			claudeJoined.member.agent.workspace !== undefined,
		"claude agent joined with a workspace",
	);
	const serverWorkspaceId = claudeJoined.member.agent.workspace.id;

	const artifactBytes = Buffer.from(
		"# 内测发布清单\n\n- 验证工作区同步\n",
		"utf8",
	);
	const createArtifactReq = {
		name: "方案.md",
		mediaType: "text/markdown",
		bytes: artifactBytes.byteLength,
		summary: "内测发布清单",
	};
	const createdArtifactUpload = webApi.createArtifactUpload.reply.parse(
		await json(
			await recorded(
				"createArtifactUpload",
				ana.post(paths.createArtifactUpload(delivery.id), createArtifactReq),
				createArtifactReq,
			),
		),
	);
	await pupa.objectStore.putObject(
		pupa.objectStore.stagingArtifactKey(
			delivery.id,
			createdArtifactUpload.artifactId,
		),
		artifactBytes,
		"text/markdown",
	);
	await recorded(
		"completeArtifactUpload",
		ana.post(
			paths.completeArtifactUpload(
				delivery.id,
				createdArtifactUpload.artifactId,
			),
			createArtifactReq,
		),
		createArtifactReq,
	);

	const uploadedArtifact = webApi.uploadArtifact.reply.parse(
		await json(
			await recorded(
				"uploadArtifact",
				Promise.resolve(
					app.request(paths.uploadArtifact(delivery.id), {
						method: "POST",
						headers: {
							cookie: ana.cookie ?? "",
							[contractHeader]: contractVersion.web,
							"content-type": "text/markdown",
							[artifactNameHeader]: encodeURIComponent("方案.md"),
							[artifactSummaryHeader]: encodeURIComponent("内测发布清单"),
						},
						body: artifactBytes,
					}),
				),
			),
		),
	);
	const downloadedArtifact = await ana.get(
		paths.downloadArtifact(delivery.id, uploadedArtifact.artifact.id),
	);
	assert.ok(
		downloadedArtifact.ok,
		`downloadArtifact answered ${downloadedArtifact.status}`,
	);
	assert.equal(await downloadedArtifact.text(), artifactBytes.toString("utf8"));

	const acceptRequest = {
		note: "确认作为正式版本",
		expectedLatestArtifactId: uploadedArtifact.artifact.id,
	};
	await recorded(
		"acceptArtifact",
		ana.post(
			paths.acceptArtifact(delivery.id, uploadedArtifact.artifact.id),
			acceptRequest,
		),
		acceptRequest,
	);

	const codeDeliverableRequest = {
		lineageKey: "code/pr-418",
		name: "PR #418",
		source: {
			kind: "code-ref" as const,
			provider: "github" as const,
			repo: "org/pupa",
			ref: "feat/delivery-editions",
			commitSha: "8f3a1c2",
			prNumber: 418,
			url: "https://github.com/org/pupa/pull/418",
			diffStat: { files: 11, additions: 342, deletions: 89 },
		},
		summary: "补齐显式版次定稿与多形态交付物",
	};
	const codeDeliverable = webApi.createDeliverable.reply.parse(
		await json(
			await recorded(
				"createDeliverable",
				ana.post(paths.createDeliverable(delivery.id), codeDeliverableRequest),
				codeDeliverableRequest,
			),
		),
	);
	const checkDeliverableRequest = {
		lineageKey: "check/server-tests",
		name: "Server tests",
		source: {
			kind: "check" as const,
			command: "pnpm test:server",
			status: "passed" as const,
			summary: "All tests passed",
		},
	};
	const checkDeliverable = webApi.createDeliverable.reply.parse(
		await json(
			await recorded(
				"createDeliverable",
				ana.post(paths.createDeliverable(delivery.id), checkDeliverableRequest),
				checkDeliverableRequest,
			),
		),
	);
	const linkDeliverableRequest = {
		lineageKey: "link/staging",
		name: "Staging preview",
		source: {
			kind: "link" as const,
			url: "https://staging.example.com/beta",
			category: "deploy" as const,
		},
	};
	await recorded(
		"createDeliverable",
		ana.post(paths.createDeliverable(delivery.id), linkDeliverableRequest),
		linkDeliverableRequest,
	);
	const decisionDeliverableRequest = {
		lineageKey: "decision/release-window",
		name: "Release window",
		source: {
			kind: "decision" as const,
			statement: "周五中午前面向内部 20 人开启内测。",
		},
	};
	await recorded(
		"createDeliverable",
		ana.post(paths.createDeliverable(delivery.id), decisionDeliverableRequest),
		decisionDeliverableRequest,
	);

	const reviewReq = { summary: "请核对首版交付印本" };
	await recorded(
		"requestReview",
		ana.post(paths.requestReview(delivery.id), reviewReq),
		reviewReq,
	);

	const finalizeReq = {
		summary: "内测首版正式定稿",
		artifactIds: [
			uploadedArtifact.artifact.id,
			codeDeliverable.artifact.id,
			checkDeliverable.artifact.id,
		],
		expectedEditionNumber: 0,
	};
	const finalized = webApi.finalizeEdition.reply.parse(
		await json(
			await recorded(
				"finalizeEdition",
				ana.post(paths.finalizeEdition(delivery.id), finalizeReq),
				finalizeReq,
			),
		),
	);
	await recorded("deliveries", ana.get(paths.deliveries));

	const reopenReq = {
		fromEditionId: finalized.edition.id,
		reason: "根据内测反馈准备第 2 版修订",
	};
	await recorded(
		"reopenDelivery",
		ana.post(paths.reopenDelivery(delivery.id), reopenReq),
		reopenReq,
	);

	const policyRequest = { syncMode: "manual" as const };
	await recorded(
		"updateWorkspacePolicy",
		ana.post(
			paths.updateWorkspacePolicy(delivery.id, serverWorkspaceId),
			policyRequest,
		),
		policyRequest,
	);
	const syncServerRequest = { direction: "both" as const };
	await recorded(
		"syncWorkspace",
		ana.post(
			paths.syncWorkspace(delivery.id, serverWorkspaceId),
			syncServerRequest,
		),
		syncServerRequest,
	);

	const patch = {
		patches: [
			{ op: "set", field: "goal", value: "周五中午前发布内测版" },
			{ op: "append", field: "constraints", value: "不能动正式环境" },
		],
		base: { goal: "", constraints: [] },
	};
	await recorded(
		"patchContext",
		ana.post(paths.context(delivery.id), patch),
		patch,
	);

	const toBo = { email: "bo@example.com" };
	const created = await recorded(
		"createInvite",
		ana.post(paths.invites(delivery.id), toBo),
		toBo,
	);
	const { token } = webApi.createInvite.reply.parse(await json(created));
	await recorded("invite", anonymous.get(paths.invite(token)));
	const signup = { displayName: "Bo", password };
	const bo = clientFor(
		app,
		sessionCookieOf(
			await recorded(
				"signupWithInvite",
				anonymous.post(paths.signupWithInvite(token), signup),
				signup,
			),
		),
	);
	await recorded("invite", anonymous.get(paths.invite(token)));

	const second = await createDelivery(ana, { title: "Write the docs" });
	const again = await ana.post(paths.invites(second.id), toBo);
	const { token: secondToken } = webApi.createInvite.reply.parse(
		await json(again),
	);
	await recorded("acceptInvite", bo.post(paths.acceptInvite(secondToken)));

	await recorded("orgs", ana.get(paths.orgs));
	const team = { name: "设计组" };
	const org = webApi.createOrg.reply.parse(
		await json(await recorded("createOrg", ana.post(paths.orgs, team), team)),
	);
	const orgDelivery = { title: "改版首页", brief: "" };
	await recorded(
		"createOrgDelivery",
		ana.post(paths.orgDeliveries(org.id), orgDelivery),
		orgDelivery,
	);
	await recorded("orgDeliveries", ana.get(paths.orgDeliveries(org.id)));
	const toCy = { email: "cy@example.com", role: "member" };
	const { token: cyToken } = webApi.createOrgInvite.reply.parse(
		await json(
			await recorded(
				"createOrgInvite",
				ana.post(paths.orgInvites(org.id), toCy),
				toCy,
			),
		),
	);
	await recorded("orgInvite", anonymous.get(paths.orgInvite(cyToken)));
	const cySignup = { displayName: "Cy", password };
	await recorded(
		"signupWithOrgInvite",
		anonymous.post(paths.signupWithOrgInvite(cyToken), cySignup),
		cySignup,
	);
	await recorded("orgInvite", anonymous.get(paths.orgInvite(cyToken)));
	const boAsAdmin = { email: "bo@example.com", role: "admin" };
	const { token: boToken } = webApi.createOrgInvite.reply.parse(
		await json(
			await recorded(
				"createOrgInvite",
				ana.post(paths.orgInvites(org.id), boAsAdmin),
				boAsAdmin,
			),
		),
	);
	await recorded("acceptOrgInvite", bo.post(paths.acceptOrgInvite(boToken)));
	await recorded("orgs", bo.get(paths.orgs));
	await recorded("orgMembers", ana.get(paths.orgMembers(org.id)));
	const newTeam = {
		email: "dee@example.com",
		displayName: "Dee",
		password,
		orgName: "Dee 的工作室",
	};
	await recorded("signup", anonymous.post(paths.signup, newTeam), newTeam);

	const machine = { name: "laptop" };
	const createdMachine = webApi.createMachine.reply.parse(
		await json(
			await recorded(
				"createMachine",
				ana.post(paths.machines, machine),
				machine,
			),
		),
	);
	await recorded("machines", ana.get(paths.machines));
	// An agent added while its machine is connected, then left behind when the
	// machine disconnects, so readiness lists it as offline.
	const disconnect = await openReadyMachine(app, createdMachine.token);
	const onLaptop = {
		handle: "laptop-codex",
		displayName: "Laptop Codex",
		runner: "codex",
		model: "gpt-6.3-astra",
		host: {
			kind: "machine",
			machineId: createdMachine.machine.id,
			acceptsRoomCommands: true,
		},
	};
	await recorded(
		"addAgent",
		ana.post(paths.agents(delivery.id), onLaptop),
		onLaptop,
	);
	const laptopEvents = await collect(
		await openEvents(ana, delivery.id),
		(events) =>
			events.some(
				(event) =>
					event.kind === "member.joined" &&
					event.member.kind === "agent" &&
					event.member.handle === "laptop-codex",
			),
	);
	const laptopJoined = laptopEvents.find(
		(event) =>
			event.kind === "member.joined" &&
			event.member.kind === "agent" &&
			event.member.handle === "laptop-codex",
	);
	assert.ok(
		laptopJoined?.kind === "member.joined" &&
			laptopJoined.member.kind === "agent" &&
			laptopJoined.member.agent.workspace !== undefined,
		"laptop-codex agent joined with a workspace",
	);
	const machineWorkspaceId = laptopJoined.member.agent.workspace.id;
	const syncMachineRequest = { direction: "pull" as const };
	await recorded(
		"syncWorkspace",
		ana.post(
			paths.syncWorkspace(delivery.id, machineWorkspaceId),
			syncMachineRequest,
		),
		syncMachineRequest,
	);
	await disconnect();
	await eventually(async () => {
		const readiness = webApi.agentReadiness.reply.parse(
			await json(await ana.get(paths.agentReadiness(delivery.id))),
		);
		return readiness.blocked.length > 0;
	}, "the laptop's agent shows as blocked");
	await recorded("agentReadiness", ana.get(paths.agentReadiness(delivery.id)));
	await recorded("messagePage", ana.get(paths.messagePage(delivery.id)));
	await recorded("stepPage", ana.get(paths.stepPage(delivery.id)));
	const change = { current: password, next: `${password} again` };
	await recorded("changePassword", ana.post(paths.password, change), change);

	// An agent on a member's computer asks for a command. Nobody answers in
	// time, and the late yes starts the run that uses it.
	const studio = webApi.createMachine.reply.parse(
		await json(await ana.post(paths.machines, { name: "studio" })),
	);
	const studioConnection = newId.machineConnection();
	async function asStudio(path: string, body: unknown): Promise<unknown> {
		const response = await app.request(path, {
			method: "POST",
			headers: {
				authorization: `Bearer ${studio.token}`,
				[contractHeader]: contractVersion.machine,
				"content-type": "application/json",
			},
			body: JSON.stringify(body),
		});
		assert.ok(response.ok, `${path} answered ${response.status}`);
		return response.status === 204 ? undefined : json(response);
	}
	async function studioJob() {
		const pulled = machineApi.pull.reply.parse(
			await asStudio(machinePaths.pull, {
				connectionId: studioConnection,
				freeSlots: 1,
				waitMs: 0,
			}),
		);
		const [job] = pulled.jobs;
		assert.equal(job?.ownerCommands, true);
		return job;
	}
	await asStudio(machinePaths.heartbeat, {
		connectionId: studioConnection,
		register: true,
		contractVersion: contractVersion.machine,
		programs: readyReport(),
	});
	const onStudio = await ana.post(paths.agents(delivery.id), {
		handle: "studio-claude",
		displayName: "Studio Claude",
		model: "claude-haiku-5-5",
		host: {
			kind: "machine",
			machineId: studio.machine.id,
			acceptsRoomCommands: true,
		},
	});
	assert.equal(onStudio.status, 201);
	await ana.post(paths.messages(delivery.id), {
		body: "@studio-claude 改完开个 PR",
	});
	const askingJob = await studioJob();
	const command = {
		id: newId.ownerCommand(),
		command: "git push -u origin feat/beta",
		reason: "把分支推上去，好开 PR",
		cwd: "pupa",
	};
	const unpushed = [{ path: "pupa", branch: "feat/beta", commits: 2 }];
	async function askStudio(
		job: Awaited<ReturnType<typeof studioJob>>,
		asked: typeof command,
	) {
		const reply = await asStudio(
			pathOf(machineApi.command, { runId: job.runId }),
			{ command: asked, epoch: job.epoch },
		);
		return machineApi.command.reply.parse(reply).answer;
	}
	assert.equal(await askStudio(askingJob, command), "waiting");
	assert.equal(await askStudio(askingJob, command), "parked");
	await asStudio(machinePaths.result(askingJob.runId), {
		kind: "replied",
		reply: "改好了，还差 git push。",
		unpushed,
		epoch: askingJob.epoch,
	});
	const allowed = { allowed: true };
	await recorded(
		"decideCommand",
		ana.post(paths.decideCommand(delivery.id, command.id), allowed),
		allowed,
	);
	const continuingJob = await studioJob();
	assert.equal(
		await askStudio(continuingJob, { ...command, id: newId.ownerCommand() }),
		"allowed",
	);
	await asStudio(machinePaths.result(continuingJob.runId), {
		kind: "replied",
		reply: "分支推上去了。",
		epoch: continuingJob.epoch,
	});
	// With auto-approve on, the server says yes for the owner at once.
	const autoApprove = { enabled: true };
	await recorded(
		"setMachineAutoApprove",
		ana.post(paths.machineAutoApprove(studio.machine.id), autoApprove),
		autoApprove,
	);
	await ana.post(paths.messages(delivery.id), {
		body: "@studio-claude 再推一次",
	});
	const autoJob = await studioJob();
	assert.equal(
		await askStudio(autoJob, { ...command, id: newId.ownerCommand() }),
		"allowed",
	);
	await asStudio(machinePaths.result(autoJob.runId), {
		kind: "replied",
		reply: "又推上去了。",
		epoch: autoJob.epoch,
	});

	const askChecks = {
		body: "@claude 先写下这次交付的验收标准",
		clientMessageId: newId.clientMessage(),
	};
	await recorded(
		"postMessage",
		ana.post(paths.messages(delivery.id), askChecks),
		askChecks,
	);
	const proposed = await collect(await openEvents(ana, delivery.id), (events) =>
		events.some((event) => event.kind === "check.proposed"),
	);
	const proposal = proposed.find((event) => event.kind === "check.proposed");
	assert.ok(proposal?.kind === "check.proposed");
	const checkId = proposal.checks[0]?.id;
	assert.ok(checkId);
	const decision = { agreed: true, authorizesRun: true };
	await recorded(
		"decideCheck",
		ana.post(paths.decideCheck(delivery.id, checkId), decision),
		decision,
	);

	// The room runs an agreed check after the next turn, so the sample of
	// check.ran comes from a real command in a real workspace.
	const afterChecks = {
		body: "@claude 按验收标准做一版",
		clientMessageId: newId.clientMessage(),
	};
	await recorded(
		"postMessage",
		ana.post(paths.messages(delivery.id), afterChecks),
		afterChecks,
	);

	const lived = await collect(
		await openEvents(ana, delivery.id),
		(events) =>
			events.some((event) => event.kind === "check.proposed") &&
			events.some((event) => event.kind === "check.decided") &&
			events.some((event) => event.kind === "check.ran") &&
			events.some((event) => event.kind === "command.claimed") &&
			events.some((event) => event.kind === "context.patched") &&
			events.some(
				(event) =>
					event.kind === "member.joined" && event.member.displayName === "Bo",
			) &&
			events.some((event) => event.kind === "artifact.published") &&
			events.some((event) => event.kind === "artifact.accepted") &&
			events.some((event) => event.kind === "workspace.updated") &&
			events.some((event) => event.kind === "delivery.review_requested") &&
			events.some((event) => event.kind === "edition.finalized") &&
			events.some((event) => event.kind === "delivery.reopened"),
	);

	const deliveryId = lived[0]?.deliveryId ?? delivery.id;
	const recoveredRun = newId.run();
	web.events = [
		...lived,
		...[
			{
				kind: "run.waiting" as const,
				runId: recoveredRun,
				since: "2026-11-28T02:18:00.000Z",
				deadline: "2026-11-28T02:20:00.000Z",
			},
			{ kind: "run.recovering" as const, runId: recoveredRun },
			{
				kind: "run.resumed" as const,
				runId: recoveredRun,
				interruptedMs: 38000,
				reran: true,
			},
			{
				kind: "run.progress" as const,
				runId: recoveredRun,
				step: { kind: "note" as const, text: "从头再看一遍工作目录" },
				batch: 0,
			},
			{
				kind: "recovery.failed" as const,
				machineId: createdMachine.machine.id,
				machineName: "laptop",
				runIds: [recoveredRun],
				cause: "timeout" as const,
			},
		].map((body, index) =>
			webApi.events.reply.parse({
				deliveryId,
				seq: lived.length + index + 1,
				at: "2026-11-28T02:18:00.000Z",
				...body,
			}),
		),
	];

	const steps = web.events.flatMap((event) =>
		event.kind === "run.progress" ? [event.step] : [],
	);
	const runId = newId.run();
	const uploadedSource = uploadedArtifact.artifact.source;
	assert.equal(uploadedSource.kind, "file");
	if (uploadedSource.kind !== "file") {
		throw new Error("Expected uploaded artifact to have a file source.");
	}
	const programs = readyReport();
	programs.codex.models = ["gpt-6.3-astra", "gpt-6.2-sol"];
	const machineSamples = {
		requests: {
			heartbeat: [
				{
					connectionId: newId.machineConnection(),
					register: true,
					contractVersion: contractVersion.machine,
					runs: [],
				},
				{
					connectionId: newId.machineConnection(),
					programs,
					mounts: [{ name: MountName.parse("repo"), label: "主仓库" }],
					runs: [{ runId, epoch: 1, phase: "alive" }],
				},
			],
			pull: [
				{
					connectionId: newId.machineConnection(),
					freeSlots: 8,
					waitMs: 4000,
				},
			],
			programs: [
				{ connectionId: newId.machineConnection(), programs: readyReport() },
				{
					connectionId: newId.machineConnection(),
					programs: {
						...readyReport(),
						codex: {
							installed: false,
							loggedIn: false,
							problem: "missing",
							hint: "没有安装 Codex。请先安装 Codex CLI，然后重新连接这台机器。",
						},
					},
				},
			],
			steps: [{ batch: 0, steps, epoch: 1 }],
			held: [
				{
					connectionId: newId.machineConnection(),
					runs: [{ runId, phase: "alive" }],
				},
			],
			hurry: [{}],
			result: [
				{
					kind: "replied",
					reply: "工作目录里有 README.md 和 src/。",
					epoch: 1,
				},
				{
					kind: "replied",
					reply: "写好了，文件在工作区里。",
					syncError: "socket hang up",
					epoch: 1,
				},
				{
					kind: "replied",
					reply: "改好了，还差 git push。",
					unpushed,
					epoch: 1,
				},
				{
					kind: "failed",
					failure: { reason: "agent", detail: "claude exited with code 1" },
					epoch: 1,
				},
			],
			command: [
				{ command, epoch: 1 },
				{
					command: {
						id: newId.ownerCommand(),
						command: "gh pr create --fill",
						reason: "开 PR",
					},
					epoch: 1,
				},
			],
			commitWorkspaceManifest: [
				{
					expectedRevision: 0,
					files: [
						{
							path: "README.md",
							bytes: artifactBytes.byteLength,
							sha256: Sha256.parse(
								createHash("sha256").update(artifactBytes).digest("hex"),
							),
							mediaType: "text/markdown",
						},
					],
				},
			],
			completeWorkspaceSync: [
				{ ok: true, remoteRevision: 1 },
				{ ok: false, error: "Workspace sync failed: disk full" },
			],
			createWorkspaceBlobUpload: [{ bytes: artifactBytes.byteLength }],
			createWorkspaceArtifactUpload: [
				{
					name: "summary.md",
					mediaType: "text/markdown",
					bytes: artifactBytes.byteLength,
				},
			],
			completeWorkspaceArtifactUpload: [
				{
					name: "summary.md",
					mediaType: "text/markdown",
					bytes: artifactBytes.byteLength,
				},
			],
		},
		frames: [
			{
				kind: "job",
				job: {
					runId,
					prompt: "@claude 看一下工作目录",
					systemPrompt: "You are an agent in a Pupa delivery room.",
					workspace: {
						id: serverWorkspaceId,
						backing: { kind: "remote-desk" as const },
						syncMode: "auto" as const,
						pullBeforeRun: true,
						pushAfterRun: true,
						remoteRevision: 0,
						artifacts: [
							{
								id: uploadedArtifact.artifact.id,
								lineageKey: uploadedArtifact.artifact.lineageKey,
								name: uploadedArtifact.artifact.name,
								version: uploadedArtifact.artifact.version,
								mediaType: uploadedSource.mediaType,
								bytes: uploadedSource.bytes,
								sha256: uploadedSource.sha256,
							},
						],
					},
					agent: {
						runner: "claude-code",
						model: "claude-haiku-5-5",
						permissions: defaultClaudePermissions,
					},
					images: [uploaded.image],
				},
			},
			{
				kind: "job",
				job: {
					runId: newId.run(),
					prompt: "@laptop-codex 检查仓库状态",
					systemPrompt: "You are an agent in a Pupa delivery room.",
					workspace: {
						id: machineWorkspaceId,
						backing: {
							kind: "host-mount" as const,
							mountName: MountName.parse("repo"),
						},
						syncMode: "manual" as const,
						pullBeforeRun: false,
						pushAfterRun: false,
						remoteRevision: 0,
						artifacts: [],
					},
					agent: {
						runner: "codex",
						model: "gpt-6.3-astra",
					},
					ownerCommands: true,
					historyImages: [uploaded.image],
					imageHashes: {
						[uploaded.image.id]: Sha256.parse(
							createHash("sha256").update(png).digest("hex"),
						),
					},
				},
			},
			{ kind: "cancel", runId },
			{ kind: "replaced" },
		],
	};
	for (const [name, samples] of Object.entries(machineSamples.requests)) {
		const route = machineApi[name as keyof typeof machineApi];
		for (const sample of samples) route.body?.parse(sample);
	}
	for (const frame of machineSamples.frames) machineApi.jobs.reply.parse(frame);

	const write = (client: "web" | "machine", data: unknown) => {
		const file = join(
			fixtures,
			client,
			fixtureName(version(contractVersion[client])),
		);
		if (existsSync(file)) {
			process.stdout.write(`kept ${file}: a recorded version never changes\n`);
			return;
		}
		writeFileSync(file, `${neutral(JSON.stringify(data, null, "\t"))}\n`);
		execFileSync("pnpm", ["exec", "biome", "format", "--write", file], {
			stdio: "ignore",
		});
		process.stdout.write(`wrote ${file}\n`);
	};
	write("web", web);
	write("machine", machineSamples);
} finally {
	await pupa.close();
}
