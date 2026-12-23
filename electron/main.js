/**
 * OpenAlpha Electron 主进程
 *
 * 两种运行模式（OPENALPHA_DESKTOP_MODE，默认 cloud）：
 *
 *  1. cloud（公测分发版, 2026-09-21 M1）
 *     - 不内嵌后端，直接连 openalpha.top（或 OPENALPHA_CLOUD_URL 覆盖）
 *     - 首次启动走设备授权（RFC 8628 简化版）：
 *         主进程 POST /api/device/start → 窗口加载 /activate?dc=…
 *         → 用户登录并确认 → 主进程 poll 拿到长效凭证
 *         → safeStorage 加密存 userData → 进入 /app/welcome
 *     - 后续启动用凭证 /api/device/refresh 静默续期（轮换语义）
 *     - 设备可在网页端「已授权设备」吊销
 *
 *  2. local（内部版）
 *     - 保留旧行为：主进程 require server-bundle.cjs，加载 127.0.0.1:12345
 *
 * 共同：单实例锁、日志落文件、外部链接走系统浏览器、electron-updater。
 */

const fs = require('fs')
const path = require('path')
const os = require('os')

// 最早期日志：写到系统临时目录，确认 main.js 被执行
const EARLY_LOG = path.join(os.tmpdir(), 'openalpha-debug.log')
try {
    fs.appendFileSync(EARLY_LOG, `\n[${new Date().toISOString()}] === main.js 开始执行 ===\n`)
} catch {}

const {
    app, BrowserWindow, shell, safeStorage,
    Tray, Menu, Notification, globalShortcut,
    ipcMain, nativeTheme,
} = require('electron')
const http = require('http')

// ── 模式与云端配置 ──
const DESKTOP_MODE = (process.env.OPENALPHA_DESKTOP_MODE || 'cloud').toLowerCase()
const CLOUD_URL = (process.env.OPENALPHA_CLOUD_URL || 'https://openalpha.top')
    .replace(/\/+$/, '')

// Express 后端端口（仅 local 模式使用）
const EXPRESS_PORT = 12345
const READY_TIMEOUT_MS = 30000
/** Windows 无边框窗口原生标题栏按钮覆盖层高度（与 web 端 DesktopTitleBar 对齐） */
const TITLE_BAR_HEIGHT = 44
/** 登录成功后的落地页：桌面欢迎页（英雄标题 + 三张入口卡 + 壁纸入口） */
const POST_AUTH_PATH = '/app/welcome'
const APP_PROTOCOL = 'openalpha'

let mainWindow = null
let pendingDeepLink = null
let updaterStatus = null
let autoUpdaterRef = null

/** 注册 openalpha:// 协议（Windows/Linux/macOS 通用） */
function registerProtocolClient() {
    try {
        if (process.defaultApp && process.argv.length >= 2) {
            app.setAsDefaultProtocolClient(APP_PROTOCOL, process.execPath, [path.resolve(process.argv[1])])
        } else {
            app.setAsDefaultProtocolClient(APP_PROTOCOL)
        }
    } catch (e) {
        logToFile(`[OpenAlpha] 注册 ${APP_PROTOCOL}:// 协议失败: ${e.message}`)
    }
}

/**
 * openalpha://app/strategy-dev?id=1 → /app/strategy-dev?id=1
 * 仅接受站内相对路径（防开放重定向）
 */
function parseDeepLink(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.startsWith(APP_PROTOCOL + '://')) return null
    try {
        const u = new URL(rawUrl)
        const host = u.hostname || ''
        const pathname = (u.pathname || '').replace(/^\/+/, '')
        let target = '/' + [host, pathname].filter(Boolean).join('/')
        target = target.replace(/\/{2,}/g, '/')
        if (!/^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*$/.test(target)) return null
        return target + (u.search || '') + (u.hash || '')
    } catch {
        return null
    }
}

function findDeepLinkArg(argv) {
    if (!Array.isArray(argv)) return null
    return argv.find((arg) => typeof arg === 'string' && arg.startsWith(APP_PROTOCOL + '://')) || null
}

