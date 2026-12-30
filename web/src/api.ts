import type { DiagnosticFault } from "@pupa/contract/diagnostics/types.ts";
import type { ApiErrorCode } from "@pupa/contract/errors.ts";
import type {
	ArtifactId,
	CheckId,
	DeliveryId,
	ImageId,
	MachineId,
	OrgId,
	OwnerCommandId,
	RunId,
	UserId,
	WorkspaceId,
} from "@pupa/contract/ids.ts";
import { type BodyOf, fillPattern } from "@pupa/contract/route.ts";
import { contractQuery, contractVersion } from "@pupa/contract/version.ts";
import {
	type AcceptArtifactRequest,
	type InviteToken,
	webApi,
} from "@pupa/contract/web-api.ts";
import type { SyncDirection, SyncMode } from "@pupa/contract/workspaces.ts";
import { announceSessionChanged, call, request } from "./api-http.ts";
import { uploadArtifact, uploadImage } from "./api-uploads.ts";
import { buildHttpFault, type ClientError } from "./diagnostics/http.ts";
import { errorText } from "./error-text.ts";

export {
	isOutdated,
	onOutdated,
	onSessionChanged,
	type Result,
} from "./api-http.ts";
export {
	type ClientError,
	type ClientErrorMeta,
	causalFromClientError,
} from "./diagnostics/http.ts";
export { errorText, staleContextMessage } from "./error-text.ts";

// Native image and download requests can't set the API version header.
const mediaUrl = (path: string) =>
	`${path}?${contractQuery}=${contractVersion.web}`;

