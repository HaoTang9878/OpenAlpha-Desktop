/**
 * OpenAlpha Electron preload 脚本
 *
 * 通过 contextBridge 暴露安全的 API 给渲染进程，
 * 渲染进程通过 window.openalpha 访问，不直接 require Node 模块。
 */

const { contextBridge, ipcRenderer } = require('electron')

// 深链：主进程发来的站内路径；若渲染进程尚未订阅，先排队等待 App 挂载后消费
const deepLinkHandlers = new Set()
const deepLinkQueue = []
ipcRenderer.on('openalpha:deep-link', (_event, target) => {
    if (typeof target !== 'string' || !target) return
    if (deepLinkHandlers.size === 0) {
        deepLinkQueue.push(target)
        return
    }
    for (const handler of deepLinkHandlers) {
        try { handler(target) } catch {}
    }
})

// 自动更新状态：主进程推送 + 渲染进程主动取一次
const updaterHandlers = new Set()
let updaterState = null
ipcRenderer.on('openalpha:updater:status', (_event, status) => {
    updaterState = status
    for (const handler of updaterHandlers) {
        try { handler(status) } catch {}
    }
})

// 浏览器授权结果：主进程在轮询到 approved/失败时推送。
// 与 deep-link 同款语义：若事件到达时尚无订阅者，先入队；首个订阅者订阅时
// 一次性排空（排空后不再回放，避免登出后回到登录页又被旧结果触发）。
const authApprovedHandlers = new Set()
const authErrorHandlers = new Set()
const authApprovedQueue = []
const authErrorQueue = []
ipcRenderer.on('openalpha:auth:approved', (_event, payload) => {
    // 一次授权成功即作废此前的错误排队，避免旧错误在新会话里回放
    authErrorQueue.length = 0
    if (authApprovedHandlers.size === 0) {
        authApprovedQueue.push(payload || {})
        return
    }
    for (const handler of authApprovedHandlers) {
        try { handler(payload || {}) } catch {}
    }
})
ipcRenderer.on('openalpha:auth:error', (_event, payload) => {
    if (authErrorHandlers.size === 0) {
        authErrorQueue.push(payload || {})
        return
    }
    for (const handler of authErrorHandlers) {
        try { handler(payload || {}) } catch {}
    }
})

/** 读取主进程真实版本；失败时退回构建期注入的 npm 版本 */
function readAppVersion() {
    try {
        const version = ipcRenderer.sendSync('openalpha:app:version')
        if (typeof version === 'string' && version.trim()) return version.trim()
    } catch {
        // 主进程尚未就绪时保持空串，走下面的构建期兜底
    }
    return process.env.npm_package_version || '0.0.0'
}

contextBridge.exposeInMainWorld('openalpha', {
    // 获取应用版本
    version: readAppVersion(),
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
    // 深链 openalpha://… → 站内路径（返回取消订阅函数）
    onDeepLink: (handler) => {
        if (typeof handler !== 'function') return () => {}
        deepLinkHandlers.add(handler)
        if (deepLinkQueue.length > 0) {
            const queued = deepLinkQueue.splice(0)
            for (const target of queued) {
                try { handler(target) } catch {}
            }
        }
        return () => { deepLinkHandlers.delete(handler) }
    },
    // 浏览器授权（Minara 式 OAuth）：点登录 → 系统浏览器授权 → 主进程轮询
    auth: {
        // 发起授权：主进程 POST /api/device/start + 打开系统浏览器 + 启动轮询
        // 返回是否发起成功、授权页地址与失败原因。
        start: () => ipcRenderer.invoke('openalpha:auth:start'),
        // 授权成功订阅（返回取消订阅函数）；订阅时排空错过的排队事件
        onApproved: (handler) => {
            if (typeof handler !== 'function') return () => {}
            authApprovedHandlers.add(handler)
            if (authApprovedQueue.length > 0) {
                const queued = authApprovedQueue.splice(0)
                for (const payload of queued) {
                    try { handler(payload) } catch {}
                }
            }
            return () => { authApprovedHandlers.delete(handler) }
        },
        // 授权失败/拒绝/超时订阅（返回取消订阅函数）；同样排空排队
        onError: (handler) => {
            if (typeof handler !== 'function') return () => {}
            authErrorHandlers.add(handler)
            if (authErrorQueue.length > 0) {
                const queued = authErrorQueue.splice(0)
                for (const payload of queued) {
                    try { handler(payload) } catch {}
                }
            }
            return () => { authErrorHandlers.delete(handler) }
        },
    },
    // 自动更新提示：状态订阅 / 立即重启安装
    updater: {
        getStatus: async () => {
            try {
                const status = await ipcRenderer.invoke('openalpha:updater:status')
                return status ?? updaterState
            } catch {
                return updaterState
            }
        },
        onStatus: (handler) => {
            if (typeof handler !== 'function') return () => {}
            updaterHandlers.add(handler)
            if (updaterState) {
                try { handler(updaterState) } catch {}
            }
            return () => { updaterHandlers.delete(handler) }
        },
        install: () => ipcRenderer.invoke('openalpha:updater:install'),
    },
})
