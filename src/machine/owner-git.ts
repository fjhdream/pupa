import { execFile } from "node:child_process";
import { type Dirent, existsSync, readFileSync, realpathSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import {
	isGitRepository,
	namesGitInternals,
} from "../runtime/git-repositories.ts";
import { lookupCommand, within } from "../runtime/runners/command.ts";

type GitPair = readonly [key: string, value: string];
type NamedGitPair = readonly [key: RegExp, value: string];

// What git does with a repository's own setting while an owner's command runs:
// the owner's value when there is one, or this value. The agent can write the
// repository's configuration, and these settings name programs git starts.
const pinnedSettings: readonly GitPair[] = [
	["core.fsmonitor", "false"],
	["core.askpass", ""],
	["core.alternaterefscommand", "true"],
	["gpg.program", "gpg"],
	["gpg.ssh.program", "ssh-keygen"],
	["gpg.x509.program", "gpgsm"],
	["gpg.ssh.defaultkeycommand", "false"],
	["protocol.ext.allow", "never"],
	// Pushing to a directory runs that repository's hooks for the owner, and the
	// agent can make such a directory.
	["protocol.file.allow", "never"],
	// A submodule has settings of its own, and nothing here has read them.
	// This also covers the settings for push and fetch, because it comes later.
	["submodule.recurse", "false"],
	// A directory can hold a repository's files without being named `.git`, and
	// nothing here finds those.
	["safe.barerepository", "explicit"],
];

// The same for settings whose names the repository chooses. An empty value,
// `true` and `cat` do nothing. `false` makes git stop with an error.
const namedSettings: readonly NamedGitPair[] = [
	[/^hook\..+\.command$/, "true"],
	[/^filter\..+\.(clean|smudge|process)$/, ""],
	[/^diff\..+\.textconv$/, "cat"],
	[/^diff\.(.+\.command|external)$/, "false"],
	[/^merge\..+\.driver$/, "false"],
	[/^trailer\..+\.(command|cmd)$/, "true"],
	[/^alias\./, "!false"],
	[/^submodule\..+\.update$/, "checkout"],
	// These start nothing, but would send the owner's login to someone else.
	[/^http\.(.+\.)?sslverify$/, "true"],
	[/^http\.(.+\.)?sslca(info|path)$/, ""],
];

// Every other setting has to be one of these, or the command does not run. They
// start no program, read no file into a commit, and write nothing outside the
// repository. The address of a remote is the repository's own choice.
// Not `url.<base>.insteadOf`, which sends a push to another address than the
// one in the command.
const ordinarySettings: readonly RegExp[] = [
	/^core\.(abbrev|autocrlf|bare|checkstat|commentchar|compression|eol|excludesfile|filemode|fscache|ignorecase|logallrefupdates|longpaths|precomposeunicode|protecthfs|protectntfs|quotepath|repositoryformatversion|safecrlf|sharedrepository|sparsecheckout|sparsecheckoutcone|splitindex|symlinks|trustctime|untrackedcache|whitespace)$/,
	// Checked on its own: it has to be the directory the repository is in.
	/^core\.worktree$/,
	// The environment of the command says what these are.
	/^(core\.(editor|gitproxy|pager)|sequence\.editor|pager\..+)$/,
	/^credential\./,
	/^extensions\.[a-z]+$/,
	// What such a file sets is listed like the rest.
	/^include\.path$/,
	/^(user|author|committer)\.(name|email|signingkey|useconfigonly)$/,
	// Not commit.template, core.attributesFile or blame.ignoreRevsFile. They can
	// name any file of the owner. Git puts the first into a commit and shows lines
	// of the others in its errors.
	/^(commit|tag)\.(cleanup|forcesignannotated|gpgsign|sort|status|verbose)$/,
	/^gpg\.(format|mintrustlevel|ssh\.allowedsignersfile)$/,
	/^remote\.(pushdefault|.+\.(url|pushurl|fetch|push|mirror|prune|prunetags|tagopt|skipdefaultupdate|skipfetchall|proxy|promisor|partialclonefilter|gh-resolved))$/,
	/^branch\.(autosetupmerge|autosetuprebase|sort)$/,
	// Not mergeOptions, which can also give `git merge` a file to read. The names
	// with a hyphen are notes of other tools.
	/^branch\..+\.(description|merge|pushremote|rebase|remote|[a-z0-9]+(-[a-z0-9]+)+)$/,
	/^(checkout|fetch|init|pull|push|rebase|rerere)\.(autosetupremote|autosquash|autostash|autoupdate|default|defaultbranch|defaultremote|enabled|ff|followtags|gpgsign|missingcommitscheck|parallel|prune|prunetags|rebase|recursesubmodules|updaterefs|useforceifincludes|writecommitgraph)$/,
	/^(advice|color|column|gui|index|log|receive|status)\.[a-z.]+$/,
	/^blame\.(blankboundary|coloring|date|markignoredlines|markunblamablelines|showemail|showroot)$/,
	/^(feature\.(experimental|manyfiles)|format\.pretty|gc\.auto|maintenance\.(auto|strategy)|mergetool\.(keepbackup|prompt)|protocol\.version)$/,
	/^http\.(.+\.)?(postbuffer|proxy|version)$/,
	/^submodule\.(active|fetchjobs|.+\.(active|branch|ignore|shallow|url))$/,
	/^lfs\.(.+\.)?(access|batch|concurrenttransfers|fetchexclude|fetchinclude|locksverify|pushurl|repositoryformatversion|url)$/,
];

// The settings of these that name a program are pinned by name. A name that is
// empty or not plain text cannot be pinned.
const namedSections =
	/^(alias|diff|filter|hook|merge|trailer)\.([\x20-\x7e]+\.)?[a-z0-9-]+$/;

interface GitSetting {
	fromRepository: boolean;
	key: string;
	value: string;
}

type Git = (...args: string[]) => Promise<string>;

// Shows whether git reads settings from the environment.
const marker = "pupa.pinned";

export function withGitSettings(
	env: NodeJS.ProcessEnv,
	settings: readonly GitPair[],
): NodeJS.ProcessEnv {
	const first = Number(env.GIT_CONFIG_COUNT) || 0;
	const next = { ...env, GIT_CONFIG_COUNT: String(first + settings.length) };
	for (const [index, [key, value]] of settings.entries()) {
		Object.assign(next, {
			[`GIT_CONFIG_KEY_${first + index}`]: key,
			[`GIT_CONFIG_VALUE_${first + index}`]: value,
		});
	}
	return next;
}

async function settingsOf(git: Git): Promise<GitSetting[]> {
	const fields = (await git("config", "--list", "--show-scope", "-z")).split(
		"\0",
	);
	const settings: GitSetting[] = [];
	for (let index = 0; index + 1 < fields.length; index += 2) {
		const entry = fields[index + 1] ?? "";
		const end = entry.indexOf("\n");
		settings.push({
			fromRepository: ["local", "worktree"].includes(fields[index] ?? ""),
			key: end === -1 ? entry : entry.slice(0, end),
			value: end === -1 ? "true" : entry.slice(end + 1),
		});
	}
	// Git before 2.31 ignores settings from the environment, so nothing here
	// would hold.
	if (!settings.some(({ key }) => key === marker)) {
		throw new Error("git 2.31 or newer is needed.");
	}
	return settings;
}

function isPinned(key: string): boolean {
	return (
		key === "core.hookspath" ||
		key === "core.sshcommand" ||
		pinnedSettings.some(([pinned]) => pinned === key) ||
		namedSettings.some(([pattern]) => pattern.test(key))
	);
}

function isAllowed(key: string): boolean {
	return /^(alias|diff|filter|hook|merge|trailer)\./.test(key)
		? namedSections.test(key)
		: isPinned(key) || ordinarySettings.some((pattern) => pattern.test(key));
}

function pinsFor(
	settings: readonly GitSetting[],
	env: NodeJS.ProcessEnv,
): GitPair[] {
	const owners = settings.filter(({ fromRepository }) => !fromRepository);
	const values = new Map(owners.map(({ key, value }) => [key, value]));
	const pins: GitPair[] = [
		// The owner's own hook directory often calls the repository's hooks.
		["core.hookspath", "/dev/null"],
		[
			"core.sshcommand",
			values.get("core.sshcommand") ??
				(env.GIT_SSH === undefined ? "ssh" : `"${env.GIT_SSH}"`),
		],
	];
	for (const [key, value] of pinnedSettings) {
		pins.push([key, values.get(key) ?? value]);
	}
	for (const { fromRepository, key } of settings) {
		const named = namedSettings.find(([pattern]) => pattern.test(key));
		if (!fromRepository || named === undefined) continue;
		pins.push([key, values.get(key) ?? named[1]]);
	}
	// An empty helper drops every helper read so far, also those for one host.
	pins.push(["credential.helper", ""]);
	for (const { key, value } of owners) {
		if (key.startsWith("credential.")) pins.push([key, value]);
	}
	return pins;
}

function entriesIn(dir: string): Promise<Dirent[]> {
	return readdir(dir, { withFileTypes: true }).catch(() => []);
}

interface Repository {
	dir: string;
	// Set for a submodule kept in `.git/modules`, which git goes back to when it
	// checks the submodule out again.
	limits: NodeJS.ProcessEnv;
}

// Looks into every directory. The agent can put a repository in any of them,
// also in those that package managers unpack.
async function repositoriesIn(rootPath: string): Promise<Repository[]> {
	const found: Repository[] = [];
	async function visit(dir: string): Promise<void> {
		if (isGitRepository(dir)) {
			// Git goes on to a directory further up when it cannot use this one.
			const limits = { GIT_CEILING_DIRECTORIES: dirname(dir) };
			found.push({ dir, limits });
		}
		const inner = (await entriesIn(dir)).filter(
			(entry) => entry.isDirectory() && !namesGitInternals(entry.name),
		);
		await Promise.all(inner.map(({ name }) => visit(join(dir, name))));
	}
	await visit(rootPath);
	return found;
}

async function submodulesKeptIn(modules: string): Promise<Repository[]> {
	const found: Repository[] = [];
	for (const entry of await entriesIn(modules)) {
		if (!entry.isDirectory()) continue;
		const dir = join(modules, entry.name);
		// The name of a submodule can have several parts.
		if (!existsSync(join(dir, "HEAD"))) {
			found.push(...(await submodulesKeptIn(dir)));
			continue;
		}
		found.push({ dir, limits: { GIT_DIR: dir, GIT_WORK_TREE: dir } });
	}
	return found;
}

interface GitDirectories {
	// The same directory, except in a worktree made with `git worktree add`.
	own: string;
	common: string;
}

// Undefined when git cannot use the repository either.
async function directoriesOf(
	dir: string,
	git: Git,
): Promise<GitDirectories | undefined> {
	try {
		const [own = "", common = ""] = (
			await git("rev-parse", "--git-dir", "--git-common-dir")
		)
			.trimEnd()
			.split("\n")
			.map((path) => realpathSync.native(resolve(dir, path)));
		return { own, common };
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === 128) {
			return undefined;
		}
		throw error;
	}
}

