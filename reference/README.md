# 提示词手册（自备）

`localdream_control` 的 `reference` 动作会读取本目录下的 `sd-prompt-handbook.md`，
用于出图前按章节或关键词查询中→英标签对照。

**仓库不随附任何手册内容**：常见的社区 SD 提示词手册（如《吾之心血》）是有版权的
第三方作品，请自行获取授权副本后放置，不要将未授权内容提交到公开仓库。

## 放置方式

1. 准备一份 Markdown 手册，用 `## 章节名` 分节，每行一条词条，例如：

   ```markdown
   ## 1.1 头发
   呆毛 | ahoge
   刘海 | bangs
   中分刘海 | parted bangs

   ## Neg 负向提示词
   EasyNegative, bad anatomy, ...
   ```

2. 保存为本目录的 `sd-prompt-handbook.md`（该文件已在 `.gitignore` 中）。
3. 在 App「引擎」页重启引擎生效。

## 查询方式

- `reference` 不带参数：列出章节目录。
- `reference` + `section`：取整节（编号如 `1.1` 或关键词如 `头发`）。
- `reference` + `query`：搜中英文关键词（如 `ahoge`、`刘海`）。

手册缺失时 `reference` 会返回安装提示，不影响连接、加载与生成等其他功能。