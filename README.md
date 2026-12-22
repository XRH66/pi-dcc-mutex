# pi-dcc-mutex

> 禁止模型直接改写 Unreal、Blender、Photoshop 等软件的二进制资产文件。
>
> Guard that blocks direct shell/file writes to binary DCC assets (.uasset, .blend, .psd ...).

## 功能

- 拦截 `write`、`edit`、`bash`、`powershell` 对 `.uasset`、`.umap`、`.psd`、`.psb`、`.blend`、`.terrain` 以及 Unreal `__ExternalActors__` / `__ExternalObjects__` 目录的直接写入、覆盖和删除。
- 后台命令（`bg_run`）和任务清单里的校验命令同样检查；命令行里直接写的 Python / Node / .NET 代码也会检查。
- 按“哪个程序、改哪个文件”判断：列目录、搜索、查看历史，或者只是在文字里提到这些文件，都不拦。
- 尽力而为：运行时才拼出来的文件名、脚本文件内部的写入认不出来，重要资产请另做版本管理或备份。
- 这类文件只应通过受控的 MCP / 桥接接口修改；本扩展为以后接入桌面级、主机级锁预留了三层锁位（L2 桌面 → L1 主机 → L0 二进制资产），锁文件放在 `%LOCALAPPDATA%\pi-dcc-mutex\locks`。

## 安装

```bash
pi install git:github.com/XRH66/pi-dcc-mutex
```

更新：`pi update git:github.com/XRH66/pi-dcc-mutex`。改动见 [CHANGELOG.md](CHANGELOG.md)。

需要 Pi（`@earendil-works/pi-coding-agent`）1.10 或更高版本。在 Windows 11 x64 上开发与测试。

## 开发与测试

用 Node.js 24 自带的测试运行器（直接运行 TypeScript，无需安装依赖）：

```bash
npm test
```

## 许可证

[MIT](LICENSE) © 2026 XRH66
