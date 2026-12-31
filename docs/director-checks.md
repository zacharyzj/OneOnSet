# 从分镜到定稿的五项审查

在本仓库新开会话，先读[导演技能](../skills/muxu-director/SKILL.md)。接续旧项目先查[制作交接](director-handoff.md)，核对本轮范围、选用的版本和未解决项。生成与复审时还要读[逐镜审查](../skills/director-review/SKILL.md)。独立脚本从仓库根运行，使用项目要求的 Node.js 和已安装依赖。

## 哪些证据能支持定稿

| 阶段 | 做法 | 需要返工或补证据的例子 |
| --- | --- | --- |
| 1. 开拍前 | 从剧本摘本镜原句，对照分镜、实际发给模型的动作、首图、指定尾图和下镜起点。先试拍相连的难镜 | 剧本要跑近后刹住，实发却只写全程跑，或首图已经做完动作 |
| 2. 逐镜原速 | 静音连看。以本镜入点为 0 记实际起止秒数。核脚步、承重、相对地面位移、收步、转头及说话 | 只有背景在动，走跑步频异常，急停动作被剪掉 |
| 3. 相邻切点 | 每个切点带声从前 1.5 秒连续看到后 1.5 秒。短镜截到相邻镜头边界 | 突然换位、重复起势、漏反应、目线或道具跳变、声尾被切 |
| 4. 同版整片 | 一倍速分别静音看、藏画面盲听、声画合看，逐遍记录所见所闻 | 有音轨却漏了台词、声音抢动作、人物反应拖拍 |
| 5. 返修复验 | 按文件内容和剪辑版本保存结论。通过才可定稿，存疑补看，不通过保留旧版并另存返修版 | 换了视频沿用旧记录、换编号绕过拒绝、待处理清单未清 |

新剧情的对白先按[选路和听审](dialogue.md)核对。成片每个有配音计划的镜头另做「对白听审」，盲听抄录后检查说话人、额外人声、音色、表演和尾字。未决记录不能用于定稿。

有画内说话的镜头多做一次「口型与表情」。先静看并记录每段可见的开合。再听看同一镜，另填实际起音和尾音，写下眉眼、视线和情绪变化。两组时刻相差超过 125 毫秒需要复核。看清唇形、闭唇音、气口和收口，确认听者没有跟说。换气、微笑与咬字分开判断。

原速播放中途拖动、暂停、换速、切后台要重来。填入实际观察，禁止拿计划秒数代替实测。局部跟踪可选人物纹理与固定地标，失跟或被遮挡时写清改用的肩胯、鞋底等依据。阈值仅帮助筛查。播放完成、模型给出的文字、静帧和运动统计都不能单独证明表演自然。

## 工作室

1. 在「编辑镜头」展开「动作与首尾状态」，漏填时用「添加动作计划」。修改后核对上下镜。MCP 用 `get_project` 带集号和镜号读取，用 `update_shot` 的 `blocking` 传完整 JSON 字符串。时长改变时一并修订动作。旧工程没有计划仍可打开，不自动修改历史素材。
2. 使用支持看图的导演并开启看图时，按提供的图片核对首图、已指定的尾图和可用的下镜首图。只收到指标、看不到参考或缺少旧提示词时，回查原始素材并补记依据。不要把未看过的图片写成通过。
3. 导出本集得到送审版。进入「审片与对比 → 成片验收」，把对应文件载入 A，核对并关联分镜。按清单完成逐镜、切点和整片回放。未决项先到成片对比或镜头编辑处理。
4. 全部通过后才可「保存已验收成片」。保存的是核对过的同一文件。自动化导出也先交送审版，`get_project` 中的审查数量只供查进度。

## 独立制作

下面以 8 秒、两镜各 4 秒、24 fps 为例，名称与摘要需换成实际值。素材、回执和审查记录放在本机 `.local/项目名/`，不要写入公共技能或提交到仓库。

### 文字复审和试拍

