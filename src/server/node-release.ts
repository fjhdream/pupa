export interface NodeRelease {
	version: string;
	checksums: string;
}

// The Node.js that /connect.sh downloads for a computer without one. To move to
// a newer version, copy its lines from
// https://nodejs.org/dist/<version>/SHASUMS256.txt.
export const nodeRelease: NodeRelease = {
	version: "v24.24.0",
	checksums: `
a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14  node-v24.24.0-darwin-arm64.tar.gz
b44dda7ea8b483f634fc68905757ce3f75f20a52467d748a12dfc364eb605960  node-v24.24.0-darwin-arm64.tar.xz
584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272  node-v24.24.0-darwin-x64.tar.gz
9f749d88dc6e897408052afabe47634f9543b3f79a1e019324cbc8adba4c4862  node-v24.24.0-darwin-x64.tar.xz
b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8  node-v24.24.0-linux-arm64.tar.gz
1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31  node-v24.24.0-linux-arm64.tar.xz
dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937  node-v24.24.0-linux-x64.tar.gz
e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17  node-v24.24.0-linux-x64.tar.xz
`.trim(),
};