// A worktree of a repository outside the workspace. That repository has a note
// of it, so `.git` here does not just name somebody's repository.
function isWorktreeOf({ own, common }: GitDirectories, dir: string): boolean {
	if (dirname(dirname(own)) !== common) return false;
	try {
		const note = readFileSync(join(own, "gitdir"), "utf8").trim();
		return realpathSync.native(dirname(resolve(own, note))) === dir;
	} catch {
		return false;
	}
}

async function linkOutOf(
	roots: readonly string[],
	gitDir: string,
): Promise<string | undefined> {
	const waiting = [gitDir];
	for (const dir of waiting) {
		for (const entry of await entriesIn(dir)) {
			const path = join(dir, entry.name);
			// Git runs no hooks here, and names the files it adds to objects itself.
			if (dir === gitDir && ["hooks", "objects"].includes(entry.name)) continue;
			if (entry.isDirectory()) waiting.push(path);
			if (!entry.isSymbolicLink()) continue;
			if (!existsSync(path)) return path;
			const target = realpathSync.native(path);
			if (!roots.some((root) => within(root, target))) return path;
		}
	}
	return undefined;
}

// What an unfinished rebase or cherry-pick does next. A merge strategy with a
// slash in its name is a program in the workspace.
const unfinished: ReadonlyArray<readonly [file: string, runsPrograms: RegExp]> =
	[
		["rebase-merge/git-rebase-todo", /^\s*(x|exec)\s/m],
		["rebase-merge/strategy", /[\\/]/],
		["sequencer/opts", /[\\/]/],
	];