export const api = {
	session: () =>
		request(
			webApi.session.pattern,
			webApi.session.reply,
			undefined,
			AbortSignal.timeout(10_000),
		),
	login: (body: BodyOf<typeof webApi.login>) => call(webApi.login, { body }),
	logout: () => call(webApi.logout),
	signup: (body: BodyOf<typeof webApi.signup>) => call(webApi.signup, { body }),
	changePassword: (body: BodyOf<typeof webApi.changePassword>) =>
		call(webApi.changePassword, { body }),
	listDeliveries: () => call(webApi.deliveries),
	orgs: () => call(webApi.orgs),
	createOrg: (body: BodyOf<typeof webApi.createOrg>) =>
		call(webApi.createOrg, { body }),
	orgMembers: (orgId: OrgId) => call(webApi.orgMembers, { params: { orgId } }),
	createOrgInvite: (
		orgId: OrgId,
		body: BodyOf<typeof webApi.createOrgInvite>,
	) => call(webApi.createOrgInvite, { params: { orgId }, body }),
	orgDeliveries: (orgId: OrgId) =>
		call(webApi.orgDeliveries, { params: { orgId } }),
	createOrgDelivery: (
		orgId: OrgId,
		body: BodyOf<typeof webApi.createOrgDelivery>,
	) => call(webApi.createOrgDelivery, { params: { orgId }, body }),
	addAgent: (id: DeliveryId, body: BodyOf<typeof webApi.addAgent>) =>
		call(webApi.addAgent, { params: { id }, body }),
	messagePage: (id: DeliveryId, after: number, signal?: AbortSignal) =>
		request(
			`${fillPattern(webApi.messagePage.pattern, { id })}?after=${after}`,
			webApi.messagePage.reply,
			undefined,
			signal,
		),
	stepPage: (id: DeliveryId, after: number, signal?: AbortSignal) =>
		request(
			`${fillPattern(webApi.stepPage.pattern, { id })}?after=${after}`,
			webApi.stepPage.reply,
			undefined,
			signal,
		),
	postMessage: (id: DeliveryId, body: BodyOf<typeof webApi.postMessage>) =>
		call(webApi.postMessage, { params: { id }, body }),
	uploadImage,
	deleteImage: (id: DeliveryId, imageId: ImageId) =>
		call(webApi.deleteImage, { params: { id, imageId } }),
	promoteImage: (
		id: DeliveryId,
		imageId: ImageId,
		body?: BodyOf<typeof webApi.promoteImage>,
	) =>
		call(webApi.promoteImage, {
			params: { id, imageId },
			body: body ?? {},
		}),
	uploadArtifact,
	artifactUrl: (id: DeliveryId, artifactId: ArtifactId) =>
		mediaUrl(fillPattern(webApi.downloadArtifact.pattern, { id, artifactId })),
	imageUrl: (id: DeliveryId, imageId: ImageId) =>
		mediaUrl(fillPattern(webApi.image.pattern, { id, imageId })),
	acceptArtifact: (
		id: DeliveryId,
		artifactId: ArtifactId,
		body: AcceptArtifactRequest = {},
	) =>
		call(webApi.acceptArtifact, {
			params: { id, artifactId },
			body,
		}),
	createDeliverable: (
		id: DeliveryId,
		body: BodyOf<typeof webApi.createDeliverable>,
	) => call(webApi.createDeliverable, { params: { id }, body }),
	requestReview: (
		id: DeliveryId,
		body: BodyOf<typeof webApi.requestReview> = {},
	) => call(webApi.requestReview, { params: { id }, body }),
	finalizeEdition: (
		id: DeliveryId,
		body: BodyOf<typeof webApi.finalizeEdition>,
	) => call(webApi.finalizeEdition, { params: { id }, body }),
	reopenDelivery: (
		id: DeliveryId,
		body: BodyOf<typeof webApi.reopenDelivery>,
	) => call(webApi.reopenDelivery, { params: { id }, body }),
	updateWorkspacePolicy: (
		id: DeliveryId,
		workspaceId: WorkspaceId,
		body: { syncMode: SyncMode },
	) =>
		call(webApi.updateWorkspacePolicy, { params: { id, workspaceId }, body }),
	syncWorkspace: (
		id: DeliveryId,
		workspaceId: WorkspaceId,
		body: { direction: SyncDirection },
	) => call(webApi.syncWorkspace, { params: { id, workspaceId }, body }),
	patchContext: (id: DeliveryId, body: BodyOf<typeof webApi.patchContext>) =>
		call(webApi.patchContext, { params: { id }, body }),
	decideCheck: (
		id: DeliveryId,
		checkId: CheckId,
		body: { agreed: boolean; authorizesRun?: boolean },
	) => call(webApi.decideCheck, { params: { id, checkId }, body }),
	decideCommand: (
		id: DeliveryId,
		commandId: OwnerCommandId,
		body: BodyOf<typeof webApi.decideCommand>,
	) => call(webApi.decideCommand, { params: { id, commandId }, body }),
	cancelRun: (id: DeliveryId, runId: RunId) =>
		call(webApi.cancelRun, { params: { id, runId } }),
	retryRun: (id: DeliveryId, runId: RunId) =>
		call(webApi.retryRun, { params: { id, runId } }),
	reconnectMachine: (id: MachineId) =>
		call(webApi.reconnectMachine, { params: { id } }),
	createInvite: (id: DeliveryId, body: BodyOf<typeof webApi.createInvite>) =>
		call(webApi.createInvite, { params: { id }, body }),
	invite: (token: InviteToken) => call(webApi.invite, { params: { token } }),
	signUpWithInvite: (
		token: InviteToken,
		body: BodyOf<typeof webApi.signupWithInvite>,
	) => call(webApi.signupWithInvite, { params: { token }, body }),
	acceptInvite: (token: InviteToken) =>
		call(webApi.acceptInvite, { params: { token } }),
	orgInvite: (token: InviteToken) =>
		call(webApi.orgInvite, { params: { token } }),
	signUpWithOrgInvite: (
		token: InviteToken,
		body: BodyOf<typeof webApi.signupWithOrgInvite>,
	) => call(webApi.signupWithOrgInvite, { params: { token }, body }),
	acceptOrgInvite: (token: InviteToken) =>
		call(webApi.acceptOrgInvite, { params: { token } }),
	machines: () => call(webApi.machines),
	createMachine: (body: BodyOf<typeof webApi.createMachine>) =>
		call(webApi.createMachine, { body }),
	revokeMachine: (id: MachineId) =>
		call(webApi.revokeMachine, { params: { id } }),
	setMachineAutoApprove: (
		id: MachineId,
		body: BodyOf<typeof webApi.setMachineAutoApprove>,
	) => call(webApi.setMachineAutoApprove, { params: { id }, body }),
	agentReadiness: (id: DeliveryId) =>
		call(webApi.agentReadiness, { params: { id } }),
};

export const confirmAccount = async (expected: UserId | null) => {
	const result = await api.session();
	if (!result.ok) return;
	const current =
		result.value.state === "signed-in" ? result.value.user.id : null;
	if (current !== expected) announceSessionChanged();
};

export const isApiError = (error: ClientError, code: ApiErrorCode) =>
	error.kind === "api" && error.code === code;

export const faultFromClientError = (
	error: ClientError,
	context?: {
		uiMessageShown?: string;
		primarySlice?: "http" | "workspaces" | "images";
	},
): DiagnosticFault =>
	buildHttpFault(error, {
		uiMessageShown: context?.uiMessageShown ?? errorText(error),
		primarySlice: context?.primarySlice,
	});
