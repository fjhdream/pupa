// The one MCP tool Pupa gives every agent program: ask the owner of this
// computer to run a command the agent may not run itself. The machine program
// serves it on this computer's loopback address and runs an allowed command
// itself, so no agent program ever leaves its sandbox.
export const ownerToolServer = "pupa";
export const ownerToolName = "run_as_owner";

// The owner has ten minutes, and an allowed command may take a while.
// Every program's own tool timeout has to be longer than both together.
export const ownerToolTimeoutMs = 60 * 60_000;

export interface OwnerTool {
	readonly url: string;
}

// What each agent reads next to its task. The programs differ in how they
// show a tool's name, so the text names the tool and the server.
export const ownerToolGuidance = [
	`Your shell is sandboxed. A command that needs the network, a login, or a file you may not write fails there, such as git clone, git push, gh pr create, or a git commit that cannot write to .git. The error often looks like the other side's fault: could not resolve host, failed to connect, authentication failed, permission denied, remote rejected. You cannot tell the difference from inside, so do not report it as an outage. Call the ${ownerToolName} tool of the ${ownerToolServer} server. It asks the owner of this computer to run that one command for you, waits for the answer, and returns the output.`,
	"Try the command yourself once. When it fails that way, ask for one plain command at a time, written the way the owner should read it, with a one-sentence reason in the language of the request. Do not chain commands with && or ;, and do not wrap one in a script. The command already runs in your working directory: use `cwd` for a subdirectory, and do not write absolute paths. Never end your work with such a step undone before you have called this tool for it.",
	"Work on a branch, commit, and push that branch. When the task changes code in a repository, the result the room wants is a pull request.",
	"When the owner refuses, or has not answered yet, do not look for another way to do the same thing. Finish what you can, and name the missing command in your reply.",
].join("\n");
