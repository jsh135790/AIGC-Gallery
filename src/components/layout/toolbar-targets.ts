/*
 * AppShell 标题栏里给工具留的两个出口,工具用 `<Teleport defer :to="`#${id}`">` 往里送。
 *
 * 工具级的状态与操作(编辑器的改动计数和导出、查看器的模式切换)放在标题栏,而不是工具
 * 自己再叠一条栏 —— 两条栏两道分隔线,里面的 h-9 按钮上下只剩 4px,读起来就是顶着线。
 *
 * 必须 `defer`:工具是 AppShell 默认插槽的内容,挂载时 AppShell 的根还没进文档,
 * 不 defer 的 Teleport 用 querySelector 找不到目标。
 */
export const TOOLBAR_STATUS_ID = 'appshell-toolbar-status'
export const TOOLBAR_ACTIONS_ID = 'appshell-toolbar-actions'
