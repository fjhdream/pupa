import { runDesktop } from "../src/desktop/app.ts";
import { scriptedRunners } from "./runners.ts";

void runDesktop({ runners: () => scriptedRunners, show: false });
