> **本仓库已停止更新，11 个扩展合并到了 [oxherd-extensions](https://github.com/XRH66/oxherd-extensions)。** 换过去要先卸掉这个，否则会加载两遍：
>
> ```bash
> pi remove git:github.com/XRH66/pi-dcc-mutex
> pi install git:github.com/XRH66/oxherd-extensions
> ```
>
> 只想用其中几个，见[新仓库的说明](https://github.com/XRH66/oxherd-extensions#只用其中几个)。
>
> This repository is archived. Development continues in [oxherd-extensions](https://github.com/XRH66/oxherd-extensions).

# pi-dcc-mutex

> 保护 Unreal、Blender、Photoshop 等软件的二进制资产文件不被模型直接改写；在 Oxherd 里让智能体接入并操作 Photoshop、Blender 等软件。
>
> Guard that blocks direct shell/file writes to binary DCC assets (.uasset, .blend, .psd ...) and lets agents attach to and operate Photoshop, Blender and other software in Oxherd.

## 功能

- 拦截 `write`、`edit`、`bash`、`powershell` 对 `.uasset`、`.umap`、`.psd`、`.psb`、`.blend`、`.terrain` 以及 Unreal `__ExternalActors__` / `__ExternalObjects__` 目录的直接写入、覆盖和删除。
- 后台命令（`bg_run`）和任务清单里的校验命令同样检查；命令行里直接写的 Python / Node / .NET 代码也会检查。
- 按“哪个程序、改哪个文件”判断：列目录、搜索、查看历史，或者只是在文字里提到这些文件，都不拦。
- 尽力而为：运行时才拼出来的文件名、脚本文件内部的写入认不出来，重要资产请另做版本管理或备份。
- 这类文件只应通过受控的 MCP / 桥接接口修改；本扩展为以后接入桌面级、主机级锁预留了三层锁位（L2 桌面 → L1 主机 → L0 二进制资产），锁文件放在 `%LOCALAPPDATA%\pi-dcc-mutex\locks`。

### 软件模式（需要 Oxherd）

装了 [Oxherd](https://github.com/XRH66/oxherd) 时多一个 `software` 工具：说一句“用 Blender 做个杯子”，智能体就会把 Blender 接到当前对话。

- 接入、断开、用户在界面里运行的动作，都会在下一句话时告诉智能体，不改系统提示，不影响提示缓存。
- 一个软件同一时间只给一个对话，要转过来先问用户。
- 你已经自己打开着软件时，直接接那个；断开后它原样留着，要关会先问你。
- 装着或开着几个版本、分不清要哪个时，会在对话里让你选；也可以直接说“用 Photoshop 2026”。选过的下次默认用它。没找到软件时会请你指定所在的文件夹；连不上时会说清是什么原因。
- 控制软件用到的脚本、技能和 MCP 在 Oxherd 里管理。只给某个软件用的 MCP 接入时才连接，断开就撤掉。
- 接着的时候不能强行结束软件，也不能用会重启它的命令，免得丢掉没保存的内容。
- 用户自己操作软件时，智能体的改动排队等交还（可以在 Oxherd 的设置里改成只看不改，或照常做）。
- 谁在用、谁在操作由 Oxherd 的界面服务记录，本扩展只去问它；没有 Oxherd 时不登记这个工具。

## 在 Oxherd 里

必带。不带它时，`.psd`、`.blend` 这类二进制资产文件可以被直接改写，智能体也不能接入并操作 Photoshop、Blender 等软件。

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
