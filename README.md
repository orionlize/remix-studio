# 二创工作台

这是一个给二创作者用的 AI 工作台。它先把原作视频拆成可复用的资产，包括世界观、剧情、角色造型和音色。再按短剧方式写分镜剧本。最后分三个阶段出片：先出漫画分镜稿，再出低成本样片，最后出成片。

第一次使用请看 [快速上手](docs/quickstart.md)。需求调研见 [docs/requirements-research.md](docs/requirements-research.md)。

## 当前进度

- [x] 模型供应商抽象层（`src/providers/base.ts`）
- [x] 接入 MiniMax：对话、语音合成、音色克隆与设计、图像、视频
- [x] 流水线骨架：从解析结果开始，经资产库、编剧、漫画稿、样片到成片，可以用模拟数据跑通（`pnpm demo`）
- [x] 导入原作视频（`sc import`）：镜头切分、字幕或语音识别、声纹聚类、人脸聚类、原声样本 → 逐集概括、设定抽取 → `review.json` 人工校对 → 资产库。模型推理跑在 Python 解析进程里（`tools/analyzer`），可以在本机跑，也可以整套交给云服务器或有显卡的机器（解析服务，见[快速上手 §4.8](docs/quickstart.md#48-把模型推理放到云服务器或另一台机器上)）
- [ ] 用导入的资产库接着跑编剧、漫画稿、样片、成片（目前这条流水线只吃演示的模拟数据）
- [ ] 硬字幕 OCR、场景聚类、画风提炼
- [ ] 界面：人工校对、审批关（目前靠编辑 `review.json`；演示里自动通过）
- [ ] 本地 ComfyUI 后端

## 先看一遍流程（离线，不花钱）

```bash
pnpm demo
# 然后用浏览器打开 outputs/demo/report.html
```

演示用的是一部模拟原作《雨夜剑歌》，内容是给它补一个结局《剑契未断》。各项模型能力由离线的 `MockProvider` 提供：画面是占位图，配音是提示音，流水线代码和真实运行完全一样。模拟数据在 `src/demo/fixtures/`：

| 文件 | 模拟的是什么 |
|---|---|
| `source.json` | 本地解析的产物：分集梗概，以及带声纹和人脸聚类编号的台词表。其中 2 句故意设成低置信度或未绑定 |
| `frames.json` | 人脸聚类的原片代表帧（演示时画成占位图） |
| `fanwork.json` | 二创企划：分叉点、意图、篇幅、画幅 |
| `replies/*.json` | 对话模型在各步骤的回复：角色绑定与设定、大纲、分镜、审稿 |

输出目录按阶段编号，每一步的中间结果都能单独查看：

```
outputs/demo/
├── 00_source/     模拟原作和代表帧
├── 01_extract/    绑定角色后的台词表
├── 02_bible/      设定集、角色设定图、音色试听
├── 03_script/     剧本 JSON、人读的分镜表 storyboard.md
├── 04_comic/      逐格草稿和漫画页
├── 05_animatic/   配音、关键帧、样片 animatic.mp4
├── 06_final/      高清关键帧、模型原始视频、成片 final.mp4
├── ledger.json    每笔模型调用的用量和估算费用
├── report.html    把以上内容排成一页的报告
└── report-compact.html  缩略图内嵌、不含视频的单文件版，方便转发
```

## 导入自己的原作

```bash
pnpm sc analyzer setup                                     # 只需一次：Python 虚拟环境 + 约 600MB 模型
pnpm sc import projects/某剧 ~/Videos/某剧/ --kind animation --until analyze   # 本地解析，不花钱
pnpm sc import projects/某剧 --until extract                # 对话模型梳理剧情、给角色起名 → review.json
pnpm sc import projects/某剧 --approve                      # 校对确认后生成设定图和音色
```

每一步都会更新项目目录里的 `import-report.html`，对照着它校对 `review.json`。完整说明见[快速上手 §4](docs/quickstart.md#4-导入原作视频生成资产库)。

## 环境准备

需要 Node 24 或更高版本（直接运行 TypeScript，不用编译）、pnpm 和 ffmpeg。画面里的中文需要系统装有中文字体，例如 Noto Sans CJK。导入原作视频还需要 Python 3.10 或更高版本。

```bash
pnpm install
cp .env.example .env   # 然后填写 MINIMAX_API_KEY
```

下面的 `pnpm sc` 等同于 `node src/cli.ts`。

## 用命令行试用 MiniMax

生成的文件默认放在 `outputs/minimax/`，这个目录不会进仓库。

```bash
# 对话。批量任务建议加 --effort low，省时间也省钱
pnpm sc minimax chat "用一句话概括《某剧》第 32 集" --effort low

# 查看音色，然后合成语音
pnpm sc minimax voices --type system
pnpm sc minimax tts "你终于来了。" --voice <voice_id> --emotion sad

# 用文字描述生成音色（不依赖真人录音，适合公开发布）
pnpm sc minimax design "二十岁出头的青年男声，清冷，语速偏慢" --preview-text "你终于来了。"

# 克隆音色。需要 10 秒到 5 分钟的干净人声，仅限本地私用
pnpm sc minimax clone media/lin.wav --voice-id LinVoice01 --preview-text "你终于来了。"

# 生成图片。带 --ref 时用参考图保持角色一致
pnpm sc minimax image "雨夜天台，少年剑客回头，漫画分镜风格" --aspect 9:16 --ref media/lin_front.png

# 生成视频。默认 480P 草稿；文生视频必须带 --ratio
pnpm sc minimax video "[Push in] 少年缓缓转身" --first outputs/minimax/image-xxx-1.png
pnpm sc minimax video "雨夜天台，两人对峙" --ratio 9:16 --ref media/lin.png --ref media/su.png --no-wait
pnpm sc minimax video-status <task_id>
```

## MiniMax 能力对照

| 能力 | 接口 / 默认模型 | 用在哪一步 |
|---|---|---|
| 对话 | `/v1/chat/completions` · `MiniMax-M4` | 剧情梳理、编剧、分镜脚本、OOC 检查 |
| 语音合成 | `/v1/t2a_v2` · `speech-2.8-hd` | 样片和成片配音。返回音频时长，用来回填镜头时长 |
| 音色克隆 | `/v1/voice_clone` | 角色音色资产（仅限本地私用） |
| 音色设计 | `/v1/voice_design` | 合规替代：气质相近但不对应特定真人 |
| 图像 | `/v1/images/generations`、`/v1/images/edits` · `MiniMax-H3-Image` | 设定图、漫画格、关键帧。最多 16 张参考图，默认 1K |
| 视频 | `/v2/video_generation` · `MiniMax-H3` | 样片试拍（480P）和成片（768P / 2K）。支持首尾帧，最多 9 张参考图 |

默认模型可以在 `.env` 里改，见 `.env.example`。

## 注意事项

- **不会自动重试生成请求。** 图像和视频接口不是幂等的，服务端报错时请求可能已经执行并扣费，所以只对限流和过载自动重试。查询类的 GET 请求会自动重试。
- **克隆的音色 7 天不用会被删除。** 参考音频要保存在本地资产库里，需要时重新克隆。
- **音乐接口不可用。** MiniMax 从 2026-08-20 起不再向新用户开放音乐生成，所以没有接入。BGM 后续另找方案。
- **国内站与国际站账号不互通。** 默认地址是国际站 `https://api.minimax.io`。用国内站账号时，在 `.env` 里设置 `MINIMAX_BASE_URL`。两边的模型名可能不同。
- **下载生成结果时不带 API Key。** 结果文件在第三方存储上，下载请求不会附带鉴权头。

## 开发

```bash
pnpm test         # 单元测试、离线演示、导入流程（假的解析进程 + 模拟接口），不花钱
pnpm test:analyzer  # 用真实的本地解析进程跑一段两人对话，需要先 pnpm sc analyzer setup
pnpm test:live    # 真实调用 MiniMax 的冒烟测试，需要密钥，会产生少量费用
pnpm typecheck    # tsc 类型检查
pnpm lint         # Biome 检查；pnpm format 自动修复
```

```
src/
├── cli.ts                  # 命令行入口 `sc`
├── config.ts               # 读取 .env
├── models.ts               # 领域模型（zod）：原作、设定集、企划、分镜（需求文档 §6、§7）
├── pipeline/
│   ├── context.ts          # 运行环境：每项能力用哪家供应商、账单、审批关
│   ├── prompts.ts          # 各步骤的系统提示词
│   ├── extract.ts          # 逐集概括、设定抽取 → 资产库
│   ├── script.ts           # 企划 → 大纲 → 分镜 → 审稿
│   ├── render.ts           # 漫画稿 → 样片 → 成片
│   ├── shots.ts            # 逐镜共用：出图提示词、参考图、镜头后期
│   ├── ledger.ts           # 成本账单（单价为假设值）
│   └── report.ts           # 运行报告
├── media/
│   ├── draw.ts             # @napi-rs/canvas：漫画排版、气泡、字幕、AI 标识、占位画面
│   ├── ffmpeg.ts           # 动态分镜、配音排轨、拼接、加标识
│   └── video.ts            # 原片处理：探测、场景分数、抽帧、抽音频、内嵌字幕、切片段
├── importer/               # `sc import`：导入原作视频
│   ├── project.ts          # 项目目录、集数识别、字幕匹配
│   ├── subtitles.ts        # SRT / WebVTT / ASS 解析
│   ├── analyze.ts          # 单集本地解析（逐步缓存）：探测、镜头、抽帧、台词、声音、人脸
│   ├── cluster.ts          # 平均链接层次聚类（声纹、人脸）
│   ├── exclude.ts          # 排除广告、片头片尾曲、前情提要（静止镜头、多集画面比对）
│   ├── remote.ts           # 调用另一台机器上的解析服务：人脸、声音、人声分离
│   ├── assemble.ts         # 汇总：说话人、人脸、台词与人脸关联、代表帧、原声样本
│   ├── review.ts           # review.json：生成建议、读取、应用校对
│   ├── sidecar.ts          # 调用 Python 解析进程
│   ├── report.ts           # 导入报告
│   └── run.ts              # 编排
├── demo/                   # `sc demo` 和模拟数据
└── providers/
    ├── base.ts             # 供应商抽象层：请求和结果类型、能力接口、错误类型
    ├── media.ts            # 图片和音频输入处理
    ├── text.ts             # 剥离思考内容、提取 JSON
    ├── mock/               # 离线模拟供应商
    └── minimax/
        ├── config.ts       # 密钥、地址、默认模型
        ├── client.ts       # HTTP、错误映射、重试、下载
        └── provider.ts     # 各项能力的实现
test/                       # node:test
tools/analyzer/             # Python 解析进程：sherpa-onnx（VAD、SenseVoice、CAM++、pyannote 说话人分割、CED 声音事件标签、UVR）、OpenCV（YuNet、SFace）、deepghs 动画人脸检测 + CCIP；
                            # python -m sc_analyzer serve 把人脸检测与特征做成 HTTP 服务，放到别的机器（如有显卡的）上跑；
                            # python -m sc_analyzer bench 比较 CPU / CUDA / CoreML（Mac 的神经网络引擎）上的速度和结果
```
