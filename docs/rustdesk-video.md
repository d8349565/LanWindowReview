# RustDesk 的画面处理与本项目的取舍

核对范围是 RustDesk 1.5.3 发布对应的固定提交 `95cca3f661f635b3cc85c04935fe8d96d8f432ef`、官方配置文档和本项目 0.1.14 的相关代码。本文的迁移建议适用于已授权的单窗口、同子网 TCP 9443 和手机浏览器。夸克的实际解码能力及用户遇到的卡顿原因仍需真机数据确认。[RustDesk 1.5.3 发布记录][release]

## RustDesk 怎么做

- **采集和 GPU。** Windows 的监视器路径使用 DXGI Desktop Duplication。支持纹理输入的编码器可以接收 D3D 纹理。另有将帧映射到 CPU 可读内存的路径。遇到特定采集异常时，同一显示源经有限次数重试后可以降到 GDI。恢复逻辑和 GPU 路径各有独立条件。[DXGI 取帧][dxgi] · [编码纹理输入][gpu] · [采集恢复][recover]
- **编码和清晰度。** RustDesk 收集接收端解码能力与偏好，再结合发送端实际可用的编码器选择。H.264/H.265 有条件地走 VRAM 或系统内存输入的硬件编码路径。VP8、VP9、AV1 也有软件路径，初始化编码器失败时可回退 VP9。全色度 I444 要求接收方支持且选择它，在这个提交里适用于 VP9/AV1，H.264/H.265 的硬编配置不启用该选项。[能力交集与优先顺序][codec] · [编码配置][enc] · [I444 条件][i444] · [设置说明][settings]
- **发送与解码跟不上时。** 服务端给视频单独的内部发送通道，仍经同一条连接写出。采集端等待本轮发送目标的取帧通知，有超时上限。有些连接在发送线程取出帧时就通知采集端，要求回执的连接才等对端的 `VideoReceived`。原生客户端给每个显示源设有界解码队列，关键帧和普通帧分开处理，队列溢出会请求刷新。客户端还会参考实际解码帧率设发送帧率上限。[服务端队列与发送][send] · [帧接收等待][wait] · [对端回执][ack] · [接收端解码队列][receive] · [接收端帧率][decode]
- **拥塞时怎么取舍。** `TestDelay` 与视频共用连接，按信号往返时间相对基线的增量观察积压。RustDesk 按接收方分别评估，结合连续坏样本、未回探针超时和恢复节奏调整。可继续降码率的编码器优先减码率，帧率也可按压力收敛。部分编码器支持直接调整质量，固定配置则可能重建。静止画面还有按编码器和画质设限的有限重复编码，源码将这类精修排除在运动统计之外。[探针与回包][probe] · [QoS 调整][qos] · [编码器调节能力][change] · [静止画面处理][static]

RustDesk 原生客户端可以使用 TCP 打洞直连，失败时由服务端中继。官方还提供仅暴露 TCP 443 的 WebSocket 中继部署。端口用途因模式而异，媒体品质、实际延迟和控制响应都需按正在使用的路径测量。[RustDesk OSS 连接与传输][oss] · [WebSocket 部署说明][deployment]

## 放回我们的单窗口和 TCP 9443

