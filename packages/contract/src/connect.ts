// The script a person runs to connect a computer. It sits outside /api because
// curl sends no contract version and would be refused there.
export const connectScriptPath = "/connect.sh";

export function connectCommand(origin: string): string {
	return `curl -fsSL ${origin}${connectScriptPath} | sh`;
}
