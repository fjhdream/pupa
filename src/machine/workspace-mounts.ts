import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { WorkspaceId } from "../../packages/contract/src/ids.ts";
import {
	MachineMount,
	MountName,
	type WorkspaceBacking,
} from "../../packages/contract/src/workspaces.ts";
import {
	type ExecutionWorkspace,
	executionWorkspace,
} from "../runtime/workspace.ts";

export interface DeclaredMount {
	name: MountName;
	label: string;
	rootPath: string;
}

interface WorkspacePlace {
	workspaceId: WorkspaceId;
	backing: WorkspaceBacking;
	workspacesRoot: string;
	mounts: readonly DeclaredMount[];
}

const maxDeclaredMounts = 32;

function expandHome(raw: string): string {
	if (raw === "~") return homedir();
	return raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw;
}

function realExistingDirectory(path: string): string | undefined {
	try {
		const real = realpathSync.native(path);
		return statSync(real).isDirectory() ? real : undefined;
	} catch {
		// Missing or unreadable.
		return undefined;
	}
}

export function parseMountSpecs(
	specs: readonly string[],
	cwd: string,
): { ok: true; mounts: DeclaredMount[] } | { ok: false; error: string } {
	if (specs.length > maxDeclaredMounts) {
		return {
			ok: false,
			error: `At most ${maxDeclaredMounts} --mount entries are allowed.`,
		};
	}
	const mounts: DeclaredMount[] = [];
	const seen = new Set<MountName>();
	for (const rawSpec of specs) {
		const eq = rawSpec.indexOf("=");
		if (eq <= 0 || eq === rawSpec.length - 1) {
			return {
				ok: false,
				error: `Invalid --mount "${rawSpec}". Use <name>=<directory> or <name>:<label>=<directory>.`,
			};
		}
		const left = rawSpec.slice(0, eq);
		const rawPath = rawSpec.slice(eq + 1).trim();
		if (rawPath === "") {
			return {
				ok: false,
				error: `Invalid --mount "${rawSpec}": directory path is empty.`,
			};
		}
		const colon = left.indexOf(":");
		const rawName = colon === -1 ? left : left.slice(0, colon);
		const explicitLabel =
			colon === -1 ? undefined : left.slice(colon + 1).trim();
		if (explicitLabel !== undefined && explicitLabel === "") {
			return {
				ok: false,
				error: `Invalid --mount "${rawSpec}": label after ":" cannot be empty.`,
			};
		}
		const parsedName = MountName.safeParse(rawName);
		if (!parsedName.success) {
			return {
				ok: false,
				error: `Invalid mount name "${rawName}". Use lowercase letters, digits, "-" or "_", starting with a letter or digit (max 48 chars).`,
			};
		}
		const name = parsedName.data;
		if (seen.has(name)) {
			return {
				ok: false,
				error: `Duplicate mount name "${name}". Each --mount name must be unique.`,
			};
		}
		const candidate = resolve(cwd, expandHome(rawPath));
		const rootPath = realExistingDirectory(candidate);
		if (rootPath === undefined) {
			return {
				ok: false,
				error: `Mount "${name}" path "${rawPath}" is not an existing directory.`,
			};
		}
		const defaultLabel = basename(rootPath).trim().slice(0, 80) || name;
		const parsedMount = MachineMount.safeParse({
			name,
			label: explicitLabel ?? defaultLabel,
		});
		if (!parsedMount.success) {
			return {
				ok: false,
				error: `Invalid mount label for "${name}": must be 1 to 80 characters.`,
			};
		}
		seen.add(name);
		mounts.push({
			name: parsedMount.data.name,
			label: parsedMount.data.label,
			rootPath,
		});
	}
	return { ok: true, mounts };
}

export function resolveExecutionWorkspace({
	workspaceId,
	backing,
	workspacesRoot,
	mounts,
}: WorkspacePlace):
	| { ok: true; workspace: ExecutionWorkspace }
	| { ok: false; detail: string } {
	const rootBase = resolve(workspacesRoot);
	if (backing.kind === "remote-desk") {
		return {
			ok: true,
			workspace: executionWorkspace({
				id: workspaceId,
				rootPath: join(rootBase, workspaceId),
				redactRoots: [rootBase],
			}),
		};
	}
	const mount = mounts.find(
		(candidate) => candidate.name === backing.mountName,
	);
	const canonicalMountRoot =
		mount === undefined ? undefined : realExistingDirectory(mount.rootPath);
	if (mount === undefined || canonicalMountRoot === undefined) {
		return {
			ok: false,
			detail: `本机挂载 ${backing.mountName} 不可用，请检查启动参数 --mount。`,
		};
	}
	return {
		ok: true,
		workspace: executionWorkspace({
			id: workspaceId,
			rootPath: canonicalMountRoot,
			redactRoots: [canonicalMountRoot, mount.rootPath, rootBase],
		}),
	};
}

// Serializes concurrent machine runs and standalone sync tasks by the
// canonical resolved workspace directory so distinct agents (and mount aliases)
// pointing at the same host-mount directory never clobber each other's inbox or
// outbox.
export function workspaceLockKey(place: WorkspacePlace): string {
	const resolved = resolveExecutionWorkspace(place);
	if (!resolved.ok) return `workspace:${place.workspaceId}`;
	// A desk has no directory before its first sync, and its key must not change
	// once it does. So only the directory around it is looked up on the disk.
	const { rootPath } = resolved.workspace;
	const parent = dirname(rootPath);
	return join(realExistingDirectory(parent) ?? parent, basename(rootPath));
}
