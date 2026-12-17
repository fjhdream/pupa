import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { MountName } from "../../packages/contract/src/workspaces.ts";
import { createLogger } from "../runtime/log.ts";
import {
	AllowedDomain,
	ReadablePath,
	VariableName,
} from "../runtime/runners/confine.ts";
import { runnersForThisComputer } from "../runtime/runners/this-computer.ts";
import type { LocalMountDir } from "./executor.ts";
import { startMeshNode } from "./node.ts";
import { defaultMeshPort } from "./protocol.ts";

const usageText = `Pupa Tailscale Mesh 节点（无独立中央服务器，同 Tailnet 自动联机）

用法:
  pnpm tailnet [选项]

选项:
  --dir <目录>             本地节点数据目录（默认 ~/.pupa/tailnet-mesh）
  --workspaces <目录>      Agent 工作区目录（默认 ~/.pupa/tailnet-workspaces）
  --name <名称>            本机显示名称（默认取 Tailscale 主机名或电脑名）
  --user-name <名字>       显示名称覆盖（默认取 Tailscale 登录身份）
  --user-email <邮箱>      用户邮箱覆盖（默认取 Tailscale 登录身份）
  --mesh-port <端口>       节点间 Tailscale 同步端口（默认 ${defaultMeshPort}）
  --ui-port <端口>         本机浏览器界面端口（默认 8787）
  --no-ui                  仅作为无界面算力节点运行，不启动本机 Web UI
  --peer <地址>            手动指定对端 Pupa Mesh 节点地址（可重复）
  --mount <名>=<目录>      授权本机目录供 Agent 挂载（可写 <名>:<显示名>=<目录>，可重复）
  --allow-read <路径>      允许 Agent 读取的额外路径（可重复）
  --allow-domain <域名>    允许 Agent 访问的额外域名（可重复）
  --allow-env <变量名>     允许透传给 Agent 的环境变量名（可重复）
  --dry-run                仅检查并打印解析后的配置，不启动监听
  --help                   打印本帮助
`;

function parseMountArg(raw: string): LocalMountDir {
	const eq = raw.indexOf("=");
	if (eq <= 0 || eq === raw.length - 1) {
		throw new Error(
			`挂载参数格式不正确：「${raw}」。请使用 --mount <name>=<directory> 或 --mount <name>:<label>=<directory>。`,
		);
	}
	const left = raw.slice(0, eq);
	const rawPath = raw.slice(eq + 1).trim();
	const colon = left.indexOf(":");
	const rawName = colon === -1 ? left : left.slice(0, colon);
	const rawLabel = colon === -1 ? rawName : left.slice(colon + 1);
	const name = MountName.parse(rawName);
	const label = rawLabel.trim().slice(0, 80) || name;
	const resolvedPath = resolve(rawPath);
	if (!existsSync(resolvedPath) || !statSync(resolvedPath).isDirectory()) {
		throw new Error(`挂载目录不存在或不是文件夹：${resolvedPath}`);
	}
	return { name, label, path: resolvedPath };
}

function parsePort(
	raw: string | undefined,
	fallback: number,
	name: string,
): number {
	if (raw === undefined || raw.trim() === "") {
		return fallback;
	}
	const parsed = Number(raw);
	if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
		throw new Error(`${name} 必须是 0 到 65535 之间的整数。`);
	}
	return parsed;
}

function parseEnvList(raw: string | undefined): string[] {
	if (raw === undefined || raw.trim() === "") {
		return [];
	}
	return raw
		.split(/[\n,]/)
		.map((item) => item.trim())
		.filter((item) => item !== "");
}

