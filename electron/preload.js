/**
 * OpenAlpha Electron preload 脚本
 *
 * 通过 contextBridge 暴露安全的 API 给渲染进程，
 * 渲染进程通过 window.openalpha 访问，不直接 require Node 模块。
 */

const { contextBridge } = require('electron')

// 暴露给前端的安全 API（目前为空，后续可扩展窗口控制等）
const { ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('openalpha', {
    // 获取应用版本
    version: process.env.npm_package_version || '1.0.0',
    // 平台信息（前端可据此做平台判断）
    platform: process.platform,
    // 当前桌面端通过本地 HTTP 服务加载前端，优先使用 BrowserRouter
    runtime: 'electron',
    routerMode: 'browser',
    // 桌面壳能力：Windows 无边框窗口 + 原生标题栏按钮覆盖层
    desktop: {
        titleBarOverlay: process.platform === 'win32',
        titleBarHeight: process.platform === 'win32' ? 44 : 0,
    },
    // 主站主题切换时同步原生标题栏按钮配色（仅 Windows 有效）
    setTitleBarOverlay: (payload) =>
        ipcRenderer.invoke('openalpha:window-chrome:theme', payload),
})
