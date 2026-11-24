import { administrator, defaultPassword } from "./session.ts";

export const stringFlags = [
	"session",
	"url",
	"title",
	"brief",
	"workspace",
	"name",
	"handle",
	"model",
	"into",
	"by",
	"timeout",
	"for",
	"top",
	"depth",
	"filter",
	"nth",
	"password",
	"on",
] as const;

export const booleanFlags = [
	"live",
	"headed",
	"wait",
	"full",
	"follow",
	"errors",
	"failed",
	"clear",
	"json",
	"restart",
	"exact",
	"runs",
	"dom",
	"accept-room-commands",
] as const;

export type FlagName =
	| (typeof stringFlags)[number]
	| (typeof booleanFlags)[number];
export type Flags = Partial<Record<FlagName, string | boolean>>;

export const groups = [
	"Inspection",
	"Navigation",
	"People",
	"Interaction",
	"Performance",
	"Streaming",
	"Health & cleanup",
] as const;
type Group = (typeof groups)[number];

type Entry = {
	group: Group;
	usage: string;
	summary: string;
	args: readonly [least: number, most: number];
	flags: readonly FlagName[];
};

const any = Number.POSITIVE_INFINITY;

export const catalog = {
	info: {
		group: "Inspection",
		usage: "info [--json]",
		summary: "what the session targets and what the page shows now",
		args: [0, 0],
		flags: ["json"],
	},
	snapshot: {
		group: "Inspection",
		usage: "snapshot [selector]",
		summary: "ARIA tree of the page or of one element",
		args: [0, 1],
		flags: [],
	},
	screenshot: {
		group: "Inspection",
		usage: "screenshot [selector] [--full] [--name label]",
		summary: "save a PNG in the session's artifacts and print its path",
		args: [0, 1],
		flags: ["full", "name"],
	},
	components: {
		group: "Inspection",
		usage: "components [selector] [--depth n] [--dom]",
		summary: "React component tree under an element, with its owner chain",
		args: [0, 1],
		flags: ["depth", "dom"],
	},
	home: {
		group: "Navigation",
		usage: "home",
		summary: "open the start page",
		args: [0, 0],
		flags: [],
	},
	open: {
		group: "Navigation",
		usage: "open <path | link>",
		summary: "open a route of the app, such as /d/<dlv_id> or /invite/<token>",
		args: [1, 1],
		flags: [],
	},
	"new-delivery": {
		group: "Navigation",
		usage: "new-delivery --title t [--brief b] [--workspace dir]",
		summary: "create a delivery through the dialog and open its room",
		args: [0, 0],
		flags: ["title", "brief", "workspace"],
	},
	"select-delivery": {
		group: "Navigation",
		usage: "select-delivery <dlv_id | title>",
		summary: "open a delivery's room",
		args: [1, any],
		flags: [],
	},
	"add-agent": {
		group: "Navigation",
		usage:
			"add-agent [--name n] [--handle h] [--model m] [--on p] [--accept-room-commands]",
		summary:
			"add an agent to the open room. --model is haiku, sonnet, opus or fable. --on is server or a machine's name, and a machine needs --accept-room-commands",
		args: [0, 0],
		flags: ["name", "handle", "model", "on", "accept-room-commands"],
	},
	"sign-in": {
		group: "People",
		usage: "sign-in <email> [--password p]",
		summary: "sign in from the sign-in screen",
		args: [1, 1],
		flags: ["password"],
	},
	"sign-out": {
		group: "People",
		usage: "sign-out",
		summary: "sign out with the sidebar's 退出登录",
		args: [0, 0],
		flags: [],
	},
	invite: {
		group: "People",
		usage: "invite <email>",
		summary: "invite an email to the open room and print the invite link",
		args: [1, 1],
		flags: [],
	},
	join: {
		group: "People",
		usage: "join <link> [--name n] [--password p]",
		summary:
			"open an invite link, create the account or sign in, and join. An attached session needs --password",
		args: [1, 1],
		flags: ["name", "password"],
	},
	"change-password": {
		group: "People",
		usage: "change-password <new password> [--password current]",
		summary: "change the signed-in account's password in 修改密码",
		args: [1, 1],
		flags: ["password"],
	},
	"reset-password": {
		group: "People",
		usage: "reset-password <email>",
		summary:
			"as the administrator, reset an account's password in 用户 and print the temporary one",
		args: [1, 1],
		flags: [],
	},
	"revoke-machines": {
		group: "People",
		usage: "revoke-machines <email>",
		summary:
			"as the administrator, revoke every machine of an account in 用户 and print how many",
		args: [1, 1],
		flags: [],
	},
	scroll: {
		group: "Navigation",
		usage: "scroll <top|bottom|up|down|selector> [--by px]",
		summary: "scroll the timeline, or bring an element into view",
		args: [1, 1],
		flags: ["by"],
	},
	send: {
		group: "Interaction",
		usage: "send <text…> [--wait] [--timeout s]",
		summary: "send a message from the composer, optionally wait for its runs",
		args: [1, any],
		flags: ["wait", "timeout"],
	},
	click: {
		group: "Interaction",
		usage: "click <selector>",
		summary: "click the first element a selector matches",
		args: [1, 1],
		flags: [],
	},
	"click-xy": {
		group: "Interaction",
		usage: "click-xy <x> <y>",
		summary: "click a viewport coordinate",
		args: [2, 2],
		flags: [],
	},
	"aria-click": {
		group: "Interaction",
		usage: "aria-click <role> <name…> [--exact] [--nth n]",
		summary: "click by role and accessible name",
		args: [2, any],
		flags: ["exact", "nth"],
	},
	type: {
		group: "Interaction",
		usage: "type <text…> [--into selector]",
		summary: "type key by key into the focused element or a selector",
		args: [1, any],
		flags: ["into"],
	},
	press: {
		group: "Interaction",
		usage: "press <key>",
		summary: "press a key or chord, such as Enter or Shift+Enter",
		args: [1, 1],
		flags: [],
	},
	eval: {
		group: "Interaction",
		usage: "eval <expression…>",
		summary: "evaluate JavaScript in the page and print the result",
		args: [1, any],
		flags: [],
	},
	emulate: {
		group: "Interaction",
		usage: "emulate <dark|light|narrow|wide|offline|online>",
		summary: "switch theme, viewport, or connectivity",
		args: [1, 1],
		flags: [],
	},
	trace: {
		group: "Performance",
		usage: "trace <start|stop>",
		summary: "Chrome performance trace for the DevTools Performance panel",
		args: [1, 1],
		flags: [],
	},
	profile: {
		group: "Performance",
		usage: "profile <start|stop> [--top n]",
		summary: "CPU profile, with the functions that used the most time",
		args: [1, 1],
		flags: ["top"],
	},
	record: {
		group: "Performance",
		usage: "record <start|stop>",
		summary: "Playwright trace: filmstrip, DOM snapshots, network, console",
		args: [1, 1],
		flags: [],
	},
	"perf-metrics": {
		group: "Performance",
		usage: "perf-metrics [--json]",
		summary: "heap, DOM size, layout and script time, load and paint timing",
		args: [0, 0],
		flags: ["json"],
	},
	"wait-settle": {
		group: "Performance",
		usage: "wait-settle [--timeout ms] [--runs]",
		summary: "wait until requests stop and the DOM is still for 300 ms",
		args: [0, 0],
		flags: ["timeout", "runs"],
	},
	console: {
		group: "Streaming",
		usage: "console [--errors] [--follow] [--for s] [--clear]",
		summary: "browser console messages and uncaught errors",
		args: [0, 0],
		flags: ["errors", "follow", "for", "clear"],
	},
	"network-log": {
		group: "Streaming",
		usage:
			"network-log [--failed] [--filter text] [--follow] [--for s] [--clear]",
		summary: "each request with status, time, and size",
		args: [0, 0],
		flags: ["failed", "filter", "follow", "for", "clear"],
	},
	"network-summary": {
		group: "Streaming",
		usage: "network-summary",
		summary: "request counts by status and path, failures, the slowest",
		args: [0, 0],
		flags: [],
	},
	"server-log": {
		group: "Streaming",
		usage: "server-log [--follow] [--for s]",
		summary: "log lines of the managed Pupa server",
		args: [0, 0],
		flags: ["follow", "for"],
	},
	doctor: {
		group: "Health & cleanup",
		usage: "doctor",
		summary: "read-only check of the session, the browser, and the app",
		args: [0, 0],
		flags: [],
	},
	cleanup: {
		group: "Health & cleanup",
		usage: "cleanup",
		summary: "stop the session's processes and delete its scratch data",
		args: [0, 0],
		flags: [],
	},
	watch: {
		group: "Health & cleanup",
		usage: "watch [--restart] [--for s]",
		summary: "follow server log, console, and failed requests in one stream",
		args: [0, 0],
		flags: ["restart", "for"],
	},
} satisfies Record<string, Entry>;

