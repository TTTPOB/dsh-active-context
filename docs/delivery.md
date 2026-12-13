# ACP 构建与成品验证

需要 Node.js 24、pnpm 11.28.5 与网络。依赖使用用户级 store 和默认 cache；源码检查入口见[行为核对](review-guide.md#源码验证入口)。ACP 的准确版本与 peers 以 package.json 为准，Session／Query 需要配套 rc.1 fork。

## 本地构建与打包

使用 Node.js 24.22.3 和 pnpm 11.28.5。编译与隔离验收均使用工作区和发布清单固定的 RC1 fork。不要将本机路径写入锁文件。

```sh
export NODE_OPTIONS=--max-old-space-size=4096
pnpm install --frozen-lockfile
pnpm pack --pack-destination dist/release
```

`prepack` 运行严格 TypeScript 构建，成品包含 JavaScript、声明文件与文档。正式 profile 只安装 ACP，由 Host 提供 Cordis／DSH 服务 peers。Schemastery 由 ACP 的运行依赖安装，Host 可校验其 Schema，无需共享实例或核对两者版本相等。ACP 不依赖 session-tools。

## 隔离安装验证

在仓库根目录读取发布清单里的正式制品地址：

```sh
unset DSH_FORK_DIR
asset() { node -p "require('./.github/release-dependencies.json').dependencies['@deepseek-ai/dsh-session-$1'].source"; }
node tests/delivery/run.mjs \
  --acp "$PWD/dist/release/dsh-active-context-0.8.2.tgz" \
  --store "$(asset store)" --query "$(asset query)" --sqlite "$(asset query-sqlite)"
```

入口在 ignored `.scratch/text-anchors/delivery/` 下安装独立 DSH 依赖根与只含 ACP 的 profile，关闭 profile 自动安装 peers。测试使用生产 `createRuntimeResolution`／`PluginPackages` 与进程内 Loader，核对服务 peer 身份、包版本、built entry、schema、相邻区间压缩、来源范围、清理、提醒、最终回答、replay 和卸载。源码 PTC 回归另验证规范程序、部分失败、取消、策略覆盖与成功 root pair 清理。

入口不启动 Host，也不访问真实 profile、installation 或 Harness 状态；资源在 finally 清理。`DSH_CONFIG_TEST_ROOT` 可指定验证拥有的暂存目录；`renderedConfigurationVerified: false` 表示没有验证整份日用配置。兼容检查需要的 test-local grants 仅作用于隔离 profile，不代替真实部署授权。

## 发布前提

更新 Host 时，核对 `.github/release-dependencies.json` 与 workspace overrides 的版本、下载地址并用 pnpm 更新锁文件。不能用官方 Query 代替捕获验收。主线 CI 通过后才从对应提交推送版本标签，由 GitHub Actions 发布。发布不激活 Host。