function dispatchDeepLink(rawUrl) {
    const target = parseDeepLink(rawUrl)
    if (!target) return
    const win = mainWindow
    if (!win || win.isDestroyed()) {
        pendingDeepLink = target
        return
    }
    if (win.isMinimized()) win.restore()
    if (!win.isVisible()) win.show()
    win.focus()
    try { win.webContents.send('openalpha:deep-link', target) } catch {}
}

/**
 * 写日志到文件（%APPDATA%/OpenAlpha/main.log + 系统临时目录）
 */
function logToFile(msg) {
    const line = `[${new Date().toISOString()}] ${msg}\n`
    try { fs.appendFileSync(EARLY_LOG, line) } catch {}
    try {
        const logDir = path.join(app.getPath('userData'))
        if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true })
        fs.appendFileSync(path.join(logDir, 'main.log'), line)
    } catch {}
    console.log(msg)
}

// ── 云端模式：设备授权 ─────────────────────────────

const AUTH_FILE = () => path.join(app.getPath('userData'), 'device-auth.json')
let pollTimer = null

// ── M2 桌面体验: 托盘/快捷键/确认卡通知 ──
const ICON_PATH = path.join(__dirname, 'icon.png')
const TRAY_ICON_PATH = path.join(__dirname, 'tray.png')
let tray = null
let latestAccessToken = null
let pendingPollTimer = null
let tokenRefreshTimer = null
const seenPendingIds = new Set()
let isQuitting = false

/** HTTPS/HTTP JSON POST（主进程直连云端，绕开渲染进程） */
function cloudPost(pathName, body) {
    return new Promise((resolve, reject) => {
        const url = new URL(CLOUD_URL + pathName)
        const isHttps = url.protocol === 'https:'
        const mod = isHttps ? require('https') : http
        const payload = JSON.stringify(body || {})
        const req = mod.request({
            hostname: url.hostname,
            port: url.port || (isHttps ? 443 : 80),
            path: url.pathname + url.search,
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
            },
            timeout: 15000,
        }, (res) => {
            let data = ''
            res.on('data', (c) => { data += c })
            res.on('end', () => {
                try { resolve({ status: res.statusCode, body: JSON.parse(data || '{}') }) }
                catch { resolve({ status: res.statusCode, body: {} }) }
            })
        })
        req.on('error', reject)
        req.on('timeout', () => { req.destroy(); reject(new Error('云端请求超时')) })
        req.write(payload)
        req.end()
    })
}

/** safeStorage 加密保存凭证；不可用时降级明文（标记 warning） */
function saveCredential(refreshToken) {
    const dir = app.getPath('userData')
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
    let payload
    if (safeStorage && safeStorage.isEncryptionAvailable()) {
        payload = {
            encrypted: true,
            token: safeStorage.encryptString(refreshToken).toString('base64'),
        }
    } else {
        logToFile('[OpenAlpha] safeStorage 不可用，凭证降级明文存储(仅本机)')
        payload = { encrypted: false, token: refreshToken }
    }
    fs.writeFileSync(AUTH_FILE(), JSON.stringify(payload, null, 2))
}

function loadCredential() {
    try {
        const raw = JSON.parse(fs.readFileSync(AUTH_FILE(), 'utf-8'))
        if (raw.encrypted) {
            return safeStorage.decryptString(Buffer.from(raw.token, 'base64'))
        }
        return raw.token
    } catch {
        return null
    }
}

/** 用已存凭证静默续期；成功返回新 refreshToken（轮换后必须回存） */
async function trySilentRefresh() {
    const token = loadCredential()
    if (!token) return null
    try {
        const r = await cloudPost('/api/device/refresh', { refresh_token: token })
        if (r.status === 200 && r.body?.data?.refreshToken) {
            saveCredential(r.body.data.refreshToken)
            latestAccessToken = r.body.data.accessToken
            return latestAccessToken
        }
        logToFile(`[OpenAlpha] 静默续期失败(${r.status})，转入设备配对`)
    } catch (e) {
        logToFile(`[OpenAlpha] 静默续期异常: ${e.message}`)
    }
    return null
}

