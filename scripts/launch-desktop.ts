import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
	bundleInfo,
	desktopIdentity,
	openCommand,
} from "../src/desktop/identity.ts";
import {
	brandMacApp,
	copyElectronApp,
	electronPackageJson,
	signMacApp,
} from "./brand-mac-app.ts";
import { buildDesktop } from "./desktop-payload.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const devDir = join(root, "dist", "desktop", ".dev");
const devBundle = join(devDir, `${desktopIdentity.productName}.app`);
const drawing = join(root, desktopIdentity.iconDrawing);

const readJson = (path: string) =>
	z
		.object({ version: z.string().min(1) })
		.parse(JSON.parse(readFileSync(path, "utf8")));

const electronExecutable = () =>
	z.string().parse(createRequire(import.meta.url)("electron"));

const electronPackageVersion = (executable: string) =>
	readJson(electronPackageJson(executable)).version;

const brandedExecutable = () =>
	join(devBundle, "Contents", "MacOS", desktopIdentity.executable);

const stampFor = (electronVersion: string, appVersion: string) => {
	const icon = statSync(drawing);
	return JSON.stringify({
		electronVersion,
		info: bundleInfo(appVersion),
		iconMtimeMs: Math.round(icon.mtimeMs),
		iconSize: icon.size,
	});
};

const prepareMacApp = (executable: string, appVersion: string) => {
	const stampPath = join(devDir, "stamp.json");
	const stamp = stampFor(electronPackageVersion(executable), appVersion);
	if (
		existsSync(brandedExecutable()) &&
		existsSync(stampPath) &&
		readFileSync(stampPath, "utf8") === stamp
	) {
		return;
	}
	const scratch = join(devDir, "scratch");
	rmSync(devBundle, { recursive: true, force: true });
	rmSync(scratch, { recursive: true, force: true });
	mkdirSync(devDir, { recursive: true });
	copyElectronApp(executable, devBundle);
	brandMacApp(devBundle, { version: appVersion, drawing, scratch });
	rmSync(scratch, { recursive: true, force: true });
	signMacApp(devBundle);
	utimesSync(devBundle, new Date(), new Date());
	writeFileSync(stampPath, stamp);
};

const appVersion = readJson(join(root, "package.json")).version;
const executable = electronExecutable();
if (process.platform === "darwin") prepareMacApp(executable, appVersion);

mkdirSync(devDir, { recursive: true });
const appPath = mkdtempSync(join(devDir, "app-"));
process.on("exit", () => rmSync(appPath, { recursive: true, force: true }));
buildDesktop(appPath);

const command = openCommand(process.platform, {
	appPath,
	branded: brandedExecutable(),
	electron: executable,
});

if (process.argv.includes("--dry-run")) {
	process.stdout.write(`${command.command} ${command.args.join(" ")}\n`);
} else {
	const child = spawn(command.command, [...command.args], {
		cwd: root,
		stdio: "inherit",
	});
	child.on("error", (error: NodeJS.ErrnoException) => {
		process.stderr.write(`${error.message}\n`);
		process.exit(1);
	});
	child.on("exit", (code) => {
		process.exit(code ?? 1);
	});
}