async function main(): Promise<void> {
	const { values } = parseArgs({
		options: {
			dir: { type: "string" },
			workspaces: { type: "string" },
			name: { type: "string" },
			"user-name": { type: "string" },
			"user-email": { type: "string" },
			"mesh-port": { type: "string" },
			"ui-port": { type: "string" },
			"no-ui": { type: "boolean", default: false },
			peer: { type: "string", multiple: true, default: [] },
			mount: { type: "string", multiple: true, default: [] },
			"allow-read": { type: "string", multiple: true, default: [] },
			"allow-domain": { type: "string", multiple: true, default: [] },
			"allow-env": { type: "string", multiple: true, default: [] },
			"dry-run": { type: "boolean", default: false },
			help: { type: "boolean", default: false },
		},
	});

	if (values.help) {
		process.stdout.write(usageText);
		return;
	}

	const dataDir = resolve(
		values.dir ??
			process.env.PUPA_MESH_DIR ??
			join(homedir(), ".pupa", "tailnet-mesh"),
	);
	const workspacesRoot = resolve(
		values.workspaces ??
			process.env.PUPA_MESH_WORKSPACES_DIR ??
			join(homedir(), ".pupa", "tailnet-workspaces"),
	);
	const meshPort = parsePort(
		values["mesh-port"] ?? process.env.PUPA_MESH_PORT,
		defaultMeshPort,
		"--mesh-port",
	);
	const uiPort = parsePort(
		values["ui-port"] ?? process.env.PUPA_UI_PORT,
		8787,
		"--ui-port",
	);
	const seedPeers = [
		...parseEnvList(process.env.PUPA_MESH_PEERS),
		...values.peer,
	];
	const mounts = [
		...parseEnvList(process.env.PUPA_MACHINE_MOUNTS),
		...values.mount,
	].map(parseMountArg);

	const allowRead = [
		...parseEnvList(process.env.PUPA_AGENT_ALLOW_READ),
		...values["allow-read"],
	].map((item) => ReadablePath.parse(item));
	const allowDomains = [
		...parseEnvList(process.env.PUPA_AGENT_ALLOW_DOMAINS),
		...values["allow-domain"],
	].map((item) => AllowedDomain.parse(item));
	const allowEnv = [
		...parseEnvList(process.env.PUPA_AGENT_ALLOW_ENV),
		...values["allow-env"],
	].map((item) => VariableName.parse(item));

	const webDir = resolve(
		process.env.PUPA_WEB_DIR ?? join(import.meta.dirname, "../../dist/web"),
	);

	if (values["dry-run"]) {
		process.stdout.write(
			`${JSON.stringify(
				{
					dataDir,
					workspacesRoot,
					meshPort,
					uiEnabled: !values["no-ui"],
					uiPort,
					seedPeers,
					mounts,
					webDir,
				},
				null,
				2,
			)}\n`,
		);
		return;
	}

	const log = createLogger();
	const runners = runnersForThisComputer(
		{
			denyRead: [dataDir],
			allowRead,
			allowDomains,
			allowEnv,
		},
		workspacesRoot,
	);

	const node = await startMeshNode({
		dataDir,
		workspacesRoot,
		webDir,
		runners,
		mounts,
		machineName: values.name,
		userDisplayName: values["user-name"],
		userEmail: values["user-email"],
		meshPort,
		uiPort,
		enableUi: !values["no-ui"],
		seedPeers,
		log,
	});

	log.info("mesh.cli.ready", {
		nodeId: node.nodeId,
		machineId: node.machineId,
		meshUrl: node.meshUrl,
		...(node.uiUrl !== undefined ? { uiUrl: node.uiUrl } : {}),
		tailscaleOnline: node.tailscaleOnline,
	});

	let shuttingDown = false;
	async function shutdown(): Promise<void> {
		if (shuttingDown) {
			return;
		}
		shuttingDown = true;
		await node.close();
		process.exit(0);
	}

	process.once("SIGINT", () => {
		void shutdown();
	});
	process.once("SIGTERM", () => {
		void shutdown();
	});
}

void main().catch((error: unknown) => {
	const log = createLogger();
	log.error("mesh.cli.failed", {
		message: error instanceof Error ? error.message : String(error),
	});
	process.exit(1);
});