/** 轮询配对结果；成功后保存凭证并回调进入主界面 */
function startPolling(deviceCode, win, onDone) {
    let elapsed = 0
    pollTimer = setInterval(async () => {
        elapsed += 3
        if (elapsed > 15 * 60) {
            clearInterval(pollTimer)
            logToFile('[OpenAlpha] 配对轮询超时(15min)')
            return
        }
        try {
            const r = await cloudPost('/api/device/poll', { device_code: deviceCode })
            if (r.status === 200 && r.body?.data?.status === 'ok') {
                clearInterval(pollTimer)
                pollTimer = null
                saveCredential(r.body.data.refreshToken)
                latestAccessToken = r.body.data.accessToken
                logToFile(`[OpenAlpha] 设备授权完成: ${r.body.data.username}`)
                startDesktopEnhancements()
                onDone()
            }
            // pending → 继续轮询；404/expired → 停止（用户可刷新配对页重来）
            if (r.status === 404) {
                clearInterval(pollTimer)
                pollTimer = null
                logToFile('[OpenAlpha] 配对已过期，等待用户重新发起')
            }
        } catch (e) {
            logToFile(`[OpenAlpha] 轮询异常: ${e.message}`)
        }
    }, 3000)
}

/** 主进程 GET 云端 API（带设备 accessToken） */
function cloudGet(pathName) {
    return new Promise((resolve, reject) => {
        const url = new URL(CLOUD_URL + pathName)
        const isHttps = url.protocol === 'https:'
        const mod = isHttps ? require('https') : http
        const req = mod.request({
            hostname: url.hostname,
            port: url.port || (isHttps ? 443 : 80),
            path: url.pathname + url.search,
            method: 'GET',
            headers: latestAccessToken
                ? { Authorization: `Bearer ${latestAccessToken}` }
                : {},
            timeout: 15000,
        }, (res) => {
            let data = ''
            res.on('data', (c) => { data += c })
            res.on('end', () => {
                try { resolve({ status: res.statusCode, body: JSON.parse(data || '{}') }) }
                catch { resolve({ status: res.statusCode, body: {} }) }
            })
        })
        req.on('error', reject)
        req.on('timeout', () => { req.destroy(); reject(new Error('云端请求超时')) })
        req.end()
    })
}

/**
 * 待确认操作通知轮询（30s）：窗口收到确认卡的同时, 托盘常驻也能弹
 * 系统通知——AI 想下单时用户不在窗口前也不会错过。幂等：seen 集合去重。
 */
function startPendingPoller() {
    if (pendingPollTimer) return
    pendingPollTimer = setInterval(async () => {
        if (!latestAccessToken || !Notification.isSupported()) return
        try {
            const r = await cloudGet('/api/ai-assistant/pending')
            const items = (r.body && r.body.data && Array.isArray(r.body.data))
                ? r.body.data : []
            for (const item of items) {
                const id = String(item.id || '')
                if (!id || seenPendingIds.has(id)) continue
                seenPendingIds.add(id)
                if (seenPendingIds.size > 200) {
                    const first = seenPendingIds.values().next().value
                    seenPendingIds.delete(first)
                }
                const tool = String(item.tool || item.toolName || '操作')
                const notify = new Notification({
                    title: '⏳ AI 操作待确认',
                    body: `${tool} 等待你确认，点击 OpenAlpha 查看`,
                    icon: ICON_PATH,
                })
                notify.on('click', () => {
                    const win = BrowserWindow.getAllWindows()[0]
                    if (win) { win.show(); win.focus() }
                })
                notify.show()
            }
        } catch { /* 静默: 通知轮询失败不影响任何功能 */ }
    }, 30000)
}

