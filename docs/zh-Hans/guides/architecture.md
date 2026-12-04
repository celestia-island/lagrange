# 架构

Lagrange 是单个 crate（`lagrange-library`），同时提供一个库和一个
`lagrange` 命令行工具。

## 流水线

docs 树经由**一条车道**——hikari 外壳——产出：

```mermaid
flowchart TD
    md[markdown] --> pest[pest parser]
    pest --> ast[AST]
    ast --> vdom[tairitsu VDom]
    vdom --> html[HTML 正文]
    ast --> knowledge[knowledge.json]
    knowledge --> manifest[docs-manifest.json]
    manifest --> webui[webui SSR 渲染器]
    webui --> shell[外壳组件]
    shell --> pages[每语言一页]
    webui --> hydration[hydration 包]
```

渲染器来自 webui 产物——仓根（`packages/webui/dist-docs`），或任意位置经
`LAGRANGE_WEBUI_DIR` 指定；`just docs` 与 CI 都先经 pnpm 构建产物。产物是
构建输入，与 docs 树同级：每个页面都由真正的 hikari 组件树渲染——与家族
各控制台同一套 `HkFaceShell` / `HkAdminHeader` 外壳，站点 logo 占品牌槽、
语言与主题按钮在右上角动作区、SUMMARY 侧栏带轨道折叠。搜索在桌面是内联
输入框，768px 以下收成一枚图标按钮并弹出底部面板；没有页脚状态带（静态、
无账号的站点没有状态可报）。页面使用按语言的 URL（`<lang>/<path>.html`）；
扁平页面路径变为按语言协商的重定向 stub。

没有回退外壳。缺产物或缺 Node 时，`lagrange build` 直接失败并写明补救
（`pnpm --dir packages/webui build:docs:all`），不会发布任何内容；失败的
构建在 `build_status.json` 记为 `ok:false`——它的输出目录不是一个站点。

## 模块

| 模块 | 职责 |
|--------|----------------|
| `markdown` | pest 语法、AST、块级 + 行内解析器 |
| `render` | AST -> tairitsu `VNode` -> HTML 字符串 |
| `theme` | 由 hikari 调色板生成的 CSS |
| `site` | 遍历 docs 树，渲染每个页面，写出静态站点 |
| `webui_lane` | docs-manifest.json 生成与 Node SSR 渲染器拉起 |
| `cli` | `lagrange` 二进制文件 |

## 闭环

Lagrange 渲染自身的文档：`just docs` 运行
`lagrange build docs`，而 CI 工作流负责部署结果。如果你是在
已发布的站点上阅读本文，那么它正是由 Lagrange 生成的。

## 构建于

- [tairitsu](https://github.com/celestia-island/tairitsu) —— 用作渲染中间表示的虚拟 DOM。
- [hikari](https://github.com/celestia-island/hikari) —— 用于主题化的调色板。
- [pest](https://pest.rs) —— 解析器生成器。
