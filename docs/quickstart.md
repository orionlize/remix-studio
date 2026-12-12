# 快速上手

这份指南带你用起命令行：

1. 离线跑一遍完整流程，看清每个阶段产出什么。不调用任何接口，不花钱。
2. 接上 MiniMax。
3. 导入你自己的原作视频，拆出台词、角色、原声样本，生成资产库（第 4 节）。
4. 逐项试用真实的对话、配音、出图和视频能力。

下面的命令都在项目根目录执行。`pnpm sc …` 等同于 `node src/cli.ts …`。

## 1. 准备环境

| 需要 | 检查命令 | 说明 |
|---|---|---|
| Node 24 或更高版本 | `node -v` | 直接运行 TypeScript，不需要编译 |
| pnpm | `pnpm -v` | 没有的话运行 `corepack enable`，或 `npm i -g pnpm` |
| ffmpeg | `ffmpeg -version` | 解析原片、合成样片和成片 |
| Python 3.10+ | `python3 --version` | 只有导入原作视频（第 4 节）需要，用来跑本地解析模型 |
| 中文字体 | `fc-list :lang=zh` | 没有的话，画面里的中文会显示成方块。推荐 Noto Sans CJK：Arch 装 `noto-fonts-cjk`，Ubuntu 装 `fonts-noto-cjk`，macOS 自带 |

然后安装依赖：

```bash
pnpm install
```

## 2. 离线跑一遍演示

```bash
pnpm demo
```

演示用的是一部模拟原作《雨夜剑歌》，给它补一个结局《剑契未断》。所有模型能力由离线的模拟供应商提供：画面是占位图，配音是提示音。流水线代码和真实运行完全一样。大约 10 秒跑完，终端会依次打印六个阶段：

```
[1/6] 原作解析：台词绑定角色、梳理设定
  台词 10 句，绑定角色 3 个；2 句待人工校对（u08, u10）
[2/6] 资产库：角色设定图 + 音色
[3/6] 编剧：大纲 → 分镜 → 审稿
  ✔ 审批① 剧本：演示自动通过，2 条审稿意见未处理
[4/6] 漫画稿：逐格低清出图 + 排版
[5/6] 样片：配音 → 回填时长 → 动态分镜
  配音 10 句，镜头时长按配音回填：28.5s → 23.5s
[6/6] 成片：高清关键帧 → 图生视频 → 后期
  8 段图生视频（计费 34 秒，实际使用 23.5 秒） → 06_final/final.mp4
```

跑完用浏览器打开 `outputs/demo/report.html`。建议重点看这几处：

- **原作解析**：标红的台词是低置信度或没绑定到角色的，真实使用时要人工校对。
- **资产库**：每个角色的设定图、人设和音色。
- **分镜表**：最后一列是"预估时长 → 配音后时长"。镜头时长以配音为准，编剧阶段的数字只是估计。
- **漫画稿 → 样片 → 成片**：同一个镜头渲染三次，构图保持一致，画质和成本逐级提高。
- **成本估算**：钱几乎都花在成片阶段，所以前面每一关都值得认真审。报告里的单价是假设值，不是 MiniMax 的报价。

每个阶段的中间产物都在 `outputs/demo/` 下按编号分目录存放，可以单独打开查看。`report-compact.html` 内嵌了缩略图、不含视频，适合单独转发。

重跑 `pnpm demo` 会覆盖上一次的演示输出。想保留旧结果，换一个目录：`pnpm demo -o outputs/demo-2`。为了防止误删，它不会清空一个不是演示输出的非空目录。

## 3. 配置 MiniMax

```bash
cp .env.example .env
```

打开 `.env`，填写 `MINIMAX_API_KEY`。要用开放平台的**按量付费** Key，不是 M Plan 订阅 Key。`.env` 已加入 `.gitignore`，不会进仓库。

- 用国内站账号时，还要设置 `MINIMAX_BASE_URL`。国内站和国际站账号不互通，两边的模型名也可能不同。
- 默认模型可以在 `.env` 里改，见 `.env.example`。
- 命令行里临时设置的同名环境变量优先于 `.env`。

先用列音色验证密钥。这一步不生成内容：

```bash
pnpm sc minimax voices --type system
```