function textOf(path: string): string {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return "";
	}
}

async function problemIn(
	rootPath: string,
	{ dir, limits }: Repository,
	directories: GitDirectories,
	settings: readonly GitSetting[],
	git: Git,
): Promise<string | undefined> {
	const { own, common } = directories;
	if (
		!(within(rootPath, own) && within(rootPath, common)) &&
		!isWorktreeOf(directories, dir)
	) {
		return "belongs to a repository outside the workspace";
	}
	const strange = settings.find(({ key }) => !isAllowed(key));
	if (strange !== undefined) {
		return `sets ${strange.key}, which Pupa does not know to be harmless when git runs for the owner`;
	}
	if (
		limits.GIT_WORK_TREE === undefined &&
		settings.some(({ key }) => key === "core.worktree")
	) {
		const files = (await git("rev-parse", "--show-toplevel")).trimEnd();
		if (realpathSync.native(files) !== dir) {
			return "keeps its files in another directory";
		}
	}
	for (const gitDir of new Set([own, common])) {
		const link = await linkOutOf([rootPath, common], gitDir);
		if (link === undefined) continue;
		return `has a link that leads out of the workspace, ${relative(rootPath, link)}`;
	}
	return unfinished.some(([file, runsPrograms]) =>
		runsPrograms.test(textOf(join(own, file))),
	)
		? "is in the middle of a rebase or cherry-pick that runs programs"
		: undefined;
}

