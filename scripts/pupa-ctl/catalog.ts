import { administrator, defaultPassword } from "./session.ts";

export const stringFlags = [
	"session",
	"url",
	"cdp",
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
	"profile",
	"rounds",
	"label",
	"out",
	"mode",
	"scenarios",
	"rooms",
	"messages",
	"completed-runs",
	"run-steps",
	"stream-steps",
	"stream-interval",
	"agents",
] as const;

export const booleanFlags = [
	"live",
	"prod",
	"headed",
	"wait",
	"full",
	"follow",
	"errors",
	"failed",
	"clear",
	"json",
	"bundle",
	"restart",
	"exact",
	"runs",
	"dom",
	"accept-room-commands",
	"trace",
	"pftrace",
	"profile-cpu",
	"shell-env-probe",
	"real-main",
	"enforce-slo",
	"enforce-bundle-slo",
	"enforce-redline",
	"dry-run",
	"help",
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

export type Effect = "read" | "local" | "navigate" | "write" | "destroy";

type Entry = {
	group: Group;
	usage: string;
	summary: string;
	args: readonly [least: number, most: number];
	flags: readonly FlagName[];
	effect: Effect;
	instead: string;
	note?: string;
};

const any = Number.POSITIVE_INFINITY;

export const catalog = {
	info: {
		group: "Inspection",
		usage: "info [--json]",
		summary: "what the session targets and what the page shows now",
		args: [0, 0],
		flags: ["json"],
		effect: "read",
		instead: "Run `pupa-ctl doctor` when the session does not answer.",
	},
	snapshot: {
		group: "Inspection",
		usage: "snapshot [selector]",
		summary: "ARIA tree of the page or of one element",
		args: [0, 1],
		flags: [],
		effect: "read",
		instead:
			"Omit the selector for the whole page, or pass one that a previous snapshot printed.",
	},
	screenshot: {
		group: "Inspection",
		usage: "screenshot [selector] [--full] [--name label]",
		summary: "save a PNG in the session's artifacts and print its path",
		args: [0, 1],
		flags: ["full", "name"],
		effect: "local",
		instead: "Pass `--name <label>` and read the path the command prints.",
	},
	components: {
		group: "Inspection",
		usage: "components [selector] [--depth n] [--dom]",
		summary: "React component tree under an element, with its owner chain",
		args: [0, 1],
		flags: ["depth", "dom"],
		effect: "read",
		instead:
			"Pass a selector from `snapshot`. On an attached built client the names are minified.",
	},
	home: {
		group: "Navigation",
		usage: "home",
		summary: "open the start page",
		args: [0, 0],
		flags: [],
		effect: "navigate",
		instead:
			"Run `pupa-ctl info` and read the page URL if the room stays open.",
	},
	open: {
		group: "Navigation",
		usage: "open <path | link>",
		summary: "open a route of the app, such as /d/<dlv_id> or /invite/<token>",
		args: [1, 1],
		flags: [],
		effect: "navigate",
		instead: "Pass a path such as `/d/<dlv_id>` or `/invite/<token>`.",
	},
	"new-delivery": {
		group: "Navigation",
		usage: "new-delivery --title t [--brief b] [--workspace dir]",
		summary: "create a delivery through the dialog and open its room",
		args: [0, 0],
		flags: ["title", "brief", "workspace"],
		effect: "write",
		instead:
			"Pass `--title`. A line that starts with `dialog:` means the dialog is still open. Run `pupa-ctl snapshot`.",
	},
	"select-delivery": {
		group: "Navigation",
		usage: "select-delivery <dlv_id | title>",
		summary: "open a delivery's room",
		args: [1, any],
		flags: [],
		effect: "navigate",
		instead:
			"When several titles match, the command lists their ids. Pass one id.",
	},
	"add-agent": {
		group: "Navigation",
		usage:
			"add-agent [--name n] [--handle h] [--model m] [--on p] [--accept-room-commands]",
		summary:
			"add an agent to the open room. --model is haiku, sonnet, opus or fable. --on is server or a machine's name, and a machine needs --accept-room-commands",
		args: [0, 0],
		flags: ["name", "handle", "model", "on", "accept-room-commands"],
		effect: "write",
		instead:
			"Pass `--accept-room-commands` for a machine. If the dialog refuses, run `pupa-ctl snapshot` and read it.",
	},
	"sign-in": {
		group: "People",
		usage: "sign-in <email> [--password p]",
		summary: "sign in from the sign-in screen",
		args: [1, 1],
		flags: ["password"],
		effect: "write",
		instead:
			"Pass the email. The password is `pupa-ctl-password` unless you pass `--password`.",
	},
	"sign-out": {
		group: "People",
		usage: "sign-out",
		summary: "sign out with the sidebar's 退出登录",
		args: [0, 0],
		flags: [],
		effect: "write",
		instead: "Run `pupa-ctl sign-in <email>` to sign that account in again.",
	},
	invite: {
		group: "People",
		usage: "invite <email>",
		summary: "invite an email to the open room and print the invite link",
		args: [1, 1],
		flags: [],
		effect: "write",
		instead:
			"The room header has to show 邀请成员. Run `pupa-ctl snapshot` and read the header.",
	},
	join: {
		group: "People",
		usage: "join <link> [--name n] [--password p]",
		summary:
			"open an invite link, create the account or sign in, and join. An attached session needs --password",
		args: [1, 1],
		flags: ["name", "password"],
		effect: "write",
		instead:
			"Pass the link that `invite` printed. An attached session also needs `--password`.",
	},
	"change-password": {
		group: "People",
		usage: "change-password <new password> [--password current] [--dry-run]",
		summary: "change the signed-in account's password in 修改密码",
		args: [1, 1],
		flags: ["password", "dry-run"],
		effect: "destroy",
		instead:
			"Pass the new password, and `--password` when the current one is not `pupa-ctl-password`. Pass `--dry-run` before you change it.",
	},
	"reset-password": {
		group: "People",
		usage: "reset-password <email> [--dry-run]",
		summary:
			"as the administrator, reset an account's password in 用户 and print the temporary one",
		args: [1, 1],
		flags: ["dry-run"],
		effect: "destroy",
		instead:
			"Sign in as the administrator. The email has to belong to an account. Pass `--dry-run` before you reset it.",
	},
	"revoke-machines": {
		group: "People",
		usage: "revoke-machines <email> [--dry-run]",
		summary:
			"as the administrator, revoke every machine of an account in 用户 and print how many",
		args: [1, 1],
		flags: ["dry-run"],
		effect: "destroy",
		instead:
			"Sign in as the administrator. This does not remove agents from deliveries. Pass `--dry-run` before you revoke.",
	},
	scroll: {
		group: "Navigation",
		usage: "scroll <top|bottom|up|down|selector> [--by px]",
		summary: "scroll the timeline, or bring an element into view",
		args: [1, 1],
		flags: ["by"],
		effect: "navigate",
		instead: "Pass `top`, `bottom`, `up`, `down`, or a selector.",
	},
	send: {
		group: "Interaction",
		usage: "send <text…> [--wait] [--timeout s]",
		summary: "send a message from the composer, optionally wait for its runs",
		args: [1, any],
		flags: ["wait", "timeout"],
		effect: "write",
		instead:
			"A line that starts with `dialog:` or `alert:` means the message was not sent. Run `pupa-ctl snapshot`. On `--live`, a send spends credits. Use a scripted session unless you mean that.",
	},
	click: {
		group: "Interaction",
		usage: "click <selector>",
		summary: "click the first element a selector matches",
		args: [1, 1],
		flags: [],
		effect: "write",
		instead:
			"Prefer `aria-click <role> <name>`. Take the selector from `snapshot`.",
	},
	"click-xy": {
		group: "Interaction",
		usage: "click-xy <x> <y>",
		summary: "click a viewport coordinate",
		args: [2, 2],
		flags: [],
		effect: "write",
		instead:
			"Prefer `aria-click`. A coordinate changes when the window size changes.",
	},
	"aria-click": {
		group: "Interaction",
		usage: "aria-click <role> <name…> [--exact] [--nth n]",
		summary: "click by role and accessible name",
		args: [2, any],
		flags: ["exact", "nth"],
		effect: "write",
		instead:
			"Pass `--exact` when the name is also part of another name, such as 完成.",
	},
	type: {
		group: "Interaction",
		usage: "type <text…> [--into selector]",
		summary: "type key by key into the focused element or a selector",
		args: [1, any],
		flags: ["into"],
		effect: "write",
		instead:
			"Pass `--into <selector>` when the focused element is the wrong one.",
	},
	press: {
		group: "Interaction",
		usage: "press <key>",
		summary: "press a key or chord, such as Enter or Shift+Enter",
		args: [1, 1],
		flags: [],
		effect: "write",
		instead: "Pass a key such as `Enter` or `Shift+Enter`.",
	},
	eval: {
		group: "Interaction",
		usage: "eval <expression…> [--dry-run]",
		summary: "evaluate JavaScript in the page and print the result",
		args: [1, any],
		flags: ["dry-run"],
		effect: "destroy",
		instead:
			"Prefer `aria-click`, `type`, or `send`. Pass `--dry-run` to print the expression and not run it.",
	},
	emulate: {
		group: "Interaction",
		usage: "emulate <dark|light|narrow|wide|offline|online>",
		summary: "switch theme, viewport, or connectivity",
		args: [1, 1],
		flags: [],
		effect: "navigate",
		note: "This changes the viewport, the color scheme, or the network. It does not change a delivery. There is no --dry-run.",
		instead: "Pass `dark`, `light`, `narrow`, `wide`, `offline`, or `online`.",
	},
	trace: {
		group: "Performance",
		usage: "trace <start|stop>",
		summary: "Chrome performance trace for the DevTools Performance panel",
		args: [1, 1],
		flags: [],
		effect: "local",
		instead: "Pass `start`, do the action, then pass `stop`.",
	},
	profile: {
		group: "Performance",
		usage: "profile <start|stop> [--top n]",
		summary: "CPU profile, with the functions that used the most time",
		args: [1, 1],
		flags: ["top"],
		effect: "local",
		instead: "Pass `start`, do the action, then pass `stop`.",
	},
	record: {
		group: "Performance",
		usage: "record <start|stop>",
		summary: "Playwright trace: filmstrip, DOM snapshots, network, console",
		args: [1, 1],
		flags: [],
		effect: "local",
		instead: "Pass `start`, do the action, then pass `stop`.",
	},
	"perf-metrics": {
		group: "Performance",
		usage: "perf-metrics [--json]",
		summary: "heap, DOM size, layout and script time, load and paint timing",
		args: [0, 0],
		flags: ["json"],
		effect: "read",
		instead: "Pass `--json` when a later step has to parse the numbers.",
	},
	"wait-settle": {
		group: "Performance",
		usage: "wait-settle [--timeout ms] [--runs]",
		summary: "wait until requests stop and the DOM is still for 300 ms",
		args: [0, 0],
		flags: ["timeout", "runs"],
		effect: "read",
		instead:
			"Pass `--timeout` of at least 500. Pass `--runs` to also wait until runs finish.",
	},
	bench: {
		group: "Performance",
		usage:
			"bench [web|desktop|all|bundle] [--profile p] [--rounds n] [--out dir]",
		summary:
			"run web (dist/web) and desktop benchmarks and write baseline JSON + Markdown",
		args: [0, 1],
		flags: [
			"profile",
			"rounds",
			"label",
			"out",
			"mode",
			"scenarios",
			"trace",
			"pftrace",
			"profile-cpu",
			"shell-env-probe",
			"real-main",
			"enforce-slo",
			"enforce-bundle-slo",
			"rooms",
			"messages",
			"completed-runs",
			"run-steps",
			"stream-steps",
			"stream-interval",
			"agents",
			"json",
		],
		effect: "local",
		note: "This runs isolated benchmark processes without starting a pupa-ctl dev session, and writes baseline.json and report.md under .verify/bench/<label> (or --out). Flags: --profile standard|heavy, --rounds n, --label name, --mode local|remote|both, --scenarios cold,stream,switch, --trace, --pftrace, --profile-cpu, --shell-env-probe, --real-main, --enforce-slo, --enforce-bundle-slo, --rooms, --messages, --completed-runs, --run-steps, --stream-steps, --stream-interval, --agents, --json. There is no --dry-run.",
		instead:
			"Run `pnpm build` first so dist/web/index.html exists. Inspect checks in baseline.json when bench exits 1.",
	},
	"bench-diff": {
		group: "Performance",
		usage: "bench-diff <before.json> <after.json> [--out file] [--json]",
		summary:
			"compare two baseline JSON files and print regressions and stage deltas",
		args: [2, 2],
		flags: ["out", "json", "enforce-redline"],
		effect: "local",
		note: "This reads two baseline JSON files and writes a Markdown diff only when --out is given. Pass --enforce-redline to exit 1 when any metric has a non-overlapping >5% regression. There is no --dry-run.",
		instead:
			"Pass two baseline.json paths produced by `pupa-ctl bench`. Pass `--out <path>` to save Markdown or `--json` for machine-readable output.",
	},
	console: {
		group: "Streaming",
		usage: "console [--errors] [--follow] [--for s] [--clear]",
		summary: "browser console messages and uncaught errors",
		args: [0, 0],
		flags: ["errors", "follow", "for", "clear"],
		effect: "local",
		note: "This reads the browser console. `--clear` drops the saved messages. Read them first. There is no --dry-run.",
		instead: "Pass `--errors` for problems only.",
	},
	"network-log": {
		group: "Streaming",
		usage:
			"network-log [--failed] [--filter text] [--follow] [--for s] [--clear]",
		summary: "each request with status, time, and size",
		args: [0, 0],
		flags: ["failed", "filter", "follow", "for", "clear"],
		effect: "local",
		note: "This reads requests. `--clear` drops the saved requests. Read them first. There is no --dry-run.",
		instead:
			"Pass `--failed` for failures, or `--filter <text>` to narrow the list.",
	},
	"network-summary": {
		group: "Streaming",
		usage: "network-summary",
		summary: "request counts by status and path, failures, the slowest",
		args: [0, 0],
		flags: [],
		effect: "read",
		instead: "Run `network-log --failed` for one request's status and URL.",
	},
	"server-log": {
		group: "Streaming",
		usage: "server-log [--follow] [--for s]",
		summary: "log lines of the managed Pupa server",
		args: [0, 0],
		flags: ["follow", "for"],
		effect: "read",
		instead:
			"An attached session has no managed server log. Run `pupa-ctl doctor`.",
	},
	doctor: {
		group: "Health & cleanup",
		usage: "doctor [--json] [--bundle] [--out <file>]",
		summary:
			"read-only check of the session, the browser, and the app (or emit a redacted diagnostic bundle)",
		args: [0, 0],
		flags: ["json", "bundle", "out"],
		effect: "read",
		instead:
			"Read the FAIL line. It names the next command. `cleanup` is the usual one. Pass `--bundle` (optionally with `--out <file>`) to emit a redacted diagnostic bundle.",
	},
	cleanup: {
		group: "Health & cleanup",
		usage: "cleanup [--dry-run]",
		summary: "stop the session's processes and delete its scratch data",
		args: [0, 0],
		flags: ["dry-run"],
		effect: "destroy",
		instead:
			"Pass `--dry-run` first. It prints the plan as JSON and deletes nothing. Artifacts stay either way.",
	},
	watch: {
		group: "Health & cleanup",
		usage: "watch [--restart] [--for s]",
		summary: "follow server log, console, and failed requests in one stream",
		args: [0, 0],
		flags: ["restart", "for"],
		effect: "write",
		note: "This follows logs. `--restart` restarts the managed server and drops work that server had in flight. Leave `--restart` off unless you mean that. There is no --dry-run.",
		instead: "Pass `--for <seconds>` to stop following. Leave off `--restart`.",
	},
} satisfies Record<string, Entry>;

export type CommandName = keyof typeof catalog;

export const isCommand = (name: string): name is CommandName =>
	Object.hasOwn(catalog, name);

const sessionFlags: readonly FlagName[] = [
	"session",
	"live",
	"prod",
	"url",
	"cdp",
	"headed",
];

const effectText = (entry: Entry) => {
	if (entry.note !== undefined) return entry.note;
	switch (entry.effect) {
		case "read":
			return "This does not change the app.";
		case "local":
			return "This does not change the app. It can write a file under the session directory.";
		case "navigate":
			return "This moves the page. It does not change a delivery. There is no --dry-run.";
		case "write":
			return "This writes through the page. There is no --dry-run. Look with `pupa-ctl info` or `pupa-ctl snapshot` first.";
		case "destroy":
			return "This destroys state. Pass --dry-run to print one JSON object and change nothing.";
		default: {
			const exhaustive: never = entry.effect;
			throw new Error(`Unhandled effect: ${String(exhaustive)}`);
		}
	}
};

export const helpCommand = (name: CommandName) => {
	const entry: Entry = catalog[name];
	return [
		`pupa-ctl ${entry.usage}`,
		"",
		entry.summary,
		"",
		effectText(entry),
		entry.instead,
	].join("\n");
};

export const helpGroup = (group: Group) => {
	const lines = Object.values(catalog)
		.filter((entry) => entry.group === group)
		.map((entry) => `  ${entry.usage}  ${entry.summary}`);
	return [
		group,
		...lines,
		"",
		"Run `pupa-ctl help <command>` for what one command changes and what to do when it fails.",
	].join("\n");
};

export const helpTopic = (topic: string): string | null => {
	if (isCommand(topic)) return helpCommand(topic);
	const group = groups.find(
		(item) => item.toLowerCase() === topic.toLowerCase(),
	);
	return group === undefined ? null : helpGroup(group);
};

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
		"  --prod        managed server serving the built dist/web bundle without Vite",
		"  --url <url>   attach to an app that is already running. It creates no account,",
		"                join there needs --password, and cleanup signs its page out",
		"  --cdp <url>   attach to a running Chrome or Electron app over CDP without",
		"                navigating, and cleanup disconnects without closing it",
		"  --headed      show the browser window",
		"  --session <n> name the session, to run several side by side",
		"",
		"Run `pupa-ctl help <group>` for one group, or `pupa-ctl help <command>` for what",
		"that command changes and what to do when it fails. `--help` on a command does the same.",
		"`info --json`, `perf-metrics --json`, and `doctor --json` print one JSON object.",
		"Other commands print prose.",
		"`cleanup`, `change-password`, `reset-password`, `revoke-machines`, and `eval` accept",
		"`--dry-run`. It prints one JSON object and changes nothing.",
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
		const span =
			least === most
				? `${least}`
				: most === any
					? `${least} or more`
					: `${least} to ${most}`;
		return `\`${command}\` takes ${span} argument(s) and got ${args.length}.\nRun \`pupa-ctl help ${command}\`.\nusage: pupa-ctl ${entry.usage}`;
	}
	const allowed = new Set<string>([...entry.flags, ...sessionFlags]);
	const stray = Object.keys(flags).filter((flag) => !allowed.has(flag));
	if (stray.length === 0) return null;
	const listed = stray.map((flag) => `--${flag}`).join(", ");
	const why =
		stray.length === 1 && stray[0] === "dry-run"
			? `\n${effectText(entry)}`
			: "";
	return `\`${command}\` does not take ${listed}.${why}\nRun \`pupa-ctl help ${command}\`.\nusage: pupa-ctl ${entry.usage}`;
};
