import { createInterface } from "node:readline";

export class TokenPromptCancelledError extends Error {
	override name = "TokenPromptCancelledError";
}

const readLine = async (input: NodeJS.ReadStream) => {
	const lines = createInterface({ input, terminal: false });
	for await (const line of lines) {
		lines.close();
		return line;
	}
	return "";
};

const readHidden = (
	input: NodeJS.ReadStream,
	output: NodeJS.WriteStream,
	prompt: string,
) =>
	new Promise<string>((resolve, reject) => {
		let typed = "";
		const finish = () => {
			input.off("data", onData);
			input.setRawMode(false);
			input.pause();
			output.write("\n");
		};
		const onData = (chunk: Buffer) => {
			for (const char of chunk.toString("utf8")) {
				if (char === "\r" || char === "\n") {
					finish();
					resolve(typed);
					return;
				}
				if (char === "\u0003" || char === "\u0004") {
					finish();
					reject(new TokenPromptCancelledError("No token was entered."));
					return;
				}
				typed =
					char === "\u007f" || char === "\b"
						? typed.slice(0, -1)
						: typed + char;
			}
		};
		input.setRawMode(true);
		output.write(prompt);
		input.on("data", onData);
		input.resume();
	});

export const askForToken = async (
	input: NodeJS.ReadStream,
	output: NodeJS.WriteStream,
	{ hasSaved = false }: { hasSaved?: boolean } = {},
) => {
	if (!input.isTTY) return (await readLine(input)).trim();
	const prompt = hasSaved
		? "Machine token (input hidden, press Enter to use the saved one): "
		: "Machine token (input hidden): ";
	return (await readHidden(input, output, prompt)).trim();
};