按[独立文字流程](director-handoff.md#独立文字流程)创建 `.local/short/story/take1/brief.json`，使用 `"sampleSeconds": 8`，省略 `episodeMinutes`。每镜的 `blocking` 可按下例填写。

```json
{
  "source": "她跑到灯下，收步停稳。",
  "entry": "少女从左侧跑来",
  "exit": "少女在灯下站稳",
  "next": "少女在灯下站稳",
  "tempo": "natural",
  "beats": [
    { "kind": "run", "at": 0, "until": 2.6 },
    { "kind": "stop", "at": 2.6, "until": 3.4 }
  ]
}
```

`source` 是正文原句。下镜的 `entry` 与本镜 `next` 一致，末镜省略 `next`。速度选 `natural`、剧情指定的 `slow` 或静态观察 `still`。动作可用 `walk`、`run`、`stop`、`turn`、`speak`、`contact` 和 `other`。按起始秒排序。画内说话按停顿分段，各填 `at` 和 `until`。其他动作 `other` 的 `word` 必须是实发提示里的动作词或短语。空镜允许 `still` 配空数组。

```powershell
node scripts/story-session.mjs short take1
node scripts/story-session.mjs short take1 --seal
```

第一行只读，逐步完成文字回答。确认 `text-reviewed`、镜长合计和 `open` 为空后才运行第二行，创建 `validation.json`。不会覆盖另一份复审。换正文、草稿或提示要保留旧版另开草稿。新会话用 `node scripts/story-session.mjs short take1 --verify` 核对已封存的原稿、每批复审与动作记录，不要求按新版提示重写旧片。

在 `.local/short/s1.json` 记录实际试拍。首帧 `start.png` 放在同一目录，先看图再填写实见状态和文件的 SHA-256 小写十六进制摘要。有指定尾图另写顶层 `endFrame`、`story.exit` 和 `story.endHash`。若已看到下镜首图，在 `story.next` 写实见状态。原生对白按 `voice.shots` 的 `cue` 核对提示词，顶层加 `nativeVoice: true`。引导版只用顶层 `speech` 指向同目录等长的 16 kHz 单声道 PCM WAV，文件名均省略扩展名。

```json
{
  "frame": "start",
  "ratio": "16:9",
  "resolution": "576p",
  "seconds": 4,
  "seed": 2537,
  "prompt": "She runs into the light, brakes at 2.6 seconds and stops by 3.4 seconds.",
  "story": {
    "draft": "take1",
    "shot": 1,
    "entry": "少女从左侧跑来",
    "frameHash": "填写首图文件摘要"
  }
}
```

```powershell
node scripts/h3-trial.mjs .local/short/s1.json
```

默认只校验。已有拍摄授权时，在同一命令后加 `--render`。重试前先查回执，找回旧任务沿用原设置，改提示词、声音或图像须另起试拍名。对下一镜重复，镜号从 1 起。

### 关联同一版并检查

生成送审视频及逐帧剪辑表 `.local/short/cut-a.json`。每行对应一镜，`first` 含本帧，`end` 不含本帧，`offset` 是该底片入点，`sha256` 是对应 H3 原片文件摘要。此入口要求同一帧率、分镜顺序一一对应，不能用变速或缺镜的近似表代替实剪。

```json
[
  { "shot": "s1", "first": 0, "end": 96, "offset": 0, "sha256": "第一镜底片摘要" },
  { "shot": "s2", "first": 96, "end": 192, "offset": 0, "sha256": "第二镜底片摘要" }
]
```

对白做过同帧数的口型后期时，保留底片行，在该行增加 `post`，写入口型版本的 `name`、MP4 的 `sha256` 和同名 `.post.json` 的 `receiptHash`。回执含 `v: 1`、`method`（`latentsync` 或 `musetalk`）、`name`、原镜号 `shot`、`inputHash`、`voiceHash`、`outputHash`、`fps` 和 `frames`。干声必须对应实际引导音。仅保存最终送审文件的审查记录不足以替代这些版本信息。

[导演交接](director-handoff.md)的 `.local/short/导演交接.json` 可这样填写。

```json
{
  "v": 1,
  "title": "灯下",
  "version": "试剪 A",
  "scope": "两镜共八秒",
  "media": { "path": ".local/short/a.mp4", "sha256": "送审文件摘要" },
  "timeline": { "path": ".local/short/cut-a.json", "sha256": "剪辑表摘要", "fps": 24, "frames": 192 },
  "audit": { "id": "a", "draft": "take1" },
  "open": [],
  "next": "核对同版影片和实际未决项"
}
```

```powershell
node scripts/director-brief.mjs short --at 00:04
node scripts/director-audit.mjs short
node scripts/director-audit.mjs short --player
node scripts/director-audit.mjs short --final
```

- 前两行只读。第三行生成本机审片页，用浏览器打开输出的 HTML，选择同一份视频。浏览器按全部文件内容核对。用「导出审查记录」保存中间结果，完成时用「导出验收记录」，将文件保存到 `.local/short/audit-a.json`。切换设备或会话之前先导出。
- 第四行复验原稿、回执、输入、原片、时间线、送审文件和逐项记录。退出码 0 表示可用同一文件，2 表示待审、存疑或不通过，1 表示输入缺失或版本不匹配。命令不转码或发布影片。修改内容后保留旧记录，另取版本和验收编号。
- 独立项目有意拍无声片时，可用 `audit.silent` 写明具体创作意图。不能用于画内对白或意外漏轨。没有桌面或浏览器播放条件时保留试剪，交接中写明还缺哪一项证据。
