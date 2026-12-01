import { Menu } from "electron";
import { applicationMenuTemplate, type DataMenu } from "./menu-template.ts";

export * from "./menu-template.ts";

export const buildApplicationMenu = (menu: DataMenu) =>
	Menu.buildFromTemplate(applicationMenuTemplate(menu));
