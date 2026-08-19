# Changelog

本项目的显著变更记录在此文件中。

## Unreleased

## 0.2.0 - 2026-08-19

### Added

- 固定内存的 dispatch 延迟直方图、近似 p50/p95、最大耗时和慢调用率。
- 基于失败率与慢调用率的健康状态和可配置阈值。
- 进程级、Session 级和按工具拆分的当前并发与峰值并发。
- 单调观察窗口以及 `diagnostics_report` 的排序和数量限制参数。
- DeepSeek Harness `0.1.0-rc.6`、`0.1.0-rc.7` 真实 profile 安装矩阵。

### Changed

- 诊断报告结构升级至版本 2。
- 安装文档说明 `pnpm` PATH、profile、`DSH_HOME` 和重启要求。

## 0.1.0 - 2026-08-17

### Added

- 隐私优先的进程级与 Session 级内存指标聚合。
- `diagnostics_report` 脱敏报告工具。
- 工具 dispatch 耗时、最终结果、Session 事件类型与 Agent 错误类名统计。
- 高基数名称的有界 `<other>` 聚合。
- 生命周期、脱敏、真实 ToolRuntime 和打包产物消费测试。
- Node.js 22.19 与 26 的 GitHub Actions CI。
