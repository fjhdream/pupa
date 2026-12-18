import { parseLanguageChoice } from "@pupa/contract/language.ts";
import { chooseLanguage, t, useLanguageChoice, useLocale } from "./i18n.ts";

export function LanguagePicker() {
	const choice = useLanguageChoice();
	useLocale();
	return (
		<label className="language-picker">
			{t("语言", "Language")}
			<select
				value={choice}
				onChange={(event) =>
					chooseLanguage(parseLanguageChoice(event.currentTarget.value))
				}
			>
				<option value="system">{t("跟随系统", "Follow system")}</option>
				<option value="zh-CN" lang="zh-CN">
					简体中文
				</option>
				<option value="en" lang="en">
					English
				</option>
			</select>
		</label>
	);
}