/** 托盘 + 全局快捷键 + 令牌保活 */
function startDesktopEnhancements() {
    // 托盘
    try {
        if (!tray) {
            tray = new Tray(TRAY_ICON_PATH)
            tray.setToolTip('OpenAlpha')
            const menu = Menu.buildFromTemplate([
                { label: '打开 OpenAlpha', click: () => {
                    const win = BrowserWindow.getAllWindows()[0]
                    if (win) { win.show(); win.focus() }
                } },
                { type: 'separator' },
                { label: '退出', click: () => { isQuitting = true; app.quit() } },
            ])
            tray.setContextMenu(menu)
            tray.on('click', () => {
                const win = BrowserWindow.getAllWindows()[0]
                if (win) { win.show(); win.focus() }
            })
        }
    } catch (e) {
        logToFile(`[OpenAlpha] 托盘创建失败: ${e.message}`)
    }
    // 全局快捷键: Ctrl/Cmd+Shift+O 呼出/隐藏
    try {
        globalShortcut.register('CommandOrControl+Shift+O', () => {
            const win = BrowserWindow.getAllWindows()[0]
            if (!win) return
            if (win.isVisible() && win.isFocused()) win.hide()
            else { win.show(); win.focus() }
        })
    } catch (e) {
        logToFile(`[OpenAlpha] 全局快捷键注册失败: ${e.message}`)
    }
    // 待确认通知轮询
    startPendingPoller()
    // 令牌保活: 每 10 分钟静默续期(accessToken TTL 15 分钟)
    if (!tokenRefreshTimer) {
        tokenRefreshTimer = setInterval(() => { void trySilentRefresh() }, 10 * 60 * 1000)
    }
}

/** cloud 模式启动：续期或配对，然后进入 AI 对话主界面 */
async function startCloudMode(win) {
    // 托盘/全局快捷键在任何 cloud 启动路径都必须先就绪：关闭窗口会 hide 到托盘，
    // 若托盘未创建（例如 device 端点缺失回退网页登录时）则窗口将无法恢复。
    // 该函数幂等（内部判空），可在各路径重复调用。
    startDesktopEnhancements()
    const accessToken = await trySilentRefresh()
    if (accessToken) {
        logToFile('[OpenAlpha] 设备凭证有效，进入主界面')
        win.loadURL(CLOUD_URL + POST_AUTH_PATH)
        return
    }
    // 发起配对：主进程 start → 窗口加载 /activate（用户登录+确认）
    try {
        const r = await cloudPost('/api/device/start', {
            deviceName: `${os.hostname() || 'Desktop'}`,
        })
        if (r.status !== 200) {
            logToFile(`[OpenAlpha] device/start 失败(${r.status})，退回网页登录模式`)
            win.loadURL(CLOUD_URL + '/login')
            return
        }
        const { device_code, verify_url } = r.body.data
        logToFile('[OpenAlpha] 已发起设备配对，加载授权页')
        win.loadURL(CLOUD_URL + verify_url)
        startPolling(device_code, win, () => {
            win.loadURL(CLOUD_URL + POST_AUTH_PATH)
        })
    } catch (e) {
        logToFile(`[OpenAlpha] 配对发起异常: ${e.message}，退回网页登录模式`)
        win.loadURL(CLOUD_URL + '/login')
    }
}

// ── local 模式（保留原内嵌 Express 路径） ───────────────────

const PROJECT_ROOT = path.resolve(__dirname, '..')

function getResourcePaths() {
    if (app.isPackaged) {
        const resourcesPath = process.resourcesPath
        return {
            APP_ROOT: path.join(resourcesPath, 'app.asar.unpacked'),
            WEB_DIST: path.join(resourcesPath, 'app.asar', 'web', 'dist'),
            SERVER_BUNDLE: path.join(resourcesPath, 'app.asar', 'web', 'server-bundle.cjs'),
            DATA_DIR: app.getPath('userData'),
        }
    }
    return {
        APP_ROOT: PROJECT_ROOT,
        WEB_DIST: path.join(PROJECT_ROOT, 'web', 'dist'),
        SERVER_BUNDLE: path.join(PROJECT_ROOT, 'web', 'server-bundle.cjs'),
        DATA_DIR: path.join(PROJECT_ROOT, 'web', 'api', 'data'),
    }
}

