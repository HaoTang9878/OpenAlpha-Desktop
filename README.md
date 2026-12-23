# OpenAlpha Desktop

OpenAlpha 的桌面端——AI 交易助手（Agent 优先轻客户端）。

连接 [openalpha.top](https://openalpha.top) 云端账号，提供：

- **启动页与无边框窗口**：启动时显示品牌启动页（图标 + 启动中… + 进度条），进入主界面后使用无边框窗口（Windows 原生标题栏按钮覆盖层随主题变色），并记忆窗口尺寸/位置
- **Minara 式桌面壳**：宽侧栏（品牌 + 导航 + 用户区）、欢迎页（三张入口卡）、桌面登录卡片（先登录再进主页）
- **桌面壁纸**：6 张 2560×1440 内置壁纸（分类选择 + 透明度调节）+ 自定义上传（JPG/PNG/WebP/AVIF，≤20MB，自动压成 WebP 与 720 宽缩略图）；仅桌面欢迎页渲染，偏好按账号保存在本机（自定义图存 IndexedDB）
- **深链**：支持 `openalpha://app/strategy-dev` 等站内路径（`openalpha://app/...` → `https://openalpha.top/app/...`）
- **更新提示**：自动更新下载完成后在应用内提示，由用户确认「立即重启安装」或稍后
- **设备授权登录**：首次启动自动发起配对，浏览器里登录并确认即可，无需在桌面端输入密码
- **AI 对话主界面**：查持仓/行情/聪明钱，部署策略机器人，模拟盘/实盘下单（四档权限 + 逐笔确认，风控在服务端强制执行）
- **托盘常驻**：关闭窗口即驻留托盘；AI 待确认操作弹出系统通知，不错过任何一笔需要你点头的交易
- **全局快捷键**：`Ctrl/Cmd+Shift+O` 随时呼出/隐藏
- **设备管理**：网页端「设置 → 设备会话 → 桌面应用授权设备」可随时吊销

## 下载与安装

最新版为 **v0.5.0**。

- 从 [Releases](https://github.com/HaoTang9878/OpenAlpha-Desktop/releases) 下载
  `OpenAlpha-Setup-0.5.0.exe`（Windows NSIS 安装包，x64）后双击安装。
- 本地构建产物路径：`dist/OpenAlpha-Setup-0.5.0.exe`（`npm run dist` 生成）。
- 自动更新由 electron-updater 提供：应用启动时检查，下载完成后在应用内提示「立即重启安装」。

## 开发

```bash
npm install
npm start        # 直连 https://openalpha.top（可用 OPENALPHA_CLOUD_URL 覆盖）
npm run dist     # 出 Windows NSIS 安装包
```

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `OPENALPHA_DESKTOP_MODE` | `cloud` | `cloud`=连云端；`local`=内嵌后端（仅内部开发环境可用） |
| `OPENALPHA_CLOUD_URL` | `https://openalpha.top` | 云端地址覆盖 |

## 安全模型

- 实盘下单永远在服务端过风控闸门（额度/币种白名单/杠杆/逐笔确认），桌面端只是发起与确认
- 交易所 API Key 不落桌面端；桌面端仅持有可吊销的设备凭证（safeStorage 加密存储）
- 自定义壁纸只在本机压缩并写入 IndexedDB，不上传服务器
- 平台 secrets 与服务端代码不进入本仓库

## 许可证

[AGPL-3.0](./LICENSE)。
