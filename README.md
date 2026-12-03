# dsh-go-localdream

DSH Go 手机原生画室插件（不是 Harness 网页插件）。一个插件托管两个互相独立的画室 App，入口分开：

- **Local Dream（本地画室）**：8808 控制端 + 8081 推理端，无鉴权。
- **Nightmare**：8820 局域网 API，Bearer 令牌鉴权。

提供原生面板、输入框胶囊、状态条，以及模型工具 `localdream_control` / `nightmare_control`，AI 可直接连接、加载模型、出图、取回结果，不依赖模拟点击。

## 安装

需要 [DSH Go](https://github.com/CreateCN) 手机 App（dsh-go ≥ 1.4.0，Harness ≥ 0.2.1-rc.2）；出图另需对应的画室 App（Local Dream / Nightmare），两者独立，可只装其一。

```sh
git clone https://github.com/CreateCN/dsh-go-localdream.git
dsh plugin --profile web add ./dsh-go-localdream
```

首次安装即生效；后续修改 `lib/` 代码后在 App「引擎」页重启引擎。卸载：

```sh
dsh plugin --profile web remove local-localdream
```

## 入口

- 本地画室（Local Dream）：输入框上方「本地画室」；或「全部功能」→「Local Dream 画室」。
- Nightmare：输入框上方「Nightmare」；或「全部功能」→「Nightmare 画室」。

两套面板、状态、任务锁互不共享。

## Local Dream 使用

1. Local Dream 开启「受控模式」。
2. 在画室填写控制端地址；同手机默认 `127.0.0.1:8808`，其他设备填写其可达 IP 和控制端口。
3. 点击「连接／刷新模型」，再点「刷新状态」更新模型下拉选项。
4. 选择模型、分辨率，点击「加载所选模型」，再刷新确认「就绪」。
5. 输入提示词，设置步数、CFG、随机种子并点击「生成图片」。
6. 生成过程实时显示采样步数，可点「取消生成」。完成后可复制图片路径，或把 Markdown 图片引用贴到输入框（不自动发送）。
7. 用完点击「卸载模型」。

生成端口固定使用同一主机的 8081。512、768、1024 指正方形分辨率，实际可用性取决于模型。正向提示词最多 160 字符、负向 60 字符。步数 1–50，CFG 1–20；种子 -1 表示随机。生成任务最长十分钟。

图片保存到 `/sdcard/Download/DSH-Go/LocalDream/`。原生面板的 data URI 有 64 KiB 上限，超限图片只保留文件，不内嵌大图。面板关闭不取消已启动的生成；需主动点取消，或卸载/重启引擎。模型卸载按钮在生成时禁用，先取消再卸载。

只持久化连接地址；提示词及模型状态不写配置。插件安装、打开面板都不会加载模型或生成图片；连接、状态刷新仅在点按时联网。

### 模型工具 localdream_control

与原生面板共享同一状态：

- `connect`：连接 host，读取设备与模型列表。
- `models` / `status`：读取模型目录或后端状态。
- `load`：选择 model_id、size 并加载；用 status 确认 running。
- `generate`：提供 prompt，可设置 negative_prompt、steps、cfg、seed。返回 job_id。
- `wait`：提供 job_id，事件驱动等待完成，返回 image_path；等待被取消时也取消对应生成。
- `job`：查询任务快照；`cancel`：取消任务。
- `stop`：卸载模型。生成进行中时先 cancel、wait 再 stop。
- `reference`：查 SD 提示词手册（需自备，见下文「提示词手册」）。

例如直接对 DSH 说：「连接本地画室，加载 anythingv5，512 分辨率，生成一只樱花树下的小猫，完成后展示图片并卸载模型。」

只读查询不会自动加载模型。工具生成和面板生成共享单任务锁。任务只保存在当前引擎内存中，重启引擎会取消任务；已保存图片保留。返回值只包含状态、路径等元数据，不把图片 Base64 放入模型上下文。

## Nightmare 使用

Nightmare 是另一个独立 App，局域网 API 默认 `127.0.0.1:8820`（App 设置›高级›API 可改端口、开关监听）。除 `/info` 外每次调用都要 Bearer 令牌。

1. 在 Nightmare App 里开启「在局域网上监听」，并先安装模型（API 只跑工作流，不负责装模型）。
2. 面板填地址与令牌，点「连接／刷新」。令牌只写本机 `nightmare.json`（已 gitignore），界面不回显；留空沿用已存令牌。
3. 选工作流（txt2img / img2img / inpaint / upscale / remove_bg / t2v 等 15 个配方），填正/负向提示词（留空用配方默认），点「运行工作流」。
4. 运行同步等待（最长十分钟），完成后可编辑输出路径、贴图到输入框；输出存 `/sdcard/Download/DSH-Go/Nightmare/`。
5. 「取消运行」会中断本地等待并向 `/cancel` 发请求。

### 模型工具 nightmare_control

`connect`（host/token 可选，缺省读面板配置）、`status`/`models`/`flows` 只读、`recipe`（取指定 flow 的完整配方节点，查参数名）、`run`（flow + prompt/negative，同步等结果返回 image_path）、`cancel`。与 `localdream_control` 完全独立。

`run` 的参数覆盖（面板按钮仍只传 flow/prompt/negative，其余经工具调用传入）：

- 便捷字段：`steps`(1–150)、`cfg`(0–30)、`seed`(-1–2147483647)、`width`/`height`(64–4096)、`denoise`(0–1)、`scheduler`、`sampler`、`batch`(1–8)。按别名命中配方节点 `params` 里的同名键（如 cfg 匹配 `cfg_scale`/`guidance_scale`，steps 匹配 `num_inference_steps`），命中几个节点就改几个。
- **实测（SDXL_SWAP / illustrious_xl_swap）**：后端忽略 `width`/`height` 键，实际尺寸由 `aspect` 决定（长边 1024）：`1:1`→1024×1024，`2:3`→680×1024。改画幅用 `overrides: {"aspect":"2:3"}`（可选 1:1/9:7/7:9/4:3/3:4/3:2/2:3/5:3/3:5/16:9/9:16）。`steps`/`cfg`/`seed`/`scheduler` 正常生效；同参数重复 run 命中 App 缓存秒回。API 运行结果不进 App 画廊，插件经 `GET /results/<run>/output.png` 取回存 `/sdcard/Download/DSH-Go/Nightmare/`。
- `overrides`：对象，按键名（大小写不敏感）覆盖所有节点 params 的同名参数，最多 32 项。
- `node_overrides`：数组 ≤16 项，`{node: 节点id/type/序号, params: {...}}` 精确合并，可写入配方没有的键。
- `graph`：完整 `{format:2,id,nodes}` 透传，给了就不取配方；prompt/negative 与上述覆盖仍会应用。
- 运行结果里报告 `覆盖 key=value×命中数` 与 `未命中 key`：未命中说明配方里没有这个参数名，先用 `recipe` 查实际键名再经 `overrides`/`node_overrides` 传入。

令牌报 401 时在面板重新粘贴（App 里点「新令牌」会作废旧令牌）。目标 `/info` 的 `app` 不是 `nightmare` 时拒绝连接，避免误连 Local Dream。

## 提示词手册

`reference` 动作读取 `reference/sd-prompt-handbook.md`（中→英标签对照，离线可用）。**仓库不随附手册内容**：常见社区手册是有版权的第三方作品，请自备授权副本，放置方法见 [reference/README.md](reference/README.md)。手册缺失时 `reference` 返回安装提示，其余功能不受影响。

## 隐私与本机文件

- `connection.json`（Local Dream 地址）与 `nightmare.json`（Nightmare 地址 + Bearer 令牌）由面板/工具在本机自动生成，均已 gitignore，**不要提交**。
- 令牌界面不回显；日志与工具返回值不包含令牌。
- 生成图片只写入本机下载目录，不上传任何远端。

## 排障

推理服务（8081）按需启动，刚点「加载所选模型」时可能还没监听。插件在提交生成前会自己探测该端口，最多等 60 秒（`LOCALDREAM_PREFLIGHT_MS` 可调；实测 512 模型冷启动约 19 秒，1024 更久），连接类错误（`ECONNREFUSED`/`ECONNRESET`/`ECONNABORTED`，且尚未收到采样进度）会自动重试一次，首次生成不需要手动重试。

失败文案按原因区分：

- `推理服务未就绪（127.0.0.1:8081）：请在 Local Dream 中确认模型已加载` —— 端口没起来，或 App 被系统回收。
- `等待后端响应超过 60 秒……` —— 预检超时，模型可能没真正加载完，或后端卡住。
- `模型尚未就绪：请先加载模型并刷新状态` —— `/status` 不是 running。
- `连接被后端中断，请重试` / `地址解析失败（host）` —— 网络或地址问题。
- `接口返回 500：<后端 message>` —— 控制端返回的原始错误体。

面板打开期间每 15 秒同步一次后端状态（`LOCALDREAM_POLL_MS` 可调），后端自动卸载模型后状态会变成「未加载」并提示重新加载。工具返回里的 `last_error` 记录最后一次失败原因，成功生成后清空。

## 测试

```sh
node test.mjs
node test.mjs --live
```

`--live` 只读调用本机 `/info`、`/status`、`/models`，不加载、不卸载、不生成。离线用例用 mock 端口覆盖：逐字节分片与 CRLF、缺少 complete 事件、错误翻译（含 AggregateError 嵌套）、推理端延迟启动、推理端始终不在、后端 error 事件、控制端 HTTP 错误体透出、面板轮询同步、Nightmare 参数覆盖与 graph 透传。提示词手册用例在手册存在时做完整断言，缺失时验证降级文案。测试用随机空闲端口，完成后删除临时产物并恢复本机配置。

## 许可

[MIT](LICENSE)。插件代码开源；画室 App（Local Dream / Nightmare）与提示词手册均为各自作者的独立作品，不包含在本仓库内。