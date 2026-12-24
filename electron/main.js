/**
 * OpenAlpha Electron 主进程
 *
 * 两种运行模式（OPENALPHA_DESKTOP_MODE，默认 cloud）：
 *
 *  1. cloud（公测分发版；2026-12-24 起改为 Minara 式浏览器授权流）
 *     - 不内嵌后端，直接连 openalpha.top（或 OPENALPHA_CLOUD_URL 覆盖）
 *     - 启动只加载 /login 桌面登录卡片，**不**自动发起授权
 *     - 用户点「登录」→ 主进程 POST /api/device/start → 系统浏览器打开授权页
 *       → 主进程轮询 /api/device/poll 拿到 refreshToken
 *       → 注入 oa_refresh HttpOnly Cookie + safeStorage 存凭证 → 进入 /app/welcome
 *     - 后续启动：本机凭证直接注入 Cookie，由 Web 端 /api/auth/refresh 恢复会话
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
    app, BrowserWindow, shell, safeStorage, session,
    Tray, Menu, Notification, globalShortcut,
    ipcMain, nativeTheme,
} = require('electron')
const http = require('http')

// ── 模式与云端配置 ──
const DESKTOP_MODE = (process.env.OPENALPHA_DESKTOP_MODE || 'cloud').toLowerCase()
const CLOUD_URL = (process.env.OPENALPHA_CLOUD_URL || 'https://openalpha.top')
    .replace(/\/+$/, '')

// 云端主机名（注入 oa_refresh Cookie 时用；与 CLOUD_URL 同源，不含端口）
const CLOUD_HOST = (() => {
    try { return new URL(CLOUD_URL).hostname } catch { return 'openalpha.top' }
})()

// Express 后端端口（仅 local 模式使用）
const EXPRESS_PORT = 12345
const READY_TIMEOUT_MS = 30000
/** Windows 无边框窗口原生标题栏按钮覆盖层高度（v0.6.2 起 32px，与 web 端 DesktopTitleBar 对齐） */
const TITLE_BAR_HEIGHT = 32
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
let authPollTimer = null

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

/** Refresh Cookie 有效期（7 天，与 web/api/lib/jwt.ts REFRESH_TOKEN_TTL_SECONDS 对齐） */
const REFRESH_COOKIE_TTL_SECONDS = 7 * 24 * 60 * 60

/**
 * 把 refreshToken 注入 defaultSession 的 oa_refresh HttpOnly Cookie。
 *
 * 与 web/api/lib/auth-cookie.ts 下发的一致：name=oa_refresh、path=/api/auth、
 * SameSite=Lax、secure。注入后 Web 端启动时的 /api/auth/refresh 即可凭 Cookie
 * 恢复会话——刷新页面/重开窗口都无需再授权。
 *
 * @returns {Promise<boolean>} 是否写入成功（失败不抛，仅记日志）
 */
async function injectRefreshCookie(refreshToken) {
    if (typeof refreshToken !== 'string' || !refreshToken) return false
    try {
        // Host-only（不传 domain）——必须与 web/api/lib/auth-cookie.ts 下发的一致：
        // 该模块明确「Domain：不设置（host-only）」。若这里显式传 domain，
        // Chromium 会存成 domain-cookie，与 Web 端自建的 host-only cookie
        // 变成两个同名同 path 的 cookie，请求会同时带上、服务端读到哪个不确定。
        // secure=true 只对 https 生效（cloud 模式固定 https；local 模式不走本路径）。
        await session.defaultSession.cookies.set({
            url: CLOUD_URL,
            name: 'oa_refresh',
            value: refreshToken,
            path: '/api/auth',
            secure: true,
            httpOnly: true,
            sameSite: 'lax',
            expirationDate: Math.floor(Date.now() / 1000) + REFRESH_COOKIE_TTL_SECONDS,
        })
        return true
    } catch (e) {
        logToFile(`[OpenAlpha] 注入 oa_refresh Cookie 失败: ${e.message}`)
        return false
    }
}

/**
 * 读取当前 oa_refresh Cookie（与 Web 端共用同一份凭证）。
 * 只认 host-only 且 domain 等于云端主机名的那个，避免与历史 domain-cookie 混淆。
 */
async function readRefreshCookie() {
    try {
        const list = await session.defaultSession.cookies.get({ name: 'oa_refresh' })
        const hit = (list || []).find(
            (c) => !c.domain || c.domain === CLOUD_HOST || c.domain === `.${CLOUD_HOST}`,
        )
        return hit && typeof hit.value === 'string' && hit.value ? hit.value : null
    } catch (e) {
        logToFile(`[OpenAlpha] 读取 oa_refresh Cookie 失败: ${e.message}`)
        return null
    }
}

/**
 * 当前有效 refresh 凭证：优先共享 Cookie（与 webview 同源、同 session），
 * 退回 safeStorage 文件。**不能**只认文件——Web 端会在页内轮换 Cookie，
 * 文件里的副本轮换后会过时而与真正生效的会话脱节。
 */
async function currentRefreshToken() {
    const cookieToken = await readRefreshCookie()
    if (cookieToken) return cookieToken
    return loadCredential()
}

/**
 * 刷新当前桌面会话：token 取自共享 Cookie（退回文件），成功后把新 refreshToken
 * 写回 Cookie + safeStorage，保持三处（Cookie / 文件 / 服务端 session）一致。
 *
 * 为什么写回 Cookie：服务端 /api/device/refresh 与 Web 端 /api/auth/refresh
 * 轮换的是**同一个 session sid**（session-store.rotateSession），而 Electron
 * 主进程与 webview 共用 session.defaultSession 的 Cookie jar。若主进程只把新
 * token 存文件、不回写 Cookie，webview 手里就是已过期的旧 token，用户会被
 * 周期性登出。以 Cookie 为唯一真相源即消除该冲突。
 *
 * @returns {Promise<string|null>} 新 accessToken（失败 null）
 */
async function trySilentRefresh() {
    const token = await currentRefreshToken()
    if (!token) return null
    try {
        const r = await cloudPost('/api/device/refresh', { refresh_token: token })
        // 与 /api/device/start、/api/device/poll 同属设备授权链路：成功只看
        // 「任意 2xx」，不写死 200。业务字段（refreshToken）仍需存在，否则视为
        // 失败——避免把「2xx 但响应体异常」误判为续期成功。
        const ok = r.status >= 200 && r.status < 300
        if (ok && r.body?.data?.refreshToken) {
            const next = r.body.data.refreshToken
            saveCredential(next)
            await injectRefreshCookie(next)
            latestAccessToken = r.body.data.accessToken || null
            return latestAccessToken
        }
        logToFile(`[OpenAlpha] 静默续期失败(${r.status})，需重新授权`)
    } catch (e) {
        logToFile(`[OpenAlpha] 静默续期异常: ${e.message}`)
    }
    return null
}

/** 向渲染进程推送授权失败原因（窗口可能已销毁，退回主窗口） */
function sendAuthError(win, reason) {
    const target = win && !win.isDestroyed() ? win : mainWindow
    try {
        target?.webContents?.send('openalpha:auth:error', {
            reason: String(reason || '授权失败'),
        })
    } catch {}
}

/**
 * 浏览器授权轮询（Minara 式 OAuth）：每 3s 查一次 /api/device/poll，
 * 用户在系统浏览器里完成授权后，首次 approved 会带回 refreshToken。
 *   - approved：存凭证 + 注入 Cookie + 通知渲染进程 → 进 /app/welcome
 *   - denied/expired/超时(15min)：停止并推送 openalpha:auth:error
 *   - pending：继续轮询；网络异常：记日志但继续（瞬时抖动不该中断授权）
 */
function startDeviceAuthPolling(deviceCode, win) {
    if (authPollTimer) clearInterval(authPollTimer)
    let elapsed = 0
    authPollTimer = setInterval(async () => {
        elapsed += 3
        if (elapsed > 15 * 60) {
            clearInterval(authPollTimer)
            authPollTimer = null
            logToFile('[OpenAlpha] 授权轮询超时(15min)')
            sendAuthError(win, '授权超时，请重试')
            return
        }
        try {
            const r = await cloudPost('/api/device/poll', { device_code: deviceCode })
            const data = r.body?.data || {}
            const status = data.status
            // 任意 2xx 即视为有效响应：服务端对成功请求可能返回 200 或 201，
            // 不能把状态码写死成单一值（历史上 201 曾被误判为失败）。
            const ok = r.status >= 200 && r.status < 300
            if (ok && status === 'approved') {
                clearInterval(authPollTimer)
                authPollTimer = null
                if (typeof data.refreshToken !== 'string' || !data.refreshToken) {
                    logToFile('[OpenAlpha] 授权 approved 但缺少 refreshToken')
                    sendAuthError(win, '授权响应异常，请重试')
                    return
                }
                saveCredential(data.refreshToken)
                await injectRefreshCookie(data.refreshToken)
                latestAccessToken = data.accessToken || null
                logToFile('[OpenAlpha] 浏览器授权完成，凭证已注入')
                startDesktopEnhancements()
                const target = win && !win.isDestroyed() ? win : mainWindow
                // 导航判断点：**交给渲染进程**（见 startCloudMode 注释）。主进程只
                // 推送 approved；渲染进程据此 bootstrap 后进 /app/welcome。主进程不
                // 再 loadURL —— 避免「主进程整页重载」与「渲染进程 SPA 跳转」两条
                // 导航路径竞争，也避免对同一个轮换中的 session 触发两次 refresh。
                try {
                    target?.webContents?.send('openalpha:auth:approved', {
                        user: data.user || null,
                    })
                } catch {}
                return
            }
            if (status === 'denied') {
                clearInterval(authPollTimer)
                authPollTimer = null
                logToFile('[OpenAlpha] 用户拒绝授权')
                sendAuthError(win, '授权被拒绝')
                return
            }
            if (status === 'expired' || r.status === 404) {
                clearInterval(authPollTimer)
                authPollTimer = null
                logToFile('[OpenAlpha] 授权码已过期')
                sendAuthError(win, '授权已过期，请重试')
                return
            }
            // pending / 其它 → 继续轮询
        } catch (e) {
            logToFile(`[OpenAlpha] 授权轮询异常: ${e.message}`)
        }
    }, 3000)
}

/**
 * 发起浏览器授权：POST /api/device/start → 系统浏览器打开授权页 →
 * 启动轮询。返回 {started, verifyUrl} 给渲染进程（用于按钮态）。
 */
async function startDeviceAuth(win) {
    try {
        const r = await cloudPost('/api/device/start', {
            deviceName: `${os.hostname() || 'Desktop'}`,
        })
        const data = r.body?.data || {}
        // 成功判定只看「任意 2xx + 业务字段齐全」，不写死 200：服务端返回 201
        // 也是合法成功（创建语义），写死单值会导致误报「授权服务不可用」。
        const ok = r.status >= 200 && r.status < 300
        if (!ok || !data.device_code || !data.verify_url) {
            const reason = r.body?.error || r.body?.message || `授权服务不可用(${r.status})`
            logToFile(`[OpenAlpha] device/start 失败(${r.status})`)
            sendAuthError(win, reason)
            return { started: false, error: reason }
        }
        await shell.openExternal(data.verify_url)
        logToFile('[OpenAlpha] 已打开浏览器授权页')
        startDeviceAuthPolling(data.device_code, win)
        return { started: true, verifyUrl: data.verify_url }
    } catch (e) {
        logToFile(`[OpenAlpha] 授权发起异常: ${e.message}`)
        sendAuthError(win, e.message)
        return { started: false, error: e.message }
    }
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
    // 令牌保活: 每 10 分钟刷新会话(service端 refresh token 7 天滚动)。
    // 刷新取自共享 Cookie 并写回 Cookie+文件，与 webview 的 /api/auth/refresh
    // 共用同一 session（服务端 60s 宽限窗口避免并发刷新互踢）。
    if (!tokenRefreshTimer) {
        tokenRefreshTimer = setInterval(() => { void trySilentRefresh() }, 10 * 60 * 1000)
    }
}

/**
 * cloud 模式启动：有有效凭证则恢复会话进主界面，否则加载 /login 桌面登录卡片。
 *
 * 关键（2026-12-24）：**不再**在启动时自动发起设备配对/跳授权页。
 * 授权由用户在登录卡片上点「登录」触发（openalpha:auth:start IPC）。
 */
async function startCloudMode(win) {
    // 托盘/全局快捷键在任何 cloud 启动路径都必须先就绪：关闭窗口会 hide 到托盘，
    // 若托盘未创建则窗口将无法恢复。该函数幂等（内部判空）。
    startDesktopEnhancements()
    // 恢复判断点：token 取自共享 Cookie（退回 safeStorage 文件）；先注入 Cookie
    // 保证 webview 的 /api/auth/refresh 也能用，再向服务端验证并轮换（写回 Cookie+文件）。
    const token = await currentRefreshToken()
    if (token) {
        await injectRefreshCookie(token)
        const accessToken = await trySilentRefresh()
        if (accessToken) {
            logToFile('[OpenAlpha] 凭证有效，恢复会话进入主界面')
            win.loadURL(CLOUD_URL + POST_AUTH_PATH)
            return
        }
        // 凭证失效（会话过期/被吊销）：不主动清 Cookie —— 交由 Web 端 bootstrap
        // 判定匿名并渲染登录卡片；下次授权成功会覆盖为新 token（fail-closed：
        // 网络抖动不销毁会话，仅本次进不了主界面）。
    }
    logToFile('[OpenAlpha] 无有效凭证，加载桌面登录卡片')
    win.loadURL(CLOUD_URL + '/login')
}

/** 注册登录授权相关 IPC（仅 cloud 模式实际使用） */
function registerAuthIpc() {
    // 用户在登录卡片点「登录」→ 主进程发起浏览器授权并轮询
    ipcMain.handle('openalpha:auth:start', async (event) => {
        const win = BrowserWindow.fromWebContents(event.sender) || mainWindow
        return startDeviceAuth(win)
    })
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
        registerAuthIpc()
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
        if (authPollTimer) clearInterval(authPollTimer)
        if (pendingPollTimer) clearInterval(pendingPollTimer)
        if (tokenRefreshTimer) clearInterval(tokenRefreshTimer)
        globalShortcut.unregisterAll()
    })
}
