# WROLP Cast（Android 视频播放客户端）

[English](README.md) | 中文

配合 WROLP Editor 的「在 Android 上播放」功能使用：手机可通过 USB（`adb reverse` 建立的本地隧道）或同一局域网（Wi-Fi 或 USB 网络共享，自动发现或手动填写主机地址）连接电脑，从桌面端拉取视频流并接收/回传播放控制。

## 构建

无需 Gradle：

```bash
# Windows
set ANDROID_HOME=D:\AndroidSDK
set JAVA_HOME=D:\program\jdk-17.0.6
node build.mjs

# macOS / Linux
ANDROID_HOME="$HOME/Android/Sdk" JAVA_HOME="$JAVA_HOME" node build.mjs
```

产物：`build/WrolpCast-debug.apk`。

首次构建时 `build.mjs` 会自动运行 `fetch-libs.mjs`，从 Google Maven / Maven Central 下载 Media3 ExoPlayer 及其依赖到 `libs/`（已加入 `.gitignore`）；之后离线可重复构建。

## 安装与连接

```bash
adb install -r build/WrolpCast-debug.apk
adb reverse tcp:18765 tcp:18765
adb shell am start -n com.wrolp.androidcast/.MainActivity
```

应用默认连接 `http://127.0.0.1:18765`（即 adb reverse 映射到电脑的端口）。如果手机和电脑在同一局域网（Wi-Fi 或 USB 网络共享，例如 spacedesk 使用的连接方式），不需要 USB 调试，应用会自动发现电脑，无需填写地址：

1. 在 WROLP Editor 中开始投屏，占位页会显示电脑的局域网地址与端口（如 `http://10.81.197.75:18765`）以及配对 PIN 码。监听端口和 PIN 都可以在该面板里修改。
2. 在手机浏览器打开 `http://<电脑IP>:<端口>/apk` 下载安装 APK（也可以用 `adb install -r build/WrolpCast-debug.apk`）。
3. 打开应用即可。连不上桌面时它会每隔几秒广播一次发现探测，一旦桌面应答就自动切换过去（原理见下）。桌面端会拒绝缺少正确 PIN 的请求（`HTTP 401`），此时应用显示「PIN required」，等待重新输入 PIN 后连接。

应用顶栏随时可以手动发起连接：点「Connect」，填写主机、端口和 PIN，取消勾选自动发现即固定使用该地址（`adb reverse` 时填 `127.0.0.1`）；旁边的「Disconnect / Reconnect」按钮可在不关闭应用的情况下断开或重连，手动断开在页面重启后仍保持断开，直到点「Reconnect」。保留自动发现时，填写的地址作为兜底，应用仍会在局域网中寻找电脑。PIN 默认两端都是 `123456`，可在投屏面板里修改。Connect 对话框底部还有「USB tethering」按钮，可直接跳到系统的 USB 网络共享开关页面；「Video size」可根据手机屏幕选择全屏或 16:9、4:3、1:1、21:9、9:16 等比例预设，也可选 Custom 手动输入宽高（像素，0 表示按视频原始比例适配窗口，居中显示）。

### 自动发现的原理

应用在未连接状态下，把内容为 ASCII 字节 `WROLP-CAST-DISCOVER` 的 UDP 包发往本机所有已启用网络接口的广播地址（外加全局 `255.255.255.255`）的 18765 端口，最多每 3 秒一次。桌面端固定在该 UDP 端口保持一个套接字；收到探测后，用一个连回提问方的套接字应答 `{"host": "<ip>", "port": <监听端口>}`——应答的源地址就是手机实际可达的那块网卡 IP（多网卡时也不会答错），`port` 则是投屏面板里配置的 TCP 端口。应用记住该地址并开始拉取状态。

- 广播不会跨路由器，所以手机和电脑必须在同一子网（单个 Wi-Fi 或一条 USB 网络共享链路都满足）。
- Windows 防火墙需要放行入站 UDP 18765（发现应答）以及配置的监听 TCP 端口（默认 18765，视频流）。
- 开 USB 调试时不需要发现：`adb reverse tcp:<端口> tcp:<端口>` 走环回地址即可；即使局域网路由消失，应用也会周期性重试 `127.0.0.1`。

桌面服务监听 `0.0.0.0:<端口>`（在投屏面板里配置，默认 18765），`adb reverse`、自动发现和局域网直连三者同时支持；若手机无法访问，请在 Windows 防火墙放行探测用的 UDP 端口及配置的 TCP 端口。

## 协议

除 `/apk` 外，所有接口都要求请求头 `X-Cast-Pin: <pin>`；缺少或 PIN 不正确会返回 `401 Unauthorized`。

- `GET /api/state`：拉取桌面端播放状态与指令（`rev`、`token`、`videoUrl`、`playing`、`position`、`volume`、`muted`、`rate` 等）。
- `GET /api/events`：Server-Sent Events 推送流，桌面侧任何变更毫秒级到达，空闲时每 15 秒发一条注释保活；已取代轮询。
- `GET /video/<token>`：视频流，支持 `Range`。
- `GET /apk`：下载客户端 APK 本体，供无 adb 时安装。
- `POST /api/report`：回报手机实际状态（`rev`、`playing`、`position`、`duration`、`ready`、`buffering`、`ended`、`error`）。
- `POST /api/control`：手机本地操作回传桌面（`play`/`pause`/`seek`/`volume`/`mute`/`toggleMute`/`rate`/`next`/`prev`/`select`/`audioOnPc`；桌面面板还会用带 `path` 字段的 `play`/`reorder`/`remove`）。
- UDP 18765：上文所述的发现探测。

## 说明

- 播放内核为 Media3 ExoPlayer（依赖由 `fetch-libs.mjs` 自动下载）：视频渲染严格跟随音频时钟，解码跟不上时丢帧追齐，不会出现声音快于画面；倍速、暂停、seek 均由它维持同步。最低 Android 6.0（API 23）。
- 常见 H.264/AAC MP4（建议 faststart）可直接播放；特殊编码/容器取决于设备解码能力。