function startExpressServer() {
    const paths = getResourcePaths()
    const serverFile = paths.SERVER_BUNDLE
    if (!fs.existsSync(serverFile)) {
        logToFile('[OpenAlpha] ERROR: server-bundle.cjs 不存在!')
        return false
    }
    process.env.PORT = String(EXPRESS_PORT)
    process.env.OPENALPHA_APP_ROOT = paths.APP_ROOT
    process.env.OPENALPHA_WEB_DIST = paths.WEB_DIST
    process.env.OPENALPHA_DATA_DIR = paths.DATA_DIR
    // 本地无 TLS，Refresh Cookie 不能带 Secure（仅影响 Electron 内嵌后端）
    process.env.AUTH_COOKIE_SECURE = 'false'
    try {
        require(serverFile)
        return true
    } catch (err) {
        logToFile(`[OpenAlpha] Express 加载失败: ${err.message}`)
        return false
    }
}

function waitForExpress() {
    return new Promise((resolve, reject) => {
        const startTime = Date.now()
        function checkHealth() {
            const req = http.get(
                `http://127.0.0.1:${EXPRESS_PORT}/api/health`,
                (res) => {
                    if (res.statusCode === 200) resolve()
                    else retry()
                },
            )
            req.on('error', () => retry())
            req.setTimeout(2000, () => { req.destroy(); retry() })
        }
        function retry() {
            if (Date.now() - startTime > READY_TIMEOUT_MS) {
                reject(new Error('Express 启动超时'))
                return
            }
            setTimeout(checkHealth, 500)
        }
        checkHealth()
    })
}

// ── 窗口与生命周期 ─────────────────────────────

function windowStatePath() {
    return path.join(app.getPath('userData'), 'window-state.json')
}

function loadWindowState() {
    try {
        const raw = JSON.parse(fs.readFileSync(windowStatePath(), 'utf-8'))
        if (raw && Number.isFinite(raw.width) && Number.isFinite(raw.height)) return raw
    } catch {}
    return null
}

function saveWindowState(win) {
    try {
        if (!win || win.isDestroyed()) return
        const bounds = typeof win.getNormalBounds === 'function'
            ? win.getNormalBounds()
            : win.getBounds()
        const payload = {
            width: bounds.width,
            height: bounds.height,
            x: bounds.x,
            y: bounds.y,
            isMaximized: win.isMaximized(),
        }
        fs.mkdirSync(app.getPath('userData'), { recursive: true })
        fs.writeFileSync(windowStatePath(), JSON.stringify(payload))
    } catch {}
}

let splashWindow = null

/** 启动页（无边框小窗）：品牌图标 + 启动中… + 进度条（对标 Minara 桌面启动画面） */
function createSplashWindow() {
    splashWindow = new BrowserWindow({
        width: 420,
        height: 460,
        frame: false,
        resizable: false,
        movable: true,
        center: true,
        show: true,
        backgroundColor: '#000000',
        title: 'OpenAlpha',
        webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
        },
    })
    splashWindow.loadFile(path.join(__dirname, 'splash.html'))
    splashWindow.on('closed', () => { splashWindow = null })
    return splashWindow
}

function closeSplashWindow() {
    if (splashWindow && !splashWindow.isDestroyed()) {
        try { splashWindow.close() } catch {}
    }
    splashWindow = null
}

/** Windows: 原生标题栏按钮（最小化/最大化/关闭）随主站主题配色 */
function registerWindowChromeIpc() {
    ipcMain.handle('openalpha:window-chrome:theme', (event, input) => {
        if (process.platform !== 'win32') return false
        const win = BrowserWindow.fromWebContents(event.sender)
        if (!win || win.isDestroyed()) return false
        const frameUrl = event.senderFrame?.url || ''
        if (!frameUrl.startsWith(CLOUD_URL)) return false
        if (!input || typeof input !== 'object') return false
        const { color, symbolColor } = input
        const hex = /^#[0-9a-f]{6}$/i
        if (typeof color !== 'string' || !hex.test(color)) return false
        if (typeof symbolColor !== 'string' || !hex.test(symbolColor)) return false
        try {
            win.setTitleBarOverlay({
                color,
                symbolColor,
                height: TITLE_BAR_HEIGHT,
            })
            return true
        } catch {
            return false
        }
    })
}

/** 向 preload 提供真实应用版本（打包态 npm_package_version 不一定存在） */
function registerAppInfoIpc() {
    ipcMain.on('openalpha:app:version', (event) => {
        event.returnValue = app.getVersion()
    })
}

function sendUpdaterStatus(status) {
    const win = mainWindow
    if (!win || win.isDestroyed()) return
    try { win.webContents.send('openalpha:updater:status', status) } catch {}
}

function registerUpdaterIpc() {
    ipcMain.handle('openalpha:updater:status', () => updaterStatus)
    ipcMain.handle('openalpha:updater:install', () => {
        if (!autoUpdaterRef) return false
        try {
            autoUpdaterRef.quitAndInstall()
            return true
        } catch {
            return false
        }
    })
}

function createWindow() {
    const saved = loadWindowState()
    const isWin = process.platform === 'win32'
    const isMac = process.platform === 'darwin'
    const win = new BrowserWindow({
        width: saved?.width ?? 1320,
        height: saved?.height ?? 860,
        ...(Number.isFinite(saved?.x) && Number.isFinite(saved?.y)
            ? { x: saved.x, y: saved.y }
            : {}),
        minWidth: 1060,
        minHeight: 720,
        show: false,
        backgroundColor: '#000000',
        title: 'OpenAlpha',
        ...(isWin ? {
            titleBarStyle: 'hidden',
            titleBarOverlay: {
                color: nativeTheme.shouldUseDarkColors ? '#000000' : '#ffffff',
                symbolColor: nativeTheme.shouldUseDarkColors ? '#ffffff' : '#111111',
                height: TITLE_BAR_HEIGHT,
            },
        } : {}),
        ...(isMac ? {
            titleBarStyle: 'hiddenInset',
            trafficLightPosition: { x: 16, y: 14 },
        } : {}),
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
        },
    })
    mainWindow = win
    win.on('closed', () => { if (mainWindow === win) mainWindow = null })
    win.webContents.on('did-finish-load', () => {
        if (pendingDeepLink) {
            const target = pendingDeepLink
            pendingDeepLink = null
            try { win.webContents.send('openalpha:deep-link', target) } catch {}
        }
    })

    if (saved?.isMaximized) {
        try { win.maximize() } catch {}
    }
    win.once('ready-to-show', () => {
        win.show()
        closeSplashWindow()
    })

    // 记忆窗口尺寸/位置（400ms 防抖，避免拖拽时频繁写盘）
    let saveStateTimer = null
    const scheduleSaveState = () => {
        if (saveStateTimer) clearTimeout(saveStateTimer)
        saveStateTimer = setTimeout(() => {
            saveStateTimer = null
            saveWindowState(win)
        }, 400)
    }
    win.on('resize', scheduleSaveState)
    win.on('move', scheduleSaveState)

    // cloud 模式关闭窗口 = 隐藏到托盘(确认卡通知仍会弹)；真正退出走托盘菜单
    win.on('close', (e) => {
        saveWindowState(win)
        if (DESKTOP_MODE === 'cloud' && !isQuitting) {
            e.preventDefault()
            win.hide()
        }
    })

    // 应用内导航限制在同源；外部链接走系统浏览器
    win.webContents.setWindowOpenHandler(({ url }) => {
        shell.openExternal(url)
        return { action: 'deny' }
    })
    win.webContents.on('will-navigate', (event, url) => {
        if (!url.startsWith(CLOUD_URL)) {
            event.preventDefault()
            shell.openExternal(url)
        }
    })

    return win
}

