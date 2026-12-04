# 架构

Lagrange 是单个 crate（`lagrange-library`），同时提供一个库和一个
`lagrange` 命令行工具。

## 流水线

docs 树经由**两条车道**产出：

```mermaid
flowchart TD
    md[markdown] --> pest[pest parser]
    pest --> ast[AST]
    ast -->|旧车道| vdom[tairitsu VDom]
    vdom --> html[HTML]
    ast --> knowledge[knowledge.json]
    knowledge --> manifest[docs-manifest.json]
    manifest --> webui[webui SSR]
    webui --> shell[外壳组件]
    shell --> pages[每语言一页]
    webui --> hydration[hydration 包]
```

**webui 车道**在构建能找到 webui 产物时运行——从仓根
（`packages/webui/dist-docs`），或任意位置经 `LAGRANGE_WEBUI_DIR` 指定；
`just docs` 与 CI 都先经 pnpm 构建产物：每个页面都由真正的 hikari 组件树
渲染——与家族各控制台同一套 `HkFaceShell` / `HkAdminHeader` 外壳，
站点 logo 占品牌槽、语言与主题按钮在右上角动作区、SUMMARY 侧栏带
轨道折叠。搜索在桌面是内联输入框，768px 以下收成一枚图标按钮并弹出底部面板；
没有页脚状态带（静态、无账号的站点没有状态可报）。页面使用按语言的 URL
（`<lang>/<path>.html`）；旧的扁平 URL 变为按语言协商的重定向。
**旧车道**保留为无 Node 环境的回退。

站点表面**就是** hikari 外壳时（家族各文档站皆是），构建加
`LAGRANGE_WEBUI_STRICT=1`。该开关需显式打开、默认关闭：不加时只要缺少
webui 产物或 Node，`lagrange build` 就保留旧外壳。打开后，车道被跳过或
失败时构建直接失败，而不是在 `ok:true` 下把旧外壳发上线；构建成功时
`build_status.json` 记录页面出自哪条车道；失败的构建则由 `lagrange build`
命令记为 `ok:false`、`lane: "unknown"`——它的输出目录不是一个站点。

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
