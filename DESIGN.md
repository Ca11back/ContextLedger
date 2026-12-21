---
name: ContextLedger
description: 桌面 AI 对话审计工作台
colors:
  primary: "#505d89"
  lineage-ink: "#424e76"
  lineage-soft: "#e9ecf3"
  canvas: "#f7f8fa"
  surface: "#ffffff"
  navigation: "#f1f2f4"
  navigation-hover: "#e7e9ed"
  navigation-selected: "#dfe2e9"
  text: "#282b32"
  muted: "#606672"
  border: "#dfe2e7"
  control-border: "#c8cbd2"
  danger: "#c2412d"
  danger-surface: "#fde8e4"
  warning: "#8a5300"
  warning-surface: "#fff1d6"
typography:
  heading:
    fontFamily: 'system-ui, "PingFang SC", "Noto Sans CJK SC", "Noto Sans SC", "Microsoft YaHei", sans-serif'
    fontSize: "17px"
    fontWeight: 650
    lineHeight: 1.35
  body:
    fontFamily: 'system-ui, "PingFang SC", "Noto Sans CJK SC", "Noto Sans SC", "Microsoft YaHei", sans-serif'
    fontSize: "14px"
    lineHeight: 1.6
  transcript:
    fontFamily: 'system-ui, "PingFang SC", "Noto Sans CJK SC", "Noto Sans SC", "Microsoft YaHei", sans-serif'
    fontSize: "14px"
    lineHeight: 1.65
  list-title:
    fontFamily: 'system-ui, "PingFang SC", "Noto Sans CJK SC", "Noto Sans SC", "Microsoft YaHei", sans-serif'
    fontSize: "13px"
    fontWeight: 600
    lineHeight: 1.45
  navigation:
    fontFamily: 'system-ui, "PingFang SC", "Noto Sans CJK SC", "Noto Sans SC", "Microsoft YaHei", sans-serif'
    fontSize: "13px"
  caption:
    fontFamily: 'system-ui, "PingFang SC", "Noto Sans CJK SC", "Noto Sans SC", "Microsoft YaHei", sans-serif'
    fontSize: "12px"
  mono:
    fontFamily: '"IBM Plex Mono", "JetBrains Mono", ui-monospace, "SFMono-Regular", Menlo, monospace'
    fontSize: "12px"
    letterSpacing: "-0.01em"
rounded:
  tag: "4px"
  menu: "5px"
  field: "6px"
  button: "8px"
  panel: "10px"
  dialog: "13px"
  pill: "999px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
components:
  button-ghost:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    rounded: "{rounded.button}"
    padding: "5px 12px"
  button-icon:
    textColor: "{colors.muted}"
    rounded: "{rounded.button}"
    size: "32px"
  nav-item:
    textColor: "{colors.muted}"
    typography: "{typography.navigation}"
    rounded: "{rounded.menu}"
    padding: "5px 9px"
  nav-item-selected:
    backgroundColor: "{colors.navigation-selected}"
    textColor: "{colors.text}"
  search-field:
    backgroundColor: "{colors.canvas}"
    textColor: "{colors.text}"
    rounded: "{rounded.field}"
    height: "32px"
    padding: "0 10px"
  filter-chip:
    textColor: "{colors.muted}"
    typography: "{typography.caption}"
    rounded: "{rounded.pill}"
    padding: "1px 10px"
  overview-card:
    backgroundColor: "{colors.surface}"
    rounded: "{rounded.panel}"
    padding: "12px 16px"
  conversation-row:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    padding: "8px 12px"
  conversation-row-selected:
    backgroundColor: "{colors.lineage-soft}"
  process-disclosure:
    backgroundColor: "{colors.canvas}"
    textColor: "{colors.muted}"
    typography: "{typography.caption}"
    rounded: "{rounded.menu}"
    padding: "3px 7px"
---
# Design System: ContextLedger

## Overview

**Creative North Star: "低饱和灰色工作台"**

浅灰侧栏和白色阅读面形成稳定的桌面工作区。列表优先呈现记录标题，把用户、Key 和时间排进各自的列。会话正文与表格留出阅读空间，把较密集的请求步骤收在每轮内部。

**Key Characteristics**

- 展开时图标与文字共同标识菜单，收起时保留图标和名称提示。
- 列表中的标题、身份和活跃时间可沿列扫读。
- 会话、活动总览和请求记录共用搜索与运行状态栏。

## Colors

### Primary

- **灰靛蓝**（`primary`）用在链接、焦点轮廓、会话选中标记和活动分布上。
- **深靛蓝**（`lineage-ink`）用于活动统计文字与关系标记。**浅靛蓝**（`lineage-soft`）用于选中的会话、已应用的筛选和关系标签。

### Neutral

- **画布浅灰**（`canvas`）铺设内容区底色。**纸面白**（`surface`）用于工具栏、会话行、阅读内容、总览卡片和浮层。**导航浅灰**（`navigation`）用于侧栏与部分辅助控件。
- **深灰**（`text`）用于内容和标题。**石板灰**（`muted`）承载日期、Key 和请求量等辅助信息。**细灰线**（`border`）分隔区域和列表行，较深的**控件边线**（`control-border`）用于总览表单控件。

