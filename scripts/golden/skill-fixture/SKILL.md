---
name: image-prompt-reverse-fixture
description: golden 快照用的最小技能夹具（不是真技能）。只用来让反推 system 的 L4 层在快照里稳定可复现。
agent_created: true
---

# 图片反推提示词生成器（夹具）

## 用途

夹具技能：只提供 0–6 的结构骨架与写作要求，供 golden 快照比对使用。

## 何时使用

用户要求「反推提示词 / 图片反推 / 复刻这张图」时。

## 工作流程

### 步骤 1：读取图片

用 `read_image` 读取用户提供的图片。这一节在默认配置下会被裁掉（`reverseSkillDropSections`）。

### 步骤 2：识别图片类型

读 `references/image-type-taxonomy.md`，判定图片属于哪一类，并给一句理由。

### 步骤 3：独立保存为 txt

调用 `scripts/save_prompt.py` 落盘，文件名带时间戳。这一节同样会被裁掉。

## 参考文件

- `references/prompt-template.md`：0–6 输出骨架。
- `references/image-type-taxonomy.md`：图片类型识别维度。

## 注意事项

- 只写图中真实可见的内容，不臆造。
- 全中文输出，避免空话，尽量给可量化描述。
