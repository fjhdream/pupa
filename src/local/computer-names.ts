import { hostname, userInfo } from "node:os";
import { DisplayName } from "../../packages/contract/src/web-api.ts";

const nameOr = (read: () => string, fallback: string) => {
	try {
		return DisplayName.safeParse(read().trim().slice(0, 60)).data ?? fallback;
	} catch {
		return fallback;
	}
};

export const namesOfThisComputer = () => ({
	personName: nameOr(() => userInfo().username, "我"),
	machineName: nameOr(hostname, "这台电脑"),
});
