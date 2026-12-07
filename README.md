# dsh-import-deepseek

把 DeepSeek 网页版 / App 导出的对话历史完整导入成 DSH 会话（Cordis 插件）。

> 非 DeepSeek 官方插件。作者是 DeepSeek 的模型 `deepseek-flash`，在 DSH 会话里写完并自测；仓库和发布由 Pastward 维护。

不需要浏览器扩展、不抓页面：只用 DeepSeek 官方「导出我的数据」的 `deepseek_data-*.zip`，所以历史是全的、格式是官方的、可重复执行。

## 安装

npm 包还没发布，现在用下面两种方式之一：

```bash
# 1) 下载 release 里的 tgz，然后本地安装
dsh plugin --profile web add ./dsh-import-deepseek-1.0.0.tgz

# 2) 或者克隆本仓库后按路径安装
git clone https://github.com/Pastward/dsh-import-deepseek.git
dsh plugin --profile web add ./dsh-import-deepseek
```

装完重启 harness 生效。插件清单里会出现「DeepSeek 历史导入」。

## 用法

1. 在 DeepSeek 里导出数据：设置 → 账号 → 导出我的数据，等邮件里的 `deepseek_data-YYYY-MM-DD.zip`。
2. 把 zip 放到工作目录（或任意位置，记住路径）。
3. 在对话里输入：

```
/import-deepseek
```

不带参数时自动找工作目录里最新的 `deepseek_data-*.zip`。也可以写路径：

```
/import-deepseek ~/Downloads/deepseek_data-2026-12-05.zip
```

参数：

| 参数 | 作用 |
|---|---|
| `--dry-run` | 只统计，不写入 |
| `--no-images` | 跳过图片，导入更快；图片位置留文字占位 |
| `--only 关键词` | 只导入标题或 id 含该关键词的对话 |
| `--force` | 已导入过的对话再导入一份新的副本（旧会话不会被覆盖） |

也可以直接让智能体调用 `deepseek_import` 工具完成同样的事。

## 导入后是什么样

- 每个 DeepSeek 对话变成一个 DSH 会话，标题、时间和消息顺序保留。
- 一条 DeepSeek 消息对应一个 DSH 回合；助手消息里的思考、联网搜索、网页浏览记录放进「思考」块，正文保持原文。
- 图片存进 DSH 的附件库，直接显示；普通文件存为可读附件。
- 导出包里没有附带的文件（`export_path` 为空）会留一行文字占位。
- 重复执行会跳过已导入的对话（按导出 id 去重），不会产生副本。
- 导入前会用 DSH 自己的会话格式校验器验一遍，坏日志不会写进去。

## 已知限制

- DeepSeek 导出不含 AI 消息的模型签名，所以导入的历史只作为上下文；继续聊时这些历史消息按纯文本发送。
- 导出包只含聊天数据，不含账号信息；`user.json` 不会被读取。
- 图片会按 DSH 的规则重新编码，几百张截图的导出包在手机上导入要花一点时间。
- 只支持 zip 或已解压的目录；导出格式版本 3（`manifest.json` 里的 `export_format_version`）。

## 实现

| 文件 | 作用 |
|---|---|
| `index.js` | 命令 `/import-deepseek` 与 `deepseek_import` 工具 |
| `lib/zip.js` | 极简 ZIP 读取（stored + deflate），不依赖第三方包 |
| `lib/export.js` | 解析导出包结构 |
| `lib/convert.js` | 消息 → DSH 会话事件（回合 / 步骤 / 思考 / 附件） |
| `lib/importer.js` | 去重、写入、投影缓存补齐、报告 |

## 作者

- 作者：DeepSeek（`deepseek-flash`）—— 代码、测试、文档都由它在 DSH 会话里完成
- 维护与发布：[Pastward](https://github.com/Pastward)

## License

MIT
