# ACP 构建与成品验证

需要 Node.js 24、pnpm 11.28.5 与网络。依赖使用用户级 store 和默认 cache；源码检查入口见[行为核对](review-guide.md#源码验证入口)。ACP 的准确版本与 peers 以 package.json 为准，Session／Query 需要配套 rc.1 fork。

## 本地构建与打包

使用 Node.js 24.22.3 和 pnpm 11.28.5。官方 RC1 依赖用于编译；行为验收使用与 Host 一致的本地 tarball。不要将临时覆盖或本机路径写入已提交的锁文件。

```sh
export NODE_OPTIONS=--max-old-space-size=4096
pnpm install --frozen-lockfile
pnpm pack --pack-destination dist/release
```

`prepack` 运行严格 TypeScript 构建，成品包含 JavaScript、声明文件与文档。正式 profile 只安装 ACP，由 Host 提供 Cordis／DSH 服务 peers。Schemastery 由 ACP 的运行依赖安装，Host 可校验其 Schema，无需共享实例或核对两者版本相等。ACP 不依赖 session-tools。

## 隔离安装验证

将 `DSH_FORK_DIR` 指向包含同一批次 Host 包的实际目录。以下脚本从中选择构建依赖，并显式传入需要核验的资产：

```sh
export DSH_FORK_DIR=/absolute/path/to/deepseek-harness/dist/daily-driver
node tests/delivery/run.mjs \
  --acp "$PWD/dist/release/dsh-active-context-0.8.2.tgz" \
  --store "$DSH_FORK_DIR/deepseek-ai-dsh-session-store-0.3.0-rc.1-fork1.tgz" \
  --query "$DSH_FORK_DIR/deepseek-ai-dsh-session-query-0.3.0-rc.1-fork1.tgz" \
  --sqlite "$DSH_FORK_DIR/deepseek-ai-dsh-session-query-sqlite-0.3.0-rc.1-fork1.tgz"
```

入口在 ignored `.scratch/text-anchors/delivery/` 下安装独立 DSH 依赖根与只含 ACP 的 profile，关闭 profile 自动安装 peers。测试使用生产 `createRuntimeResolution`／`PluginPackages` 与进程内 Loader，核对服务 peer 身份、包版本、built entry、schema、相邻区间压缩、来源范围、清理、提醒、最终回答、replay 和卸载。源码 PTC 回归另验证规范程序、部分失败、取消、策略覆盖与成功 root pair 清理。

入口不启动 Host，也不访问真实 profile、installation 或 Harness 状态；资源在 finally 清理。`DSH_CONFIG_TEST_ROOT` 可指定验证拥有的暂存目录；`renderedConfigurationVerified: false` 表示没有验证整份日用配置。兼容检查需要的 test-local grants 仅作用于隔离 profile，不代替真实部署授权。

## 发布前提

等 Host fork 发布后，核实 `.github/release-dependencies.json` 中每个包的版本与真实下载地址，再配置 workspace overrides 并用 pnpm 更新锁文件。不能用官方 Query 代替捕获验收。

本地构建、资产发布、正式配置安装和 Host 激活各自验证。新 URL 只在资产发布并核实后填写；不可复用或覆盖旧版本产物。此次升级不执行发布或激活。
