# Maho Studio

面向算子的通用调度框架。当前分支是新架构脚手架，提供模块边界、插件开发规范和静态检查。调度器和插件尚未实现。

[架构与依赖方向](docs/PROGRAMMABLE_GAME_PIPELINE_ARCHITECTURE.md) · [插件开发规范](sdk/README.md)

## 调度层

| 目录 | 职责 |
| --- | --- |
| [src/core](src/core/README.md) | 算子契约与类型系统 |
| [src/runtime](src/runtime/README.md) | 调度与执行 |
| [src/registry](src/registry/README.md) | 能力注册与发现 |
| [src/coordination](src/coordination/README.md) | 并发与事务协调 |
| [src/evidence](src/evidence/README.md) | 执行证据与追溯 |

## 插件目录

各目录描述独立的开发范围。表格按用途分组，不限制将来接入的工具或能力。

| 用途 | 插件 |
| --- | --- |
| 内容制作 | [Blender](plugins/blender/README.md) · [Houdini](plugins/houdini/README.md) · [Substance](plugins/substance/README.md) · [角色](plugins/character/README.md) · [动画](plugins/animation/README.md) |
| 资产流转 | [资产库](plugins/asset-library/README.md) · [资产编译](plugins/asset-compiler/README.md) |
| 游戏运行 | [Maho](plugins/maho/README.md) |
| 规划与反馈 | [视觉评审](plugins/visual-review/README.md) · [Agent 规划](plugins/agent-planner/README.md) · [学习](plugins/learning/README.md) |

## 本地检查

使用 Node.js 24，在仓库根目录执行以下命令。

```sh
npm run check
npm test
```

仅检查源码和仓库结构。无需安装依赖、初始化子模块、启动外部软件或访问资产库。
