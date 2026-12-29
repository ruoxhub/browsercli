# 浏览器测试与基线对照

在仓库根目录使用 Node 24，安装依赖、FFmpeg 和 FFprobe。扩展测试需要支持加载本地 MV3 扩展的 Chrome for Testing 或 Chromium。CI 将 Chrome for Testing 以完整版本号为键，缓存到 `~/.cache/browsercli/chrome-for-testing/<version>/`。本地可把各版本 Linux 压缩包分别解压到对应目录，复用同一份浏览器。

```sh
export CHROME_PATH="$HOME/.cache/browsercli/chrome-for-testing/147.0.7727.15/chrome-linux64/chrome"
npm run browser:doctor
npm run build
npm run test:browser:extended
```

`browser:doctor` 打印浏览器路径、Chrome、Node、Patchright、FFmpeg、FFprobe 版本和显示环境。找不到浏览器、FFmpeg 或 FFprobe 时退出码为 1。无显示器的 Linux 环境可用 `xvfb-run -a npm run test:browser:extended`。WSL 可用 `npm run build:tsc` 构建，修改源码或测试后需重新构建。

## 套件归属

- CI 的 `verify` 作业用 `RUN_BROWSER_TESTS=true` 和 `test:browser:no-build` 覆盖 CLI 生命周期、定位器和脚本恢复。
- 独立 CI 作业 `browser-extended` 用 `test:browser:extended` 串行运行五个完整文件，覆盖日志点映射、DOM 和输入、网络与调试、页面能力和浏览器目标检查。
- `npm run test:browser:full` 按需串行运行全部 E2E、集成测试和定位器测试。
- `tests/unit/browser/BrowserManager.test.ts` 和 `tests/property/browser-manager.property.test.ts` 单独验证管理器的生命周期与属性约束，沿用各自的单元、属性测试入口。两者在默认环境下会跳过，需分别使用 `RUN_BROWSER_TESTS=true npm run test:unit` 和 `RUN_BROWSER_TESTS=true npm run test:property`。
- `npm run check:browser-suites` 已纳入 `verify`。在 `tests/e2e`、`tests/integration` 下增删 `*.test.ts` 或新增使用浏览器环境开关的测试时，同步更新 [套件清单](../../scripts/browser-tests.ts)。将稳定且需要每次 CI 回归的文件放进 `extended`，其余放进 `full`。

## 版本矩阵与对照

```sh
npm run test:browser:matrix -- "$CHROME_PATH" "$HOME/.cache/browsercli/chrome-for-testing/159.0.8154.112/chrome-linux64/chrome"
npm run compare:test-results -- baseline.json candidate.json
```

矩阵按传入路径依次运行 `extended`。任一版本失败会继续其余版本，最终返回非零。`extended`、`full` 和 `matrix` 复用构建产物，启用浏览器测试并启动本地隔离会话。任一文件没有执行用例或全部跳过时命令失败。每次执行会打印 `artifacts/tasks/browser-tests/<run>/<序号>.json`，记录 Git HEAD、环境、命令、用例状态和失败原因。报告仅留在本地。

在基线和候选提交各自的干净工作树中，用相同的构建命令、浏览器版本和套件生成报告。混用 SWC 和 TSC 会改变 Node 断言错误里的代码片段。将两份报告的实际路径依次传给 `compare:test-results`，保存 JSON 时使用 `npm run --silent compare:test-results -- baseline.json candidate.json > comparison.json`。

对照按文件与完整用例名匹配，列出持续失败和已修复项。出现新增失败、失败原因变化、新增跳过、缺失用例、套件不一致，或输入报告无效、为空、含重复用例时，命令以 1 退出。