能列出音色就说明配置好了。报 `[AuthError]` 的话，见文末的[常见问题](#8-常见问题)。

## 4. 导入原作视频，生成资产库

把原作视频交给 `sc import`：先在本机拆出镜头、台词、说话人、人脸和原声样本，再让对话模型梳理剧情、给角色起名，你校对确认后，才生成设定图和音色。

整个过程分三段，每段结束都会停下来，生成一份导入报告：

| 阶段 | 做什么 | 花钱吗 |
|---|---|---|
| 本地解析 | 镜头切分、抽帧、台词（字幕或语音识别）、声纹聚类、人脸聚类、原声样本 | 不花钱，全在本机 CPU 上跑 |
| 设定抽取 | 逐集概括剧情，推断每个聚类是谁，整理角色、世界观、场景、事件 | 对话模型：每集一次，全剧再一次 |
| 资产库 | 每个角色一张设定图、一个设计音色 | 图像和音色设计，按角色数计费 |

### 4.1 安装本地解析（只需一次）

```bash
pnpm sc analyzer setup
pnpm sc analyzer status   # 全部打勾就好了
```

`setup` 会在 `tools/analyzer/.venv` 建虚拟环境，装好依赖，再把约 600MB 的模型下载到 `~/.cache/second-create/models`。想放在别处，就设置环境变量 `SC_MODELS_DIR`。所有模型都只用 CPU，不需要显卡。

| 模型 | 做什么 |
|---|---|
| Silero VAD | 找出哪里有人说话（没有说话人分割模型时用来切句） |
| pyannote segmentation 3.0 | 说话人分割：找出换人说话的位置，一句只切给一个人，声纹才不会混 |
| CED mini 声音事件标签 | 分辨说话、唱歌、纯音乐，用来认出片头片尾曲、插曲，丢掉被识别成文字的歌词和配乐 |
| SenseVoice（多语种版） | 语音识别，同时给出情绪标签。支持中、英、日、韩、粤语 |
| 3D-Speaker CAM++ | 声纹，用来区分说话人 |
| UVR MDX-Net | 人声分离，去掉背景音乐和音效 |
| YuNet + SFace | 真人的人脸检测和特征 |
| deepghs 动画人脸检测（YOLOv8）+ CCIP | 动画角色的脸部检测和角色特征（CCIP 是专门认动画角色的模型，靠发型、发色、五官认人） |

之前装过旧版的，再运行一次 `pnpm sc analyzer setup` 补下新模型（动画人脸约 195MB，说话人分割和声音事件标签约 55MB）。没补的话照样能跑，只是退回按停顿切句、认不出单集的片头片尾曲，日志里会提示。

### 4.2 本地解析（不花钱）

```bash
pnpm sc import projects/某剧 ~/Videos/某剧/ --kind animation --lang zh --until analyze
```

- 第一个参数是**项目目录**，一部原作对应一个。后面跟视频文件，或者整个文件夹。
- 新项目必须用 `--kind` 指定原作类型：`animation`（动画）或 `live_action`（真人）。两者用的人脸模型不同。
- `--lang` 是台词语言。不写就自动识别。
- **集数从文件名识别**：`S01E03`、`第3集`、`第三集`、`EP03`、`[03]`、`剧名 - 03` 都能认。认不出或者有重复时，按文件顺序编号，结果写在 `project.json` 里，可以手改。
- **台词来源**按这个顺序选：外挂字幕 → 视频内嵌的文字字幕 → 语音识别。
  - 视频旁边有同名的 `.srt`、`.ass` 或 `.vtt` 会自动使用。也可以用 `--subs` 手动指定，按顺序对应每个视频。
  - 字幕组常见的双语字幕，按 `--lang` 只保留一种语言。ASS 字幕里的片头片尾歌词、画面注释会被跳过。
- **不属于正片的内容会被排除**，落在里面的台词和人脸不参与聚类，见 4.2.1。

#### 4.2.1 排除广告、片头片尾曲

网上下载的视频常在片头片尾拼着推广图、赞助商卡；片头片尾曲的歌词也会被当成台词、歌手被当成一个说话人。导入时会自动排除这几种：

| 自动排除 | 怎么判断 | 排除什么 |
|---|---|---|
| 首尾静止段 | 片头或片尾连续的静止画面合计 60 秒以上（上传者拼的推广图、赞助商卡） | 台词和人脸 |
| 静止长镜头 | 片中 30 秒以上画面不动 | 只排除人脸（台词保留，可能是旁白配静图） |
| 片头曲、片尾曲 | 导入两集以上时，多集都出现的同一段画面（20 秒以上） | 台词和人脸 |
| 歌曲、纯配乐段 | 声音事件标签里连续 30 秒以上音乐为主、几乎没人说话。只导入一集也认得出片头片尾曲 | 台词和人脸 |
| 前情提要 | 只和另一集重复、在片中位置不同的画面 | 只排除后一集的 |

另外，不在排除段里、但判定不是对白的"台词"也不收：这句时间里说话概率低于 0.12（歌词、配乐、音效被识别成了文字），或者是电视台的赞助商播报。只过滤语音识别出来的台词，字幕给的不动。

片头片尾曲的配乐里人声特别多、自动认不出来时，可以手动排除，写法是 `[集号=]起-止`，多段用逗号隔开，可以重复写：

```bash
pnpm sc import projects/某剧 --exclude 0-1:35 --exclude 23:00-   # 所有集：片头 0–1:35、23:00 到片尾
pnpm sc import projects/某剧 --exclude 3=22:10-                   # 只改第 3 集
pnpm sc import projects/某剧 --exclude 3=none                     # 清空第 3 集的手动排除
```

手动排除段写在 `project.json` 每集的 `exclude` 里，也可以直接改。自动排除判断错了，在 `project.json` 里设 `"auto_exclude": false` 关掉。排除了哪些时间段、少收了几句台词，报告的分集表里都有。改了排除段再跑，人脸只补算新加进来的画面，很快。

跑完后打开项目目录里的 `import-report.html`。报告里列出了：

- 每集的时长、镜头数、台词来源、台词句数；
- 每个说话人：说了多少、在哪几集出现、说话时最常同框的是哪张脸，以及可以直接试听的原声样本；
- 每个人脸聚类的小图和半身代表帧；
- 可能是同一个人的聚类对（相似度略低于阈值、又从没同框），校对时参考；
- 置信度低的台词，以及每集的镜头关键帧。

**速度**：在 8 核 ARM CPU 上，一段 39 秒、3 个人轮流说话的测试视频，全部做完约 20 秒。一集 24 分钟的日本动画（每 2 秒抽一帧，约 700 帧有效画面）：动画人脸检测约 2 分钟，角色特征每张脸约 0.3 秒、共约 4–5 分钟；语音识别和原声样本另算。

### 4.3 设定抽取和人工校对

这一步要用对话模型，先按第 3 节配好 MiniMax。

```bash
pnpm sc import projects/某剧 --until extract
```

对话模型先逐集概括剧情，并根据台词里的称呼推断每个聚类是谁，再汇总成角色列表和世界观。结果是一份建议，写在项目目录的 `review.json` 里：

```jsonc
{
  "approved": false,                   // 改完设为 true
  "characters": [
    { "id": "lin", "name": "林舟",
      "speaker_clusters": ["SPK_0", "SPK_5"],   // 一个角色可以绑多个聚类（同一个人被分成了几簇）
      "face_clusters": ["FACE_1"] }
  ],
  "ignored_clusters": ["SPK_7"],       // 路人或噪声，相关台词不再算待校对
  "utterances": {                      // 待校对的台词，只改需要改的
    "E01-0042": { "speaker": "su", "text": "改正后的台词", "_hint": "E1 03:12 SPK_3/FACE_2 置信度 0.41" }
  }
}
```

对照导入报告，改这几处：

- **合并**：把同一个人的几个聚类写进同一个角色。
- **拆分**：一个聚类里混了两个人时，把错的那几句在 `utterances` 里改成正确的 `speaker`。不在列表里的台词，可以按 ID 自己加一条（ID 见 `00_source/source.json`）。
- **改名**：直接改 `name`。旧名字会保留为别名。
- **剔除路人**：把聚类放进 `ignored_clusters`，或者从 `characters` 里删掉这个角色。删掉的角色不会进资产库。

### 4.4 生成资产库

```bash
pnpm sc import projects/某剧 --approve
```

`--approve` 等同于把 `review.json` 里的 `approved` 改成 `true`。确认后，程序会给每个角色生成一张设定图和一个设计音色，写进 `02_bible/bible.json`。

- **设定图**以这个角色绑定的人脸聚类的代表帧为参考。
  - 真人原作会做风格化转绘，默认是"国漫动画风格"，可以用 `--style` 换，不还原真人长相。
  - 如果参考图被内容审核拦截，会自动改用纯文字描述再生成一次。
- **音色**默认用"音色设计"，不用克隆。原声样本和克隆参考音频只作为本地参考，附在角色的 `voice_samples` 和 `voice_reference` 里。
- **重跑不重复花钱**：角色的外貌描述和音色描述没变，就沿用上次的设定图和音色。

### 4.5 继续、追加、重跑

- **从中断处继续**：同一条命令重跑会接着做。每一步都有缓存，缓存的依据是视频文件、相关参数和模型版本。
- **追加新集**：运行 `pnpm sc import projects/某剧 第13集.mp4`，只会解析新加的这一集。
  - 解析结果变了，原来的 `review.json` 会备份成 `review.bak.json`，再按新结果重新生成一份。你改过的角色名会保留，但要重新确认。
  - 逐句的修改不会自动带过去。聚类重算后编号可能变了，需要对照备份重新改。
- **重新解析某一集**：删掉 `analysis/E03` 后重跑。
- **调参数后重跑**：只有受影响的那几步会重算。

项目目录的结构：

```
projects/某剧/
├── project.json            原作信息和分集列表（可以手改集数、标题）
├── analysis/E01/           每集的本地解析结果和缓存，可以删掉重跑
├── 00_source/
│   ├── source.json         汇总后的台词、镜头、声纹聚类、人脸聚类
│   ├── frames/             各人脸聚类的半身代表帧（设定图的参考）
│   ├── faces/              人脸小图（校对时认人用）
│   └── voices/             原声样本 SPK_0-1.wav…、克隆参考 SPK_0-ref.wav（仅限本地）
├── 01_extract/             分集梗概、设定抽取结果、绑定角色后的台词表
├── review.json             人工校对文件
├── 02_bible/               资产库：bible.json、角色设定图、设计音色试听
├── ledger.json             每笔模型调用的费用（多次运行累计）
├── import-report.html      导入报告
└── import-report-compact.html  缩略图内嵌、不含音频的单文件版
```

### 4.6 调整参数

| 参数 | 默认值 | 什么时候改 |
|---|---|---|
| `--speaker-threshold` | 0.55 | 同一个人被分成好几簇，就调小；不同的人混进一簇，就调大。0.5 会把音色相近的两个女声并成一簇，0.58 会把同一个人拆开 |
| `--face-threshold` | 真人 0.45，动画 0.72 | 同上。真人的在公开人脸上实测；动画的在两部日本动画上实测：0.65（CCIP 官方判同一角色的阈值）会把零星路人一个接一个串成一大簇、还会混进主角的簇；0.72 时路人基本分开，主角只在幼年版、Q 版这种画风差别大时拆开 |
| `--exclude` | | 排除广告、片头片尾曲等时间段，见 4.2.1 |
| `--scene-threshold` | 0.3 | 镜头切得太碎，就调大；漏切，就调小 |
| `--frame-interval` | 2 秒 | 角色出镜时间很短时改成 1 |
| `--separate` | `samples` | `samples` 只分离挑出来的候选样本。`full` 先分离整集再识别，背景音乐很吵时识别更准，但 CPU 上耗时约等于片长。`off` 不分离 |
| `--analyzer none` | | 不装 Python，只用字幕。没有声纹聚类、人脸聚类和原声样本，所有台词的说话人都记为 `SPK_?` |
| `--threads` | CPU 核数，最多 8 | 本地解析用的线程数 |

### 4.7 已知局限

- **不做硬字幕 OCR。** 烧进画面的字幕读不出来。没有外挂或内嵌字幕时，用语音识别代替。
- **动画角色识别：**
  - 主要角色基本各成一簇（实测一集里主角 6 个碎片合成了 1 个）；同一角色的幼年版、Q 版可能和本人合在一起，也可能单独成簇。
  - 戏份少的路人长得像（同样的校服、发型）时仍可能混成一簇；恶搞镜头（真人照片、变形脸）也会凑成一簇。在 review.json 里不绑定、或放进 `ignored_clusters` 就行。
  - 分数低于 0.5、模糊（清晰度低于 150）、小于 40 像素的检测直接丢掉；只出现在一个镜头里的聚类不收。
  - 剩下的重复，看报告里的"可能是同一个人"，在 review.json 里把几个聚类写进同一个角色。
- **说话人方面：**
  - 按说话人分割切句：连续对话里换人说话的地方会切开。两个人抢话、重叠说话时，边界可能差半秒左右。
  - 不到 0.5 秒的短句没有可靠的声纹，记为 `SPK_?`。
  - 识别和声纹默认在混音上做。背景音乐很响的番（动画几乎全程有配乐）用 `--separate full` 先分离人声，声纹更干净，但耗时约等于片长。
  - 同一个角色喊叫或哭腔时，可能被分到另一簇。
  - 多人同时说话不处理。
- **语音识别**只支持中、英、日、韩、粤语，其他语言需要字幕。
- **只用 CPU**，没有 GPU 加速。
- **还没做：**
  - 场景聚类和画风提炼（需求 M1-16、M1-17）；
  - 图形界面：现在的校对方式是对照报告编辑 `review.json`；
  - 用导入的资产库接着跑编剧、漫画稿、样片、成片的命令。`pnpm demo` 里的那条流水线目前只吃模拟数据。

**合规提示**

- `00_source/voices` 里的原声样本、克隆参考音频，以及原片截图，只能用于本地创作参考，不要随作品发布。
- 精简版报告不含音频，但含原片截图和人脸小图，转发前请注意。

### 4.8 把人脸识别放到另一台机器上

人脸检测和角色特征最费时（CPU 上一集要 6–7 分钟），可以交给另一台机器跑，比如装了 ComfyUI、有显卡的那台。分工是这样的：

| 在哪 | 做什么 |
|---|---|
| 人脸服务（另一台机器） | 只做模型推理：收到一帧图片，返回人脸框、分数、清晰度和特征向量。不存任何图片 |
| 本机 | 抽帧、裁人脸小图、聚类、出报告，和原来一样。每帧上传一次，24 分钟的一集约 70MB |

**服务端**（只需要 Python 3.10 以上，以及仓库里的 `tools/analyzer` 目录）：

```bash
cd tools/analyzer
python3 -m venv .venv
.venv/bin/pip install .
.venv/bin/python -m sc_analyzer models --download animation live_action   # 约 235MB

# 有 NVIDIA 显卡：换成 GPU 版 onnxruntime（要装好匹配的 CUDA 和 cuDNN）
.venv/bin/pip uninstall -y onnxruntime && .venv/bin/pip install onnxruntime-gpu

# 生成一个令牌，两边要用同一个
python3 -c "import secrets; print(secrets.token_urlsafe(24))"
SC_FACE_SERVICE_TOKEN=<令牌> .venv/bin/python -m sc_analyzer serve --host 0.0.0.0 --port 8765 --preload animation
```

Windows 上把 `.venv/bin/python` 换成 `.venv\Scripts\python`，环境变量用 `set SC_FACE_SERVICE_TOKEN=<令牌>` 单独设。

- 启动日志会显示用的是 `cuda` 还是 `cpu`。只有动画的两个模型能用显卡或 CoreML，真人的 YuNet、SFace 走 OpenCV，在 CPU 上已经够快。
- 监听 `0.0.0.0`（让别的机器能连）时必须设令牌，否则不启动。防火墙要放行这个端口。
- `--preload` 让启动时就加载模型，第一帧不用等。

**在 Mac 上用神经网络引擎**：M 系列芯片的神经网络引擎（ANE）和 GPU 只能在 macOS 里通过 CoreML 调用。Linux 上用不了，装在 Mac 上的 Asahi Linux 也一样：那里没有 CoreML，ANE 也只有实验性的第三方驱动。所以要在 macOS 里起人脸服务。macOS 版的 onnxruntime 自带 CoreML，按上面的步骤安装即可，不用另装。

```bash
# 先比一比：帧目录用本机导入时抽好的帧（项目目录/analysis/E01/frames/，拷过去），不给 --frames 就用随机图
.venv/bin/python -m sc_analyzer bench --frames 帧目录
# 按它最后一行的建议启动，例如
SC_FACE_SERVICE_TOKEN=<令牌> .venv/bin/python -m sc_analyzer serve --host 0.0.0.0 --device coreml --preload animation
```

| `--device` | 用什么算 |
|---|---|
| `coreml` | CoreML 自己在神经网络引擎、GPU、CPU 之间分配 |
| `coreml-ane` | 神经网络引擎，不支持的部分回落到 CPU |
| `coreml-gpu` | GPU，不支持的部分回落到 CPU |

- `bench` 先跑 CPU 当基准，再跑每种 CoreML 设置。它会列出检测每帧、特征每张脸的耗时，以及和 CPU 结果的差别：人脸框对不对得上，特征的余弦相似度最低是多少。最后给出建议。
- 神经网络引擎和 GPU 用 fp16 计算，特征和 CPU 会有很小的差别。余弦在 0.99 以上就不影响聚类（聚类阈值是 0.65）。
- `auto` 不会自动选 CoreML，因为它不一定比 CPU 快，以 `bench` 的结果为准。
- 第一次启动要把模型转成 CoreML 格式，可能要几十秒甚至几分钟。转好的模型放在模型目录的 `coreml-cache/` 里，之后启动就快了。换了模型文件要删掉这个目录。
- 整套工具都在 macOS 上跑、不用服务时，在 `.env` 里写 `SC_FACE_DEVICE=coreml`，本地解析也会用 CoreML。
- 这部分还没在 Mac 上实测过。在 Linux 上做过静态检查：固定输入形状后，CoreML 能接下特征模型（CCIP）的全部算子（一个分区），检测模型约 99%。实际快多少，以 `bench` 为准。

**本机**：在 `.env` 里加上服务地址和同一个令牌，然后照常导入。

```bash
SC_FACE_SERVICE=http://192.168.1.20:8765
SC_FACE_SERVICE_TOKEN=<令牌>
```

```bash
pnpm sc analyzer status          # 第一行显示人脸服务的版本、设备、可用模型
pnpm sc import projects/某剧 …   # 人脸这一步自动交给服务
```

- 临时用别的地址：`--face-service http://…`。
- 语音识别、声纹、人声分离仍在本机跑。本机不装 Python 也行：加 `--analyzer none`，台词只用字幕，人脸照样走服务。
- 服务端和本机是同一版代码时，结果和本地跑一致（实测同样 20 帧、44 张脸，框完全相同，特征的余弦相似度不低于 0.99999），所以已有的人脸缓存继续有效，换过去不会重算。
- 地址或令牌不对时，导入一开始就报错，不会等前面的语音识别跑完。

**安全**：服务没有 HTTPS，传的是原片画面。只在自己的局域网、SSH 隧道或 Tailscale 这类私有网络里用，不要暴露到公网。用 SSH 隧道时，服务端监听本机即可：

```bash
# 服务端
.venv/bin/python -m sc_analyzer serve --port 8765
# 本机：把本机的 8765 转发到服务端；.env 里写 SC_FACE_SERVICE=http://127.0.0.1:8765
ssh -N -L 8765:127.0.0.1:8765 用户名@服务端地址
```

## 5. 逐项试用

建议按下面的顺序，从便宜的往贵的试。生成的文件默认放在 `outputs/minimax/`，文件名带时间戳。每次调用后，终端会打印模型、耗时、用量和 `request_id`，排查问题时用得上。

### 5.1 对话

```bash
pnpm sc minimax chat "用三句话写一个仙侠短剧的开场钩子" --effort low
```

- `--effort` 控制推理强度，可选 low / medium / high / xhigh / max。服务端默认是 max，批量或简单任务用 low 能省不少时间和钱。
- `--system "你是短剧编剧"` 设置系统提示词。
- `--show-reasoning` 同时打印模型的思考过程。

### 5.2 音色和配音

先用系统音色合成一句。`<voice_id>` 从上一步 `voices` 的输出里挑：

```bash
pnpm sc minimax tts "你终于来了。" --voice <voice_id> --emotion sad
```

- `--emotion` 可选 happy / sad / angry / fearful / disgusted / surprised / calm。
- `--speed` 的范围是 0.5–2。`--format` 可选 mp3 / wav / flac。
- 终端会打印音频时长。流水线就是用这个时长来回填镜头时长的。

**给角色做专属音色，默认用"音色设计"**：用文字描述生成新音色，不依赖任何真人录音，公开发布更稳妥。

```bash
pnpm sc minimax design "二十岁出头的青年男声，清冷，语速偏慢" --preview-text "你终于来了。"
```

它会打印新的音色 ID，并把试听保存下来。之后 `tts --voice <新的音色 ID>` 就能用它配音。设计和克隆出来的音色，要成功合成过一次才会出现在 `voices` 列表里。

**克隆音色只限本地私用**。参考音频需要 10 秒到 5 分钟的干净人声：

```bash
pnpm sc minimax clone path/to/lin.wav --voice-id LinVoice01 --preview-text "你终于来了。"
```

- 音色 ID 的规则：8–256 位，英文字母开头，只含字母、数字、`-` 和 `_`，不能以 `-` 或 `_` 结尾。
- 克隆的音色 7 天不用就会被服务端删除，参考音频要自己保存好。
- 公开发布含真人可识别声音的作品前，需要先取得授权，见[需求调研 §2](requirements-research.md)。

### 5.3 图像

```bash
# 文生图
pnpm sc minimax image "角色设定图，正面全身，白底。青衫少年剑客，束发，背长剑" --aspect 3:4

# 带参考图：保持同一个角色。--ref 可以重复，最多 16 张
pnpm sc minimax image "雨夜天台，少年剑客回头，近景，漫画分镜风格" --aspect 9:16 --ref outputs/minimax/image-<时间戳>-1.png
```

- `--area` 默认 1K。草稿用 1K 就够了，定稿再用 2K 或 4K。
- `-n 2` 一次出两张，方便挑选。
- 某一张被内容审核拦截时，其他张照常保存，终端会提示失败的那张。

### 5.4 视频

视频最贵，先用默认的 480P、5 秒试，满意了再提高分辨率。

```bash
# 图生视频：画幅跟随首帧
pnpm sc minimax video "[Push in] 少年缓缓回头，雨水顺着剑鞘滴落" --first outputs/minimax/image-<时间戳>-1.png

# 文生视频：必须指定画幅
pnpm sc minimax video "雨夜天台，两个剑客对峙" --ratio 9:16
```

- 命令会提交任务，然后每 10 秒查一次状态，完成后自动下载。
- 运镜写在提示词开头的方括号里，例如 `[Push in]`、`[Pull out]`、`[Pan left]`、`[Tracking shot]`、`[Static shot]`。
- `--resolution` 可选 480P / 768P / 2K。`--duration` 是整数秒，MiniMax-H3 支持 4–15 秒。
- `--first` 和 `--last` 可以指定首尾帧。`--ref` 是参考图，最多 9 张。首尾帧和参考图不能同时用。
- 默认不让模型生成音频，因为配音由 TTS 负责。需要模型出声时加 `--audio`。

不想在终端里等，可以只提交，之后再查：

```bash
pnpm sc minimax video "[Static shot] 天台上的雨" --ratio 9:16 --no-wait
pnpm sc minimax video-status <task_id>   # 成功时自动下载
```

任务只能查最近 7 天的。

## 6. 串起来：一个镜头的小链路

上面几步连起来，就是流水线里一个镜头的做法。每一步用上一步的产物：

1. `image` 出角色设定图（3:4，白底）。
2. `image --ref <设定图>` 出这个镜头的画面，保持角色一致。
3. `video --first <镜头画面>` 让画面动起来，先用 480P 试。
4. `design` 给角色做音色，再用 `tts` 给台词配音，拿到台词时长。

`pnpm demo` 做的就是把这条链路对每个镜头跑一遍，再加上编剧、审稿、漫画排版、字幕、拼接和 AI 标识。

## 7. 命令速查

| 命令 | 作用 | 常用参数 |
|---|---|---|
| `pnpm demo` | 离线跑完整流水线 | `-o <目录>` |
| `pnpm sc analyzer setup` | 安装本地解析：虚拟环境、依赖、模型 | `--python`、`--models` |
| `pnpm sc analyzer status` | 检查本地解析和模型 | |
| `pnpm sc import <项目> [视频…]` | 导入原作视频，生成资产库 | `--kind`、`--lang`、`--until`、`--approve`、`--subs` |
| `pnpm sc minimax chat <提示词>` | 对话 | `--effort`、`--system`、`--show-reasoning` |
| `pnpm sc minimax voices` | 列出音色 | `--type system / voice_cloning / voice_generation` |
| `pnpm sc minimax tts <文本>` | 语音合成 | `--voice`（必填）、`--emotion`、`--speed`、`-o` |
| `pnpm sc minimax design <描述>` | 用文字生成音色 | `--preview-text`（必填）、`--voice-id` |
| `pnpm sc minimax clone <音频>` | 克隆音色（仅限私用） | `--voice-id`（必填）、`--preview-text` |
| `pnpm sc minimax image <提示词>` | 生成图片 | `--aspect`、`--ref`、`--area`、`-n`、`-o <目录>` |
| `pnpm sc minimax video <提示词>` | 生成视频 | `--first`、`--ratio`、`--resolution`、`--duration`、`--no-wait` |
| `pnpm sc minimax video-status <任务 ID>` | 查询并下载视频 | `-o` |

任何命令加 `--help` 都能看到完整参数，例如 `pnpm sc minimax video --help`。

## 8. 常见问题

| 报错或现象 | 原因 | 怎么办 |
|---|---|---|
| `[AuthError] 未设置 MINIMAX_API_KEY` | 没有 `.env`，或 Key 为空 | 按第 3 步配置 |
| `[AuthError]`，带 `http=401` 或 `code=1004` | Key 无效，或者用了 M Plan 的 Key | 换成开放平台的按量付费 Key；用国内站账号时检查 `MINIMAX_BASE_URL` |
| `[QuotaError]` | 余额或额度不足 | 去 MiniMax 控制台充值。重试没有用 |
| `[RateLimitError]` | 触发限流 | 命令已经自动重试过几次，稍等一会儿再跑 |
| `[ContentPolicyError]` | 输入或输出被内容审核拦截 | 改提示词或换参考图。原样重试没有用 |
| 出图或视频报 `[TransientError]` | 服务端临时故障或网络问题 | 生成请求不会自动重试，因为它可能已经执行并扣费。先在控制台确认有没有扣费，再决定是否重跑 |
| `错误：文生视频必须指定画幅 ratio` | 没有首帧，也没有指定画幅 | 加 `--ratio 9:16`，或者用 `--first` 给首帧 |
| `错误：音色 ID … 不合法` | 不符合音色 ID 规则 | 见 5.2 节的规则，例如 `LinVoice01` |
| 画面里的中文是方块 | 系统没有中文字体 | 按第 1 步安装 Noto Sans CJK |
| `没有找到 ffmpeg` | 没装 ffmpeg | 安装 ffmpeg 后重跑 |
| `… 不是空目录，也不是之前的演示输出` | `pnpm demo -o` 指向了别的非空目录 | 换一个空目录 |
| `[本地解析] 没有找到本地解析进程` | 还没安装本地解析 | 运行 `pnpm sc analyzer setup`。已经有装好依赖的 Python 时，也可以用 `SC_ANALYZER_PYTHON` 指定 |
| `analyzer setup` 下载模型失败 | 访问不了 GitHub 或 Hugging Face | 设置 `HTTPS_PROXY` 后重跑。已经下载好的模型会跳过 |
| `新项目需要指定原作类型` | 第一次导入时没写 `--kind` | 加 `--kind animation` 或 `--kind live_action` |
| `review.json 格式不对` | 手改时 JSON 写错了 | 按报错改正。也可以删掉 `review.json` 重跑，重新生成建议 |
| 同一个角色被分成好几个 `SPK_*` | 声纹阈值偏高，或者这个角色的情绪起伏大 | 在 `review.json` 里把这几个聚类绑到同一个角色。也可以调小 `--speaker-threshold` 后重跑 |
| 人脸聚类里有广告图、片尾推广里的别的番 | 上传者拼在首尾的静止画面不到 60 秒，或者夹在正片中间 | 用 `--exclude` 排除那段时间（见 4.2.1），重跑只补算人脸，很快 |
| 片头曲的歌手成了一个说话人 | 没装声音事件标签模型；或者这首歌说唱、念白多，被当成了对白 | 运行 `pnpm sc analyzer setup` 补模型；还认不出就用 `--exclude 0-1:30` 手动排除 |
| 一个说话人簇里混着好几个人的台词 | 从旧版升级，没装说话人分割模型，退回了按停顿切句 | 运行 `pnpm sc analyzer setup` 后重跑（只重跑声音解析，人脸用缓存） |
| 同一个动画角色被分成好几个 `FACE_*` | 表情、幼年版、Q 版差别大 | 看报告里"可能是同一个人"，在 `review.json` 里把几个聚类写进同一个角色 |
| `连不上人脸服务` | 服务没启动，地址、端口不对，或防火墙挡住了 | 在服务端看启动日志；在本机 `curl http://地址:8765/v1/health` 试一下（会回 401，说明通了） |
| `人脸服务拒绝了请求：令牌不对` | 两边的 `SC_FACE_SERVICE_TOKEN` 不一样 | 改成同一个 |
| `没有 CoreML 后端` | 在 Linux 上（包括装在 Mac 上的 Asahi Linux）用了 `--device coreml` | CoreML 只有 macOS 上有。Linux 上用 `cpu`，或者把人脸服务放到 macOS 里（见 4.8） |
| 用了 CoreML 反而比 CPU 慢 | 模型有一部分 CoreML 接不了，数据在 CPU 和 CoreML 之间来回搬 | 用 `bench` 试试 `coreml-gpu`、`coreml-ane`，都不快就用 `cpu` |
| `analyzer status` 里动画的两个模型打叉 | 从旧版升级，新模型还没下载 | 再运行一次 `pnpm sc analyzer setup`（约 195MB） |