| 问题 | 本项目现状与可借鉴做法 |
| --- | --- |
| 抓图和权限 | 已用 WGC 抓取明确选择的 HWND。H.264 走 D3D 转换，适用时把 NV12 纹理交给 Media Foundation 硬编。软件路径和兼容 JPEG 需要读回。优先沿用同一已授权窗口，再测读回和编码耗时。恢复时复核窗口身份、尺寸和代次，保持现有单窗权限范围。[WGC 来源](../media/src/capture.rs#L210-L228) · [H.264 GPU 和读回](../media/src/capture.rs#L1228-L1245) · [JPEG 读回](../media/src/capture.rs#L1090-L1125) |
| 先选哪条路 | 发布版触屏优先 JPEG。优先在夸克实测已存在的同源 WSS H.264/fMP4，仍经 TCP 9443。以实际首帧呈现和后续帧推进为成功判据，JPEG 保留兜底。当前 WebRTC 媒体另外绑定动态 UDP 端口，分别看协商、可达性和解码。手机打开 HTTPS 页面只验证了 TCP 入口。[当前传输顺序](../web/app.js) · [现有 fMP4 发送](../host.mjs) · [WebRTC 媒体端口](../rtc/src/main.rs#L109-L126) |
| 队列积压 | JPEG 可用新帧替换待发的旧帧。H.264 普通帧有参考依赖，失去同步后的播放恢复应从当前代次的初始化和关键帧开始。现有发送采用最新 JPEG 和 fMP4 关键帧门槛。增加接收侧进展观测，区分发出、收到及呈现三个时刻。已提交到同一连接同一方向的普通 WebSocket 消息按序交付。[JPEG 与 fMP4 的发送边界](../host.mjs) · [RustDesk 的接收刷新][receive] · [MSE 帧处理][mse-frames] · [WebSocket 消息分片][ws] |
| 动态画质 | H.264 的初始码率目标按像素数和目标帧率计算，1080p 的 30/60 帧对应约 6.2/12.4 Mb/s，实际流量需测。兼容 JPEG 最长边 1920，普通图为 4:4:4，遇到 2 MiB 预算会改用更紧凑的编码。自有文本测试窗一张约 75–79 KB，若持续 30 帧约 18–19 Mb/s，页面静止时通常远低于这一负载。先在可读分辨率下观察实际帧大小和积压。稳定拥塞才降目标码率或帧率，升档给足稳定时间。超清静止图与连续拖动可分别验收。[H.264 码率目标](../media/src/h264.rs#L118-L161) · [兼容画质与帧预算](../media/src/jpeg.rs#L22-L42) · [JPEG 超预算分支](../media/src/jpeg.rs#L92-L129) |

**浏览器解码按顺序验证。** 先用现有 MSE 路径试发真实 MIME、初始化片段和关键帧。探测返回支持后，仍要确认能创建缓冲、追加片段、提交画面合成。记录一次正常拖动及恢复后的新帧。若真机 MSE 播放失败，再考虑安全上下文中的 WebCodecs。它可试同一 H.264 的 Annex B 输出，但需要浏览器专用收发路线、按 SPS/PPS 和 IDR 恢复同步、限制解码队列并释放 `VideoFrame`。只有实际输出并完成绘制才算通过。[MSE 能力探测][mse-support] · [fMP4 数据格式][isobmff] · [呈现回调][rvfc] · [WebCodecs 解码器][webcodecs] · [AVC 数据格式][avc]

**先改善背压，再考虑拆连接。** 当前 JPEG 有待发覆盖和单连接在途限制，fMP4 监测写入积压与重初始化。网页已对照主机发送序号和本地呈现进展来发现停画，可在此基础上加低频呈现反馈。H.264 帧率变化还可能重建编码器。优先按实际码流字节和呈现反馈调节，Windows 实时码率调整要在所用 MFT 上验证。若观测到同向视频长期排在控制回执前面，再评估同 TCP 9443 的独立、同等鉴权媒体连接。服务仍保留同子网边界。[现有发送节奏](../host.mjs) · [网页呈现检查](../web/stream.js) · [现有重建条件](../media/src/capture.rs#L455-L474) · [Media Foundation H.264 属性][mf] · [WebSocket 消息分片][ws]

## 优先用真机辨别瓶颈

1. 同一授权测试窗口分别试 JPEG 和 H.264/fMP4，记录实际传输、显示尺寸、真实更新和控制往返。用固定滚动、拖动、静止小字三段比较。显示尺寸、编码尺寸和 CSS 缩放分开记录。
2. Windows 侧记采集到编码出包的耗时、实际每秒字节及最旧待发帧。手机侧记收到、解码与呈现的进度以及掉帧。用同连接探针与本次连接的平稳基线比较积压，使用各端单调时钟分别算本端耗时。
3. 先保住一个可复现的 TCP 播放路径，再按证据调帧率和码率。静态无新采集、主机已有新发送但手机未呈现、整个连接心跳失联是三种现象，分别处理。验收优先看最新画面、操作响应和重连后可控，之后再对比清晰度。

## TCP 视频试播的本机验证

同一自建 1920×1080 窗口在触屏布局的 Chrome 下各变化六次。JPEG 路径传了 683,000 字节，手动切入 H.264/fMP4 后的对应测试传了 102,355 字节，约少 85%。手动切换保持同一个 WebSocket 和控制权，108 毫秒后看见视频帧。模拟浏览器拒绝解码时，98 毫秒后恢复 JPEG。两条切换路径的合成采样都持续有画面。

试播曾复现静止后画面停住。浏览器收到了后续视频包，但时间间隔过大后需要新的关键帧。主机现在只在当前连接需要恢复时请求关键帧，JPEG 在第一张视频帧真正呈现前继续更新。这组短测的字节数受画面内容影响。夸克对这条视频链路的实际支持、操作延迟和文字清晰度仍待真机测量。[MSE 帧处理规则][mse-frames]

[release]: https://github.com/rustdesk/rustdesk/releases/tag/1.5.3
[dxgi]: https://github.com/rustdesk/rustdesk/blob/95cca3f661f635b3cc85c04935fe8d96d8f432ef/libs/scrap/src/dxgi/mod.rs#L440-L480
[gpu]: https://github.com/rustdesk/rustdesk/blob/95cca3f661f635b3cc85c04935fe8d96d8f432ef/src/server/video_service.rs#L693-L707
[recover]: https://github.com/rustdesk/rustdesk/blob/95cca3f661f635b3cc85c04935fe8d96d8f432ef/src/server/video_service.rs#L966-L1002
[codec]: https://github.com/rustdesk/rustdesk/blob/95cca3f661f635b3cc85c04935fe8d96d8f432ef/libs/scrap/src/common/codec.rs#L193-L314
[enc]: https://github.com/rustdesk/rustdesk/blob/95cca3f661f635b3cc85c04935fe8d96d8f432ef/src/server/video_service.rs#L1116-L1185
[i444]: https://github.com/rustdesk/rustdesk/blob/95cca3f661f635b3cc85c04935fe8d96d8f432ef/libs/scrap/src/common/codec.rs#L403-L420
[settings]: https://rustdesk.com/docs/en/self-host/client-configuration/advanced-settings/#codec-preference
[send]: https://github.com/rustdesk/rustdesk/blob/95cca3f661f635b3cc85c04935fe8d96d8f432ef/src/server/connection.rs#L1079-L1104
[wait]: https://github.com/rustdesk/rustdesk/blob/95cca3f661f635b3cc85c04935fe8d96d8f432ef/src/server/video_service.rs#L1009-L1028
[ack]: https://github.com/rustdesk/rustdesk/blob/95cca3f661f635b3cc85c04935fe8d96d8f432ef/src/server/connection.rs#L3949-L3955
[receive]: https://github.com/rustdesk/rustdesk/blob/95cca3f661f635b3cc85c04935fe8d96d8f432ef/src/client/io_loop.rs#L1711-L1732
[decode]: https://github.com/rustdesk/rustdesk/blob/95cca3f661f635b3cc85c04935fe8d96d8f432ef/src/client/io_loop.rs#L1555-L1655
[probe]: https://github.com/rustdesk/rustdesk/blob/95cca3f661f635b3cc85c04935fe8d96d8f432ef/src/server/connection.rs#L1193-L1208
[qos]: https://github.com/rustdesk/rustdesk/blob/95cca3f661f635b3cc85c04935fe8d96d8f432ef/src/server/video_qos.rs#L10-L48
[change]: https://github.com/rustdesk/rustdesk/blob/95cca3f661f635b3cc85c04935fe8d96d8f432ef/src/server/video_service.rs#L1465-L1491
[static]: https://github.com/rustdesk/rustdesk/blob/95cca3f661f635b3cc85c04935fe8d96d8f432ef/src/server/video_service/static_refresh.rs#L146-L288
[oss]: https://rustdesk.com/docs/en/self-host/rustdesk-server-oss/install/#server-requirements
[deployment]: https://rustdesk.com/docs/en/self-host/#ports-required
[mse-support]: https://www.w3.org/TR/media-source-2/#dom-mediasource-istypesupported
[mse-frames]: https://www.w3.org/TR/media-source-2/#sourcebuffer-coded-frame-processing
[isobmff]: https://www.w3.org/TR/mse-byte-stream-format-isobmff/
[rvfc]: https://wicg.github.io/video-rvfc/#video-frame-callback-metadata
[webcodecs]: https://www.w3.org/TR/webcodecs/#videodecoder-interface
[avc]: https://www.w3.org/TR/webcodecs-avc-codec-registration/#videodecoderconfig-description
[mf]: https://learn.microsoft.com/en-us/windows/win32/medfound/h-264-video-encoder#codec-properties
[ws]: https://datatracker.ietf.org/doc/html/rfc6455#section-5.4