// The settings that keep git from doing what a repository says and the owner
// did not read. The agent can write everything in the repositories of its
// workspace. Throws when a repository asks for something no setting can stop.
export async function ownerGitSettings({
	rootPath,
	cwd,
	env,
	blocked,
}: {
	rootPath: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
	blocked: readonly string[];
}): Promise<readonly GitPair[]> {
	const program = lookupCommand("git", cwd, env, blocked);
	if (program.kind !== "found") return [];
	const { path } = program;
	const marked = withGitSettings(env, [[marker, "true"]]);
	function gitIn(dir: string, limits: NodeJS.ProcessEnv = {}): Git {
		return async (...args) => {
			const { stdout } = await promisify(execFile)(path, args, {
				cwd: dir,
				env: { ...marked, ...limits },
				timeout: 10_000,
				maxBuffer: 8 * 1024 * 1024,
				windowsHide: true,
			});
			return stdout;
		};
	}
	const root = realpathSync.native(rootPath);
	const settings = await settingsOf(gitIn(cwd));
	const waiting = await repositoriesIn(root);
	const checked = new Set<string>();
	for (const repository of waiting) {
		const { dir, limits } = repository;
		const git = gitIn(dir, limits);
		const directories = await directoriesOf(dir, git);
		if (directories === undefined) continue;
		const { own, common } = directories;
		if (limits.GIT_DIR !== undefined && checked.has(own)) continue;
		checked.add(own);
		const its = (await settingsOf(git)).filter(
			({ fromRepository }) => fromRepository,
		);
		const problem = await problemIn(root, repository, directories, its, git);
		if (problem !== undefined) {
			const name = relative(root, dir);
			throw new Error(
				`The repository ${name === "" ? "in the workspace" : `in ${name}`} ${problem}. Undo that and call the tool again.`,
			);
		}
		settings.push(...its);
		for (const gitDir of new Set([own, common])) {
			waiting.push(...(await submodulesKeptIn(join(gitDir, "modules"))));
		}
	}
	return pinsFor(settings, env);
}
