# pi-dcc-mutex

> 禁止模型直接改写 Unreal、Blender、Photoshop 等软件的二进制资产文件。
>
> Guard that blocks direct shell/file writes to binary DCC assets (.uasset, .blend, .psd ...).

## 功能

- 拦截 `write`、`edit`、`bash`、`powershell` 对 `.uasset`、`.umap`、`.psd`、`.psb`、`.blend`、`.terrain` 以及 Unreal `__ExternalActors__` / `__ExternalObjects__` 目录的直接写入、覆盖和删除。
- 也能识别用 Python / Node 脚本绕道写这些文件的命令。
- 这类文件只应通过受控的 MCP / 桥接接口修改；本扩展为以后接入桌面级、主机级锁预留了三层锁位（L2 桌面 → L1 主机 → L0 二进制资产），锁文件放在 `%LOCALAPPDATA%\pi-dcc-mutex\locks`。

## 安装

```bash
pi install git:github.com/XRH66/pi-dcc-mutex
```

需要 Pi（`@earendil-works/pi-coding-agent`）1.10 或更高版本。在 Windows 11 x64 上开发与测试。

## 许可证

[MIT](LICENSE) © 2026 XRH66