### Status

- 砖红及浅红用于请求失败等错误。采集提示使用琥珀色文字与浅琥珀底。

**The Status Color Rule.** 状态颜色配合文字指明含义。活动日历用色深展示请求量，并在日期格和图例中保留计数或范围。

## Typography

系统无衬线字体负责界面和中文正文。代码及技术标识符使用等宽字体，时间、用量和计数在对齐的列中使用等宽数字。

- 会话标题为 17px、字重 650，行高 1.35。活动总览标题为 18px。
- 会话列表标题为 13px、字重 600、行高 1.45，最多两行。身份、日期和辅助信息多为 12px。
- 会话正文为 14px、行高 1.65。在宽窗口中将每段消息限制在 80ch，保留表格、列表和代码的层次。

## Layout

- 侧栏默认展开为 162px，收起为 52px，宽度选择保存在当前浏览器。顶部工具栏至少 48px 高，搜索框对齐主工作区的水平中心，宽度取工具栏内容区的 40% 与 430px 中的较小值。容量、采集提示和刷新靠右。
- 最近会话与请求页的目录默认随可用空间调整。列表和详情之间的分隔线支持左右拖动和键盘调整，双击恢复默认，两种目录分别记住偏好宽度。目录与会话正文各自滚动，阅读标题和属性入口留在正文滚动区上方。
- 活动总览在视口达到 1180px 时使用两列，排行居左，日历与小时分布居右。在更小的桌面视口中依次排列。

## Elevation & Depth

工作区用浅灰画布、白色内容面和一像素分隔线形成层次。搜索结果与采集提示用同一档浮层阴影，筛选与会话属性用较紧的阴影。活动对话框和原始证据抽屉有各自的阴影与遮罩。

## Shapes

目录行与会话轮次采用方角并用边线分隔。侧栏菜单和折叠控件用 5px 小圆角，搜索框用 6px，普通按钮用 8px，总览卡片用 10px。筛选项使用胶囊形，状态标签使用较小的 4px 圆角。

## Components

- **侧栏菜单。** 菜单项高至少 32px。当前入口使用深一档的灰底和较粗的文字。图标使用描边，收起时悬停可查看名称。
- **搜索框。** 32px 高，浅灰底。聚焦时边线变为灰靛蓝，底色转白。顶部支持按用户、Key 或模型筛选，也可按请求编号定位。正文模式提供片段和发言定位。
- **按钮和筛选。** 常规操作使用白底细边框按钮，悬停加深边线。图标按钮以 32px 方形为基本尺寸，悬停时加浅灰底。已应用的会话筛选以浅靛蓝标识。
- **会话目录行。** 标题与用户、Key、活跃时间分列。标题下方展示最近提问，重复标题时省略。按需显示关系、失败状态和范围费用。选中行用浅靛蓝底和 3px 左边标记。标题优先使用剩余空间。用户和 Key 共用按内容收紧、有宽度上限的一列，时间按实际文字宽度右对齐。目录很窄时，标题独占一行，用户、Key 和时间排在下面。
- **会话阅读。** 依次展示用户提问、默认折叠的执行过程和最终答复。每轮以细边框、时间栏和轮间间隔分组。每条用户提问用浅灰消息块靠右排列，块内文字左对齐。短消息按内容收宽，长消息自动换行，连续补充各自分开。执行过程和最终答复从左边起排，答复在白底上直接阅读。已能定位到提问的客户端输入上下文在用户消息上方独立折叠，展开后依原顺序显示环境信息、客户端时间或项目指令，并标明来源请求。工具、过程说明和重试留在执行过程；轮次时间栏的请求数可独立展开，核对该轮请求的用量、输入、携带历史和原始数据。
- **会话筛选。** 日期、会话类型和排序分组排列。每次选择立即生效，面板保持打开以便组合选择。返回列表后，目录标题下方用可移除的标签显示每一项条件，非默认排序也在其中。快捷日期显示「最近 7 天」等名称，自定义日期显示生效范围。
- **日期筛选。** 会话、请求与活动总览使用今天、最近 7 天、最近 30 天和自定义日期。活动总览还提供「全部」，默认最近 30 天。当前范围可见，按本地日历日计算。
- **总览卡片。** 白底细边框内承载排行或活动分布。日期和小时以等宽数字对齐，日期选中轮廓和计数在热度底色上可辨认。

## Do's and Don'ts

- **Do** 在长中文标题与长 Key 同时出现时核对目录列宽及时间对齐，并验证展开和收起侧栏后的键盘焦点与滚动。
- **Do** 在对应的请求和执行步骤上呈现失败状态，并保留请求失败筛选。
- **Don't** 添加装饰性分隔线、无业务含义的徽章或大面积品牌色背景。
- **Don't** 给标题引入衬线展示字体。
