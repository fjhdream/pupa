export const e2e = {
	scriptedPort: 4317,
	livePort: 4318,
	stepDelayMs: 700,
	scriptedReply: "已经创建 `hello.txt`，内容是 `你好，Pupa`，共 13 个字节。",
	failTrigger: "#让它失败",
	failureText: "构建失败：pnpm build 以退出码 1 结束，找不到模块 ./missing.ts",
	deniedTrigger: "#拒绝一步",
	deniedReply: "我没能清理构建目录：删除命令被拒绝了。",
	dropStreamsPath: "/__e2e/drop-streams",
};
