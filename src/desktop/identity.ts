export const desktopIdentity = {
	productName: "Pupa",
	bundleId: "com.github.h-ai-data.pupa",
	executable: "Pupa",
	iconFile: "pupa.icns",
	iconDrawing: "src/desktop/app-icon.svg",
} as const;

export type DesktopIdentity = typeof desktopIdentity;

export const bundleInfo = (version: string) => ({
	CFBundleName: desktopIdentity.productName,
	CFBundleDisplayName: desktopIdentity.productName,
	CFBundleIdentifier: desktopIdentity.bundleId,
	CFBundleExecutable: desktopIdentity.executable,
	CFBundleShortVersionString: version,
	CFBundleVersion: version,
	CFBundleIconFile: desktopIdentity.iconFile,
});

export const openCommand = (
	platform: NodeJS.Platform,
	paths: {
		readonly appPath: string;
		readonly branded: string;
		readonly electron: string;
	},
) => ({
	command: platform === "darwin" ? paths.branded : paths.electron,
	args: [paths.appPath] as const,
});
