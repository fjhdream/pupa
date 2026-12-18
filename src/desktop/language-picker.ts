export const pickerStyle = `
.language {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
}
.language select {
  field-sizing: content;
  min-width: 44px;
  min-height: 44px;
  padding: 0 4px;
  border: 0;
  border-radius: 4px;
  background: var(--paper);
  color: var(--ink);
  font: inherit;
  cursor: pointer;
}
.language select:hover { background: var(--wash); }
.language select:focus-visible { outline: 2px solid var(--accent); }
`;

export const languagePicker = `<label class="language">
  <span id="language-label"></span>
  <select id="language">
    <option value="system"></option>
    <option value="zh-CN" lang="zh-CN">简体中文</option>
    <option value="en" lang="en">English</option>
  </select>
</label>`;

export const languageScript = `
const picker = document.getElementById("language");
const t = (zh, en) => document.documentElement.lang === "en" ? en : zh;
function applyLanguage(choice, locale) {
  document.documentElement.lang = locale;
  document.getElementById("language-label").textContent = t("语言", "Language");
  picker.options[0].textContent = t("跟随系统", "Follow system");
  picker.value = choice;
  localize();
}
picker.addEventListener("change", () => window.pupaLanguage.set(picker.value));
applyLanguage(window.pupaLanguage.choice, window.pupaLanguage.locale);
window.pupaLanguage.onChange(applyLanguage);
`;
