# Pupa 印本 · MUST FOLLOW

所有界面改动必须先读 [印本规范与验收清单](docs/design/print.md)和[交互设计规范](docs/design/guidelines.md)，提交前逐项检查。

- Pupa 源自佛经「七张半煎饼」。让人看见促成交付的提问、草稿与修改，不能只给最后一版记功。禁用虫蛹、羽化意象。
- 产品名称写作 Pupa。界面只能复用 `BrandMark` 单色小写字标，侧栏 60 × 20，不加独立装饰。浏览器和模式页取字标 `p`，macOS 启动图标使用「小半 · 侧探」：从左侧探头，双手搭在纸边，眼神好奇，脸和手用单色朱红；七张半插画只在欢迎页和故事页使用。
- 暖纸 `--bg #fffefa`、侧栏 `--bg-sidebar #f6f5ef`、墨字 `--text #23231f`、朱红主操作 `--accent-fill #c63b19`。克制用色，保留深色模式。颜色字面量仅限 `:root` 主题变量。字体仅用 `--font-sans`、`--font-serif`、`--font-mono` 或继承。
- 主操作只强调一次。常驻提示限一句、32 个非空白字符，占位文字限 16 个。风险、权限、错误恢复与读屏说明须完整。提交前运行 `pnpm check:print`。
- 状态、贡献、成员与可用操作必须来自真实数据和权限。真人圆头像，Agent 圆角方头像，身份有文字可读。
- 必须支持窄屏、键盘、可见焦点、无障碍名称和减少动态效果。浅深两套主题均检查对比度。窄屏关键触控目标至少 44 × 44 CSS 像素。运行 `pnpm check:web`，交互改动另跑 `pnpm build && pnpm exec playwright test e2e/design-guidelines.spec.ts`。
