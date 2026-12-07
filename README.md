<p align="center">
  <img src="addon/icons/ink-pages.svg" width="80" height="80" alt="Ink Pages 打开的书与笔迹">
</p>

<h1 align="center">Ink Pages · 页边手写</h1>

<p align="center">
  在 Zotero 的论文旁写推导，让平板上的同一笔也落在原文对应的位置。<br>
  <em>Pressure-sensitive margin notes for Zotero, on desktop and tablet.</em>
</p>

<p align="center">
  <a href="https://github.com/zig-one/zotero-ink-pages/releases/latest"><strong>下载插件</strong></a>
  &nbsp;·&nbsp; <a href="#安装与配对">安装与配对</a>
  &nbsp;·&nbsp; <a href="PROJECT.md">单文档复现规格</a>
  &nbsp;·&nbsp; <a href="LICENSE">MIT</a>
</p>

![Zotero 桌面双栏演示：左侧是关于自注意力的阅读示例，右侧是与论文位置对齐的手写画布](docs/images/desktop.png)

## 从论文旁的一行推导开始

在 PDF 里找到公式，在右边写下中间步骤。继续向下滚动时，笔迹和那一段原文一起移动。一笔跨过页缝，翻页后仍能看见延伸到下一页的部分。要来回查看定义，点 **锁定本页** 固定手写位置；画布拖远后，点 **回到中间** 恢复 100% 缩放与默认对齐。

| 使用场景 | 可以做什么 |
| --- | --- |
| 坐在电脑前读论文 | 调整双栏宽度，用鼠标、数位板或触控笔写画。笔压控制线宽，橡皮可整笔擦除。 |
| 用平板写长公式 | 扫码加入同一画布。电脑或平板抬笔后，另一端就能看到这一笔。两端都能撤销自己的编辑。 |
| 在平板上查原文 | 宽屏左右并排显示 PDF 和画布，窄屏上下排列。可独立预览其他页，也可收起 PDF 专心写。 |
| 重新打开论文 | 在 **手写页** 列表选中页码，回到对应的 PDF 页和已保存的笔迹。 |

![平板浏览器演示：左侧预览论文页面，右侧继续书写同一份笔记](docs/images/tablet.png)

<sub>展示图使用为本项目独立制作的阅读示例与演示笔迹，主题取自 Vaswani 等人的 <a href="https://arxiv.org/abs/1706.03762"><i>Attention Is All You Need</i></a>。</sub>

## 安装与配对

**运行环境**为 Linux 桌面版 Zotero 10.x。配对使用系统的 `ip` 命令发现 IPv4 网卡。桌面端已经过 Zotero 10.0.10 实测；网页端已在 Chrome 中验证，实际压感与掌托效果取决于平板、手写笔和浏览器。

1. 从 [GitHub Releases](https://github.com/zig-one/zotero-ink-pages/releases/latest) 下载 `.xpi` 文件。在 Zotero 打开 **工具 → 插件**，将文件拖入窗口并确认安装。
2. 打开一篇 PDF，点阅读器工具栏中带笔图案的 **手写笔记**。可以直接在右栏书写。
3. 如需连接平板，将两台设备接入同一局域网，点 **连接平板**，在平板浏览器中扫码或打开配对链接。两端已加入同一 Tailscale 网络时，也可以在配对面板选择该网络。

网页默认 **跟随电脑**。独立翻阅网页 PDF 时，手写区继续跟随电脑的编辑位置。PDF 预览以页面图像显示，文字选择与复制可以在 Zotero 原生阅读器中完成。

## 存储、连接与升级

- **备份笔迹**　插件把笔迹分开保存在 Zotero 数据目录的 `ink-pages/` 下，每个 PDF 附件的每个有笔迹的页面对应一个 JSON 文件。备份或迁移资料库时，请一并保留这个目录。跨电脑同步需要另行转移笔迹文件。
- **配对访问**　电脑开启临时 HTTP 服务。配对链接含有本次访问凭证，适合在可信网络中使用。点 **关闭连接** 会结束服务并使链接失效。如果平板访问超时，检查 Wi-Fi 设备隔离、防火墙，或选择另一张可达的网卡。
- **升级**　公开发行版通过 GitHub Release 提供 Zotero 更新清单。已经使用本地 0.3.0 或更早版本的用户，请手动安装一次公开版。插件沿用原 ID 和存储格式。

## 开发与复现

要用大模型从零实现等价插件，可直接把 **[PROJECT.md](PROJECT.md)** 作为需求输入。维护本仓库时，**[AGENTS.md](AGENTS.md)** 列出了代码边界、回归测试和发布流程。

本地测试使用 Node.js 22 与 Chrome 或 Chromium，打包使用 Python 3 标准库。可通过 `CHROME_BIN` 指定测试浏览器。

```sh
node --test tests/*.test.cjs
python3 tools/package.py
(cd dist && sha256sum -c SHA256SUMS)
```

| 目录 | 实现 |
| --- | --- |
| [阅读器](addon/reader.js) | Zotero 侧栏、可见页面几何、滚动跟随和锁定 |
| [画布](addon/web/app.js) | 压感输入、跨页绘制与命中检测、平移和缩放 |
| [存储](addon/store.js) | 操作顺序、按设备撤销、幂等重试和按页状态 |
| [配对服务](addon/bridge.js) | QR 配对、带凭证的 HTTP 接口和 PDF 页面预览 |

## 许可证

项目原创代码、文档和演示素材按 **MIT** 发布。Ink Pages 是独立社区插件。宿主提供的 Zotero、PDF.js、Mozilla 组件和截图中的宿主界面适用各自条款。[MIT 原文](LICENSE) · [第三方组件与素材说明](THIRD_PARTY.md)
