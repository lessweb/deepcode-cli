# MiniMax H3 多模态参考提示词指南（Ref2VA）

根据官方 [ref-en.txt](https://github.com/MiniMax-AI/MiniMax-H3/blob/main/skills/h3-prompt-writing/references/ref-en.txt) 整理。使用 `--image`、`--video` 或 `--audio` 时，按下列顺序用英文编写六个字段。镜头、运镜、对白和声音的共用规则见[基础指南](video-prompt-writing-guide.md) §4。主描述使用本文的 `detailed_description`，风格写在 `[Shot 1]` 之前，不加首尾帧对齐指令。

本脚本最多接受 9 张参考图、1 个参考视频、2 个参考音频。参考素材不能和 `--first-frame`、`--last-frame` 混用。若用户只指定实际首帧或首尾帧，使用基础指南。以下任务类型描述素材在提示词中的作用，不增加脚本参数。

## 1. subject_definitions

按图片、视频、音频各自的传入顺序从 1 开始编号。先确定每份素材提供什么，再为后续需要单独追踪的内容各写一行，说明来源、用途和关键特征。所有字段沿用同一含义。

| 标签          | 用途                                                                                                               |
| ------------- | ------------------------------------------------------------------------------------------------------------------ |
| `<Subject N>` | 可复用的视觉内容，如人物、服装、场景、动作或风格。一个主体可来自多份素材，同一素材也可提供多个主体。主体独立编号。 |
| `<Picture N>` | 图片本身用来规划构图、分镜或具体画面时，单独定义并指明对应镜头。只提供人物或风格时，在主体定义中引用来源即可。     |
| `<Video N>`   | 原片编辑、续拍或整段运镜、切镜、节奏的来源。仅借用其中的人物或动作时，在主体定义中注明来源。                       |
| `<Audio N>`   | 音频文件或明确使用的视频音轨。注明复用原声还是借鉴音色、节奏等特征。同段音频的多个用途写在同一条定义里。           |

例如 `<Subject 1> is the woman whose appearance comes from <Picture 1> and whose walking motion comes from <Video 1>.` 两份素材都只提供主体特征时，不再单列图片和视频。视频自带声音不代表要使用其音轨。若明确使用，独立编排音频编号，必要时写明来源，如 `<Audio 2> is the synchronized audio track of <Video 1>.`

## 2. summary

用一个英文短段概括目标视频、镜头走向和素材分工，仅使用已定义的标签。开头以方括号标出实际任务类型，多项用 `+` 连接并去重，如 `[reference generation + audio reference]`。

| 类型                   | 适用关系                                                                            |
| ---------------------- | ----------------------------------------------------------------------------------- |
| `reference generation` | 借鉴人物、风格、场景、动作、运镜或分镜等特征                                        |
| `keyframe completion`  | 参考图明确对应某个具体画面                                                          |
| `video editing`        | 直接编辑原视频，前缀后以 `The target video is an edited version of <Video 1>.` 开始 |
| `video continuation`   | 接续原视频的结尾                                                                    |
| `audio reuse`          | 直接使用全部或部分原始音频信号，包括保留原视频声音                                  |
| `audio reference`      | 借鉴音色、节奏、配乐风格、台词内容或声音质感等特征                                  |

## 3. retention_analysis

按定义顺序为每个独立标签写一行，说明作用镜头或范围、关系标记和具体保留或改变的内容。只评估该标签已经定义的特征，不把新动作或新背景自动视作保留不完整。此处不写说话人编号。

- 视觉标签用 `fully_preserved`（完整保留）、`partially_preserved`（部分保留）、`attribute_transfer`（特征转移到另一主体）或 `weak_reference`（仅宽泛相似）。
- 音频用 `fully_copy`（原音频完整构成最终全部音轨）、`partially_copy`（仅复用部分时段、声层或另有混音）、`reference`（只参考特征）或 `weak_reference`（仅类别或氛围相似）。

## 4. detailed_description

先用 1–2 句英文确定整体风格，再从无时间戳的 `[Shot 1]` 开始。后续镜头用 `[Shot N] At MM:SS.mmm, ...`。生成类任务通常写 350–500 个英文单词，对白密集时优先保证台词和时长匹配，编辑类按原片复杂度调整。

- 逐镜描述构图、主体位置与外观、环境光线、动作变化、运镜和同步声音。重要主体首次出现时写出当前可见的参考特征，后续沿用标签。具体构图、视频节奏或声音在哪一刻生效，就在那里引用对应标签。
- 按目标视频中首次发声顺序分配说话人编号。视觉主体与说话人编号独立，如 `<Subject 2> (S1)`。该人物离开画面后说话仍沿用编号并标明画外音。音色定义绑定说话人时也用同一编号。仅作为原声带中动作提示的歌词用音频标签，避免虚构发声角色。
- 仅参考音色时不带入原音频的台词。复用或明确要求重演原音频对白、歌词时，保留原语言和原词，听不清处写 `[unclear]`。从音频转写时使用基本句末标点，用户已写明的原文和标点保持不变。

## 5. overall_soundscape

用 1–4 句英文概括环境声、物理动作声和非语言人声。引用环境声或音效素材时说明复用或参考方式。仅在明确要求全程静音时写 `N/A`。

## 6. non_diegetic_music

用 1–3 句英文写观众独享的配乐及其乐器、节奏、强弱变化和音频来源，无配乐写 `N/A`。角色听得到的音乐、对白和歌词留在镜头描述中。同一音频提供环境声和配乐时，各字段只描述对应声层。

## 完整示例

用户要求生成 12 秒的面包店开门短片。用 `--image baker.jpg` 参考店主外貌和服装，用 `--video camera.mp4` 参考两次切镜和运镜，用 `--audio voice.wav` 参考店主音色。保留招牌“营业中”和台词“第一炉，刚出炉！”，无背景音乐。

```text
subject_definitions:
<Subject 1> is the baker in <Picture 1>, with short black curls, round glasses and a navy apron over a white shirt.
<Video 1> provides the opening push-in, cuts at four and eight seconds, and the final rightward pan.
<Audio 1> is the low, slightly husky voice reference for <Subject 1> (S1).

summary:
[reference generation + audio reference] <Subject 1> opens a bakery, brings out the first tray of bread and greets a customer. The three shots follow the camera movement and cut timing of <Video 1>. The greeting uses the vocal timbre of <Audio 1>.

retention_analysis:
<Subject 1> (appears in [Shot 1], [Shot 2], [Shot 3]): fully_preserved - the baker keeps the same curls, glasses, shirt and apron.
<Video 1> (camera movement and cut timing): fully_preserved - the push-in, both cuts and the final pan follow the source.
<Audio 1>: reference - only the low, slightly husky timbre guides the new line of dialogue.

detailed_description:
The target video uses live-action photography with cool morning light outside the shop and warm amber light on the bread counter.
[Shot 1] A medium-wide view through the glass door frames <Subject 1> just inside the bakery, standing to the left of a wooden counter. The baker has short black curls and round glasses, with a navy apron tied over a white shirt. A small rectangular sign hangs by two loops of twine at chest height against the glass. The camera follows the slow push-in of <Video 1> as <Subject 1> takes the sign by its lower corners and turns it over. The painted words "营业中" face the street. One corner taps the glass twice as the baker lets go. The sign settles level, with the lettering in focus and the baker turning toward the counter behind it.
[Shot 2] At 00:04.000, the camera cuts to a waist-high side view inside the shop, following the first cut in <Video 1>. The near edge of the counter runs diagonally from the lower left corner toward a rack of fresh loaves. In profile on the right, <Subject 1> grips the sides of a metal tray with a folded cloth in each hand. The baker slides the tray out of the rack with a brief metallic scrape, pivots toward the counter and lowers it onto the wooden surface. The cloths slip free as the tray lands with a dull knock. A narrow ribbon of steam rises from the split crust of the nearest loaf.
[Shot 3] At 00:08.000, the camera cuts to a medium close-up across the counter, matching the second cut in <Video 1>. A small bell rings at the door. Following the rightward pan of <Video 1>, the camera moves from the steaming bread to <Subject 1> behind the tray. The baker looks up toward the arriving customer just beyond the lens. A warm reflection crosses the round glasses as <Subject 1> (S1) smiles and says in the low, slightly husky voice of <Audio 1>, <d>[Chinese] 第一炉，刚出炉！</d> The camera comes to rest as the baker opens one palm toward the row of loaves.

overall_soundscape:
Faint street traffic gives way to a steady indoor oven hum. The sign taps the glass, metal scrapes against the rack, the tray lands on wood and a small doorbell rings.

non_diegetic_music:
N/A
```