export type CommandName = keyof typeof catalog;

export const isCommand = (name: string): name is CommandName =>
	Object.hasOwn(catalog, name);

const sessionFlags: readonly FlagName[] = ["session", "live", "url", "headed"];

export const help = () => {
	const entries: [string, Entry][] = Object.entries(catalog);
	const width = Math.max(...entries.map(([, entry]) => entry.usage.length));
	const sections = groups.map((group) =>
		[
			`${group}`,
			...entries
				.filter(([, entry]) => entry.group === group)
				.map(([, entry]) => `  ${entry.usage.padEnd(width)}  ${entry.summary}`),
		].join("\n"),
	);
	return [
		"pupa-ctl <command> [arguments]",
		"",
		...sections.flatMap((section) => [section, ""]),
		"The first command starts a session: a managed dev server on 127.0.0.1 with a",
		"scripted agent, and a headless Chrome on it, signed in as the administrator",
		`${administrator.displayName} <${administrator.email}>. Accounts that pupa-ctl creates or signs`,
		`in to use the password ${defaultPassword} unless you pass --password.`,
		"These flags choose another session:",
		"  --live        managed server that runs real Claude Code",
		"  --url <url>   attach to an app that is already running. It creates no account,",
		"                join there needs --password, and cleanup signs its page out",
		"  --headed      show the browser window",
		"  --session <n> name the session, to run several side by side",
	].join("\n");
};

export const check = (
	command: CommandName,
	args: readonly string[],
	flags: Flags,
): string | null => {
	const entry: Entry = catalog[command];
	const [least, most] = entry.args;
	if (args.length < least || args.length > most) {
		return `usage: pupa-ctl ${entry.usage}`;
	}
	const allowed = new Set<string>([...entry.flags, ...sessionFlags]);
	const stray = Object.keys(flags).filter((flag) => !allowed.has(flag));
	return stray.length === 0
		? null
		: `\`${command}\` does not take --${stray.join(", --")}.\nusage: pupa-ctl ${entry.usage}`;
};