// ====== 应用生命周期 ======

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
    app.quit()
} else {
    app.on('second-instance', (_event, argv) => {
        const windows = BrowserWindow.getAllWindows()
        if (windows.length > 0) {
            const win = windows[0]
            if (win.isMinimized()) win.restore()
            if (!win.isVisible()) win.show()
            win.focus()
        }
        const deepLink = findDeepLinkArg(argv)
        if (deepLink) dispatchDeepLink(deepLink)
    })

    // macOS：openalpha:// 深链通过 open-url 事件进入（需在 ready 前注册）
    app.on('open-url', (event, rawUrl) => {
        event.preventDefault()
        dispatchDeepLink(rawUrl)
    })

    app.whenReady().then(async () => {
        if (process.platform === 'win32') {
            app.setAppUserModelId('top.openalpha.desktop')
        }
        registerProtocolClient()
        registerAppInfoIpc()
        registerWindowChromeIpc()
        registerUpdaterIpc()
        const initialDeepLink = findDeepLinkArg(process.argv)
        if (initialDeepLink) pendingDeepLink = parseDeepLink(initialDeepLink)

        // 自动更新(需 electron-updater,缺失时静默跳过)
        try {
            const { autoUpdater } = require('electron-updater')
            autoUpdaterRef = autoUpdater
            autoUpdater.autoDownload = false
            autoUpdater.on('update-available', (info) => {
                logToFile(`[OpenAlpha] 发现新版本: ${info.version}`)
                updaterStatus = { phase: 'downloading', version: info.version, percent: 0 }
                sendUpdaterStatus(updaterStatus)
                autoUpdater.downloadUpdate()
            })
            autoUpdater.on('download-progress', (progress) => {
                updaterStatus = {
                    phase: 'downloading',
                    version: updaterStatus?.version,
                    percent: Math.round(Number(progress?.percent) || 0),
                }
                sendUpdaterStatus(updaterStatus)
            })
            autoUpdater.on('update-downloaded', (info) => {
                logToFile(`[OpenAlpha] 更新已下载(${info?.version || ''})，等待用户确认安装`)
                updaterStatus = { phase: 'downloaded', version: info?.version }
                sendUpdaterStatus(updaterStatus)
            })
            autoUpdater.on('error', (err) => {
                logToFile(`[OpenAlpha] 自动更新错误: ${err.message}`)
                updaterStatus = { phase: 'error', message: err?.message || 'update error' }
                sendUpdaterStatus(updaterStatus)
            })
            autoUpdater.checkForUpdates()
        } catch {
            logToFile('[OpenAlpha] electron-updater 未安装,跳过自动更新')
        }

        if (DESKTOP_MODE === 'local') {
            logToFile('[OpenAlpha] local 模式：内嵌 Express')
            try {
                const ok = startExpressServer()
                if (!ok) throw new Error('Express 加载失败')
                await waitForExpress()
                createWindow().loadURL(`http://127.0.0.1:${EXPRESS_PORT}`)
            } catch (err) {
                logToFile(`[OpenAlpha] 启动失败: ${err.message}`)
                const win = createWindow()
                win.loadURL(
                    'data:text/html,<h1 style="color:red;font-family:monospace">' +
                    'Express backend startup failed<br>Check Python and dependencies</h1>',
                )
            }
            return
        }

        logToFile(`[OpenAlpha] cloud 模式：${CLOUD_URL}`)
        createSplashWindow()
        const win = createWindow()
        // 兜底：极端情况下页面一直不 ready 也别让启动页常驻
        setTimeout(closeSplashWindow, 20_000)
        win.webContents.once('did-fail-load', () => closeSplashWindow())
        await startCloudMode(win)
    })

    app.on('window-all-closed', () => {
        if (process.platform !== 'darwin') {
            app.quit()
        }
    })

    app.on('before-quit', () => {
        isQuitting = true
        if (pollTimer) clearInterval(pollTimer)
        if (pendingPollTimer) clearInterval(pendingPollTimer)
        if (tokenRefreshTimer) clearInterval(tokenRefreshTimer)
        globalShortcut.unregisterAll()
    })
}
