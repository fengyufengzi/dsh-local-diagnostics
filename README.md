# dsh-local-diagnostics

[![CI](https://github.com/fengyufengzi/dsh-local-diagnostics/actions/workflows/ci.yml/badge.svg)](https://github.com/fengyufengzi/dsh-local-diagnostics/actions/workflows/ci.yml)

一个面向 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的隐私优先、本地内存诊断插件。

它通过 Harness 已公开的 Cordis 扩展点观察运行状态，不修改 Agent Loop：

- `tools/execute`：测量 dispatch 阶段耗时，并始终调用 `next()`；
- `tools/result`：统计最终成功、失败以及结构化错误码；
- `session/event`：只统计事件类型；
- `agent/error`：只统计错误类名；
- `diagnostics_report`：返回当前 Session 的脱敏聚合报告、健康状态、延迟分布和并发峰值。

## 隐私保证

插件不采集提示词、消息、工具参数、工具输出、错误消息、Session ID、文件路径或凭证，也不写磁盘、不发送网络请求。完整边界见 [docs/privacy.md](docs/privacy.md)。

## 环境要求

- Node.js `^22.19.0 || >=24.0.0`
- pnpm `11.7.0`
- DeepSeek Harness `0.1.0-rc.6` 或 `0.1.0-rc.7`

Harness 尚处于开发者预览阶段，插件 API 可能发生破坏性变化。

## 本地开发

```sh
corepack pnpm install
corepack enable pnpm
corepack pnpm run check
```

`dsh plugin` 会直接调用 PATH 中的 `pnpm`，因此真实 profile 测试前需要执行一次 `corepack enable pnpm`。`check` 依次执行类型检查、单元测试、构建，把真实 `.tgz` 安装到隔离的消费项目中验证发布入口，并安装进临时 DSH profile 后检查最终配置。只运行打包或 profile 消费测试：

```sh
corepack pnpm run build
corepack pnpm run test:package
DSH_VERSION=0.1.0-rc.7 corepack pnpm run test:profile
```

## 安装到 DSH profile

从本项目目录安装当前 checkout：

```sh
corepack pnpm run build
corepack enable pnpm
npx @deepseek-ai/dsh@0.1.0-rc.7 plugin --profile web add .
npx @deepseek-ai/dsh@0.1.0-rc.7 --profile web --dump-config
npx @deepseek-ai/dsh@0.1.0-rc.7 --profile web
```

安装与启动必须使用相同的 profile 和 `DSH_HOME`。安装后重启 Harness，然后要求 Agent 调用 `diagnostics_report`。例如：

```text
请调用 diagnostics_report，按 slowest 排序并最多返回 10 个工具。
```

`sort` 支持 `name`、`slowest`、`most-called` 和 `most-failed`；`limit` 支持 `5`、`10`、`20`、`50` 和 `100`。移除插件：

```sh
npx @deepseek-ai/dsh@0.1.0-rc.7 plugin --profile web remove dsh-local-diagnostics
```

如果安装时报 `pnpm not found on PATH`，运行 `corepack enable pnpm` 后重试。若当前 Node 安装目录不可写，可在一次性命令中同时提供 pnpm：

```sh
npx --yes --package pnpm@11.7.0 --package @deepseek-ai/dsh@0.1.0-rc.7 \
  dsh plugin --profile web add .
```

## 配置

```yaml
- insert:
    - id: local-diagnostics
      name: dsh-local-diagnostics
      config:
        maxDistinctValues: 128
        histogramBucketsMs: [10, 50, 100, 500, 1000, 5000]
        slowThresholdMs: 1000
        warningFailureRate: 0.1
        criticalFailureRate: 0.3
        warningSlowCallRate: 0.1
        criticalSlowCallRate: 0.3
```

- `maxDistinctValues`：每类统计保留的精确名称上限，超出的名称归入 `<other>`；
- `histogramBucketsMs`：严格递增的 dispatch 耗时桶上界，用于计算有界的近似 p50/p95；
- `slowThresholdMs`：达到该 dispatch 耗时的调用计为慢调用；
- `warningFailureRate` / `criticalFailureRate`：失败率健康阈值；
- `warningSlowCallRate` / `criticalSlowCallRate`：慢调用率健康阈值。

警告阈值不能大于对应的严重阈值，无效配置会在插件加载时失败。

## 报告语义

报告版本为 `2`，包括：

- `window.observedForMs`：当前聚合器已经观察的单调时长；
- `health`：由失败率和慢调用率确定的 `healthy`、`degraded` 或 `unhealthy`；
- `tools.failureRate`、`slowCallRate`、`maxDispatchMs` 和近似 p50/p95；
- `tools.inFlight` 和 `peakInFlight`；
- 固定桶累计计数及最高桶以上的调用数；
- 按工具名称拆分的同类指标。

百分位由固定桶估算；落在最高桶以上的百分位使用已观察到的最大 dispatch 耗时。报告工具不统计自身。完整验收步骤见 [docs/acceptance-test.md](docs/acceptance-test.md)。

## 当前限制

- 数据仅覆盖插件本次加载之后的进程生命周期。
- 重启和插件热重载都会清空统计。
- timing 是 dispatch 阶段耗时，不含审批和结果渲染。
- 没有 UI、文件导出、OpenTelemetry 或跨进程聚合。

## License

MIT
