// extensions/dcc-mutex/software.ts
// Software mode: connects running software (Blender, Gaea ...) to this session and keeps everyone out of each other's way.
// The Oxherd gateway owns the facts (what is attached where, who has the controls); this file asks it and never keeps
// its own copy. Without Oxherd nothing here is registered.
//
// - `software` tool: attach / detach / status / check / save_action, so the user can just say it.
// - attach picks the version by itself when there is only one sensible choice, and asks the user when there are several;
//   what the user picks becomes the default. When the program is not found it asks for the folder and carries on.
// - before a run: tells the model what changed since it was last told, as a message at the end, so the prompt cache holds.
//   When it was just attached or the user did something in it, one line about its current state goes with it.
// - before a tool call that touches attached software: refuses software another session is using, and waits while the
//   user has the controls.
// - connects the MCP servers that belong to attached software only while it is attached (mcpLinks.ts).

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createMcpLinks } from "./mcpLinks.ts";

const TOOL = "software";
const MESSAGE = "xh_software";
const LIVE_CACHE_MS = 1_000;
/** The state line is an extra: when the software does not answer in time, the message goes out without it. */
const STATE_MS = 5_000;
const STATE_MAX = 500;
/** How long a failed command waits for the gateway to get a dropped connection back. */
const RELINK_MS = 60_000;
/** How control scripts say they could not reach the software (connectors/README.md). */
const OFFLINE = /"offline":\s*true/;
const SHELL_TOOLS = new Set(["bash", "powershell", "bg_run", "bg_start"]);
/** Never touch software; skipping them keeps ordinary work free of lookups. */
const FILE_TOOLS = new Set(["read", "write", "edit", "grep", "find", "find_files", "ls", TOOL]);

/** `mineOnly`: a server the user has on everywhere and only linked to this software; other sessions may keep using it. */
interface Control { id: string; key?: string; label: string; hint: string; off: boolean; match: string[]; readonly: string[]; tools: string[]; refuse?: string[]; mineOnly?: boolean }
/** What the agent may use besides the scripts: skills to read, and MCP servers (`everywhere`: connected for every session anyway). */
interface Kit { skills: Array<{ key: string; name: string; about: string; file: string }>; mcp: Array<{ key: string; name: string; server: string; everywhere: boolean }> }
interface Attached {
  app: string; name: string; session: string; window: boolean; pid: number | null; program?: string; byUser?: boolean; phase: "opening" | "ready" | "failed" | "lost"; holder: "agent" | "user";
  /** The program can be open while the connection to it is gone; `joining` while the gateway tries to get it back. */
  link?: "ok" | "joining" | "broken"; linkError?: string;
  since: number; error: string; notes: Array<{ at: number; text: string }>; control: Control[]; script: { ext: string; hint: string } | null; skills: string[]; kit?: Kit;
}
interface Live { general: { mention: "attach" | "ask" | "off"; detach: "keep" | "close" | "ask"; handsOff: "wait" | "look" | "go" }; attached: Attached[] }
/** One entry of the software list. */
interface Listed { id: string; name: string; broken?: string; exe?: string | null; open?: boolean; programs?: Program[]; launch?: Array<{ id: string; label: string }>; check?: boolean }
/** One installed version. `name` is what people call it (Photoshop 27.1 is "2026"), empty when it is just the version. */
interface Program { file: string; version: string; name?: string }
/** What is installed and running right now, whether or not anything is attached. */
interface Situation { installed: Program[]; running: Array<Program & { pid: number; reachable: boolean; why: string; connected: boolean }>; notes: string[]; chosen: string }
interface Reply { status: number; data: Record<string, any> }
/** What the model already knows about one piece of software. */
type Told = Record<string, { since: number; phase: string; broken?: boolean; notesAt: number; name: string; tools?: Record<string, string> }>;
export interface SoftwareOptions { waitMs?: number; pollMs?: number; openMs?: number }

export function gatewayFile(env: NodeJS.ProcessEnv = process.env): string {
  const root = env.XHARNESS_STATE_DIR || path.join(env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "pi-web-win11");
  return path.join(root, "software", "gateway.json");
}

async function request(method: string, target: string, body?: unknown, signal?: AbortSignal, timeoutMs = 5_000): Promise<Reply> {
  const { url } = JSON.parse(fs.readFileSync(gatewayFile(), "utf8")) as { url: string };
  const limit = AbortSignal.timeout(timeoutMs);
  const response = await fetch(url + target, {
    method, signal: signal ? AbortSignal.any([signal, limit]) : limit,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  return { status: response.status, data: (await response.json()) as Record<string, any> };
}

const count = (sources: string[], text: string): number => sources.reduce((sum, source) => sum + [...text.matchAll(new RegExp(source, "gi"))].length, 0);

/** Which attached software a tool call touches, and whether it only reads. A command that reads and changes counts as changing. */
export function touched(attached: Attached[], toolName: string, input: Record<string, unknown>): Array<{ item: Attached; control: Control; readonly: boolean }> {
  const command = SHELL_TOOLS.has(toolName) ? String(input.command ?? input.cmd ?? "") : null;
  return attached.flatMap((item) => item.control.flatMap((control) => {
    const hits = command === null ? count(control.tools, toolName) : count(control.match, command);
    return hits === 0 ? [] : [{ item, control, readonly: count(control.readonly, command ?? toolName) >= hits }];
  }));
}

/** Commands that would end the program by force. Unsaved work would be lost, so nobody may run them while it is attached. */
export function killed(attached: Attached[], command: string): Attached | undefined {
  if (!/\b(taskkill|stop-process|spps|pskill|pkill|killall|kill)\b/i.test(command)) return undefined;
  return attached.find((item) => {
    const name = item.program?.replace(/\.exe$/i, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return (name !== undefined && new RegExp(`\\b${name}(\\.exe)?\\b`, "i").test(command)) || (item.pid !== null && new RegExp(`\\b${item.pid}\\b`).test(command));
  });
}

const scriptsOf = (item: Attached): Control[] => item.control.filter((entry) => !entry.off && !entry.id.startsWith("mcp:"));
const scriptLine = (entry: Control): string => `- ${entry.label}：${entry.hint || "直接用它的工具"}`;
const skillLine = (entry: Kit["skills"][number]): string => `- ${entry.name}：${entry.file}${entry.about === "" ? "" : `。${entry.about.length > 240 ? `${entry.about.slice(0, 240)}…` : entry.about}`}`;
const mcpLine = (entry: Kit["mcp"][number]): string => `- ${entry.name}：MCP 服务 ${entry.server}，直接用它的工具；没列出来就用 tool_search 找`;

/** Everything switched on for this software, by key, so a later switch can be told apart from what the model already knows. */
function toolsOf(item: Attached): Record<string, string> {
  const kit = item.kit;
  return kit === undefined ? {} : Object.fromEntries([...scriptsOf(item).map((entry) => [entry.key ?? entry.id, entry.label]), ...kit.skills.map((entry) => [entry.key, entry.name]), ...kit.mcp.map((entry) => [entry.key, entry.name])]);
}

/** What the user switched on or off since the model was last told. */
function toolChanges(item: Attached, known: Record<string, string>): string[] {
  const now = toolsOf(item);
  const isNew = (entry: { key?: string }) => entry.key !== undefined && known[entry.key] === undefined;
  const added = [...scriptsOf(item).filter(isNew).map(scriptLine), ...(item.kit?.skills ?? []).filter(isNew).map(skillLine), ...(item.kit?.mcp ?? []).filter(isNew).map(mcpLine)];
  const removed = Object.keys(known).filter((key) => now[key] === undefined).map((key) => known[key]);
  return [
    ...(added.length > 0 ? [`用户给 ${item.name} 启用了：`, ...added] : []),
    ...(removed.length > 0 ? [`用户给 ${item.name} 停用了：${removed.join("、")}。不要再用。`] : []),
  ];
}

function describe(item: Attached): string {
  const control = scriptsOf(item);
  const { skills = [], mcp = [] } = item.kit ?? {};
  return [
    `${item.name} 已接入这个会话，${item.window ? "用户能在界面里看着它的画面，也可能自己上手操作" : "在后台运行，没有窗口"}。`,
    ...(item.byUser ? ["它是用户自己打开的，里面可能有没保存的内容。换文件、清空场景之前先说一声；断开时留着它，不要关。"] : []),
    ...(control.length > 0 ? ["控制工具：", ...control.map(scriptLine)] : []),
    ...(skills.length > 0 ? ["技能（用到时读取文件）：", ...skills.map(skillLine)] : item.kit === undefined && item.skills.length > 0 ? [`相关技能：${item.skills.join("、")}。`] : []),
    ...(mcp.length > 0 ? ["MCP：", ...mcp.map(mcpLine)] : []),
    ...(control.length + mcp.length === 0 ? ["用户停用了全部控制工具，现在操作不了它。告诉用户到设置的“软件操控”里启用。"] : []),
    ...(item.script ? [`用户想把一组操作存成按钮时，用 software 工具的 save_action。脚本写法：${item.script.hint}`] : []),
    "不要另开一个。每一步先用一句话说要做什么，再动手。",
  ].join("\n");
}

const versionsOf = (app: Listed): string => [...new Set((app.programs ?? []).map((item) => item.name || item.version).filter((item) => item !== ""))].join("、");
const sameFile = (a: string, b: string): boolean => path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase();
/** What to call one of several versions. The folder tells apart two that share a name, such as a release and its beta. */
function nameAmong(all: Program[]): (item: Program) => string {
  const plain = (item: Program): string => item.name || item.version || path.dirname(item.file);
  return (item) => (all.some((other) => !sameFile(other.file, item.file) && plain(other) === plain(item)) ? `${plain(item)}（${path.dirname(item.file)}）` : plain(item));
}

/** Whether the user's words mean this version: "2026", "Photoshop 2026", "CC 2019", "27.1", "4.2" for 4.2.9. */
export function isVersion(app: string, item: Program, words: string): boolean {
  const wanted = words.toLowerCase().replace(app.toLowerCase(), "").replace(/^[\s.]*(cc|version|v)?\s*/, "").replace(/\s*版本?$/, "");
  return wanted !== "" && (item.name?.toLowerCase() === wanted || item.version === wanted || item.version.startsWith(`${wanted}.`));
}

/** A version that can be attached: the ones already running first. */
interface Choice { file: string; label: string }
/**
 * Which one to attach. `file` when only one makes sense, `ask` when the user has to pick, `why` when nothing can work.
 * An empty `file` leaves it to the user's settings.
 */
export function choose(app: string, now: Situation, words: string): { file: string } | { ask: Choice[] } | { why: string } {
  const nameOf = nameAmong([...now.installed, ...now.running]);
  const open = now.running.filter((item) => item.reachable);
  const blocked = now.running.filter((item) => !item.reachable);
  const rest = now.installed.filter((item) => !now.running.some((one) => sameFile(one.file, item.file)));
  const usual = now.chosen === "" ? undefined : [...open, ...rest].find((item) => sameFile(item.file, now.chosen));
  const useOpen = open.map((item) => ({ file: item.file, label: `使用已打开的 ${nameOf(item)}` }));
  const start = (items: Program[]) => items.map((item) => ({ file: item.file, label: `打开 ${nameOf(item)}` }));
  const reason = (item: Situation["running"][number]) => `${app} ${nameOf(item)} 连不上：${item.why}`;
  if (words !== "") {
    const mine = (item: Program) => isVersion(app, item, words);
    const running = open.find(mine);
    if (running) return { file: running.file };
    const stuck = blocked.find(mine);
    if (stuck) return { why: reason(stuck) };
    const wanted = rest.filter(mine);
    if (wanted.length === 0) return { why: `没有找到 ${app} ${words}。装着的版本：${now.installed.map(nameOf).join("、") || "无"}。` };
    // Another version is open, which the user may have forgotten about.
    return now.running.length === 0 && wanted.length === 1 ? { file: wanted[0].file } : { ask: [...start(wanted), ...useOpen] };
  }
  if (now.running.length === 0) return rest.length < 2 || usual !== undefined ? { file: "" } : { ask: start(rest) };
  if (usual !== undefined && open.some((item) => sameFile(item.file, usual.file))) return { file: usual.file };
  const all = [...useOpen, ...start(rest)];
  if (open.length === 1 && blocked.length === 0) return { file: open[0].file };
  if (all.length === 0) return { why: blocked.map(reason).join("；") };
  return all.length === 1 && open.length === 1 ? { file: open[0].file } : { ask: all };
}

/** The same facts as text, for the model to work out what to do next. */
export function describeSituation(app: string, now: Situation): string {
  const nameOf = nameAmong([...now.installed, ...now.running]);
  return [
    `装着：${now.installed.map((item) => `${app} ${nameOf(item)}${item.name ? `（${item.version}）` : ""}，${item.file}`).join("；") || "没找到"}`,
    `开着：${now.running.map((item) => `${app} ${nameOf(item)}，进程 ${item.pid}${item.connected ? "，已经连着" : item.reachable ? "，能连" : "，连不上"}${item.why ? `（${item.why}）` : ""}`).join("；") || "没有"}`,
    ...now.notes,
  ].join("\n");
}

const PHASE_TEXT = {
  opening: (item: Attached) => `${item.name} 正在打开。`,
  ready: (item: Attached) => `${item.name} 打开好了。`,
  failed: (item: Attached) => `${item.name} 没接上：${item.error}`,
  lost: (item: Attached) => `${item.name} 已经关了。要继续用就用 software 工具重新接入。`,
};

/**
 * What the software reports about itself, as one line: its own summary if it gives one, otherwise the file and the
 * figures the interface shows. While it is busy the summary may be old, so only that is said. Empty when it reports nothing.
 */
export function stateLine(name: string, status: Record<string, any> | null | undefined): string {
  if (!status || status.offline === true) return "";
  const busy = status.busy ? String(status.busy.label ?? "") || "正忙" : "";
  const items = (Array.isArray(status.groups) ? status.groups : []).flatMap((group: { items?: unknown }) => (Array.isArray(group.items) ? group.items : [])).map((item: unknown[]) => item.join(" "));
  const file = String(status.file ?? "");
  const summary = String(status.label ?? "") || (file === "" && items.length === 0 ? "" : [file === "" ? "工程还没存过文件" : "", status.unsaved === true ? "有没保存的修改" : file === "" ? "" : "已保存", ...items].filter((part) => part !== "").join("，"));
  const said = status.ok !== true ? String(status.error ?? "") : busy || [summary, file === "" ? "" : `文件 ${file}`].filter((part) => part !== "").join("；");
  const line = said.replace(/\s+/g, " ").trim();
  return line === "" ? "" : `${name} 现在：${line.length > STATE_MAX ? `${line.slice(0, STATE_MAX)}…` : line}`;
}

/** What to tell the model, given what it knows. An empty text means nothing changed. `look`: whose state is new to it. */
export function news(attached: Attached[], told: Told): { text: string; told: Told; look: Attached[] } {
  const lines: string[] = [];
  const look: Attached[] = [];
  const next: Told = {};
  for (const item of attached) {
    const known = told[item.app]?.since === item.since ? told[item.app] : undefined;
    if (known === undefined && item.phase === "ready") lines.push(describe(item));
    else if (known?.phase !== item.phase) lines.push(known?.phase === "opening" && item.phase === "ready" ? describe(item) : PHASE_TEXT[item.phase](item));
    const fresh = item.notes.filter((note) => note.at > (known?.notesAt ?? 0));
    lines.push(...fresh.map((note) => `- ${note.text}`));
    const broken = item.phase === "ready" && item.link === "broken";
    if (broken && known?.broken !== true) lines.push(`${item.name} 还开着，但连接断了，没能重新连上：${item.linkError}。现在操作不了它。可以用 software 工具的 attach 再接一次，还不行就告诉用户。`);
    if (item.phase === "ready" && !broken && (known?.phase !== "ready" || fresh.length > 0)) look.push(item);
    if (item.phase === "ready" && known?.phase === "ready" && known.tools !== undefined && item.kit !== undefined) lines.push(...toolChanges(item, known.tools));
    next[item.app] = { since: item.since, phase: item.phase, ...(broken ? { broken } : {}), notesAt: item.notes.at(-1)?.at ?? 0, name: item.name, ...(item.kit === undefined ? {} : { tools: toolsOf(item) }) };
  }
  for (const [app, known] of Object.entries(told)) if (next[app] === undefined) lines.push(`${known.name} 已从这个会话断开，不要再操作它。`);
  return { text: lines.join("\n"), told: next, look };
}

/** Reads back what the model was told, as far as it is still in its context. */
function toldBefore(ctx: ExtensionContext): Told {
  const entries = ctx.sessionManager.getBranch() as Array<{ type: string; customType?: string; details?: { told?: Told }; message?: { role?: string; toolName?: string; details?: { told?: Told } } }>;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry.type === "compaction") return {};
    const details = entry.type === "custom_message" && entry.customType === MESSAGE ? entry.details : entry.message?.role === "toolResult" && entry.message.toolName === TOOL ? entry.message.details : undefined;
    if (details?.told) return details.told;
  }
  return {};
}

const parentSession = (): string | undefined => (process.env.PI_SUBAGENT_CHILD === "1" ? process.env.PI_SUBAGENT_PARENT_SESSION?.trim() || undefined : undefined);
/** A subagent works for the conversation that started it. */
const sessionOf = (ctx: ExtensionContext): string => parentSession() ?? ctx.sessionManager.getSessionId();
const ownedBy = (item: Attached, ctx: ExtensionContext): boolean => item.session === sessionOf(ctx) || (ctx.sessionManager.getSessionFile()?.includes(item.session) ?? false);

const PARAMETERS = Type.Object({
  action: Type.Union([Type.Literal("list"), Type.Literal("attach"), Type.Literal("detach"), Type.Literal("status"), Type.Literal("check"), Type.Literal("save_action")]),
  app: Type.Optional(Type.String({ description: "Software id or name, e.g. blender" })),
  launch: Type.Optional(Type.String({ description: "attach: window | background | running. Omit to use the user's setting" })),
  version: Type.Optional(Type.String({ description: "attach: which installed version, the way people say it, e.g. 4.2 or 2026. Omit unless the user names one; if it is unclear the user is asked" })),
  close: Type.Optional(Type.Boolean({ description: "detach: also save and close the software. Omit to use the user's setting" })),
  label: Type.Optional(Type.String({ description: "save_action: short button text" })),
  script: Type.Optional(Type.String({ description: "save_action: script in the software's own language" })),
  say: Type.Optional(Type.String({ description: "save_action: instead of a script, a request sent to the agent when the button is pressed" })),
  params: Type.Optional(Type.Array(Type.Object({
    id: Type.String(), label: Type.String(),
    type: Type.Optional(Type.Union([Type.Literal("text"), Type.Literal("number"), Type.Literal("toggle"), Type.Literal("select")])),
    default: Type.Optional(Type.Union([Type.String(), Type.Number(), Type.Boolean()])),
    options: Type.Optional(Type.Array(Type.String())),
  }), { description: "save_action: values the user can fill in before running" })),
  confirm: Type.Optional(Type.String({ description: "save_action: set this when it overwrites or deletes something; shown before every run" })),
});

/** Registers software mode. Returns the check to run before a tool call; it gives a reason when the call must not run. */
export function registerSoftware(pi: ExtensionAPI, { waitMs = 600_000, pollMs = 1_000, openMs = 180_000 }: SoftwareOptions = {}) {
  if (!fs.existsSync(gatewayFile())) return async () => null;
  let told: Told = {};
  let cached: { at: number; live: Live | null } = { at: 0, live: null };

  async function readLive(waiting?: string): Promise<Live | null> {
    if (waiting === undefined && Date.now() - cached.at < LIVE_CACHE_MS) return cached.live;
    let live: Live | null = null;
    try {
      const reply = await request("GET", `/live${waiting === undefined ? "" : `?waiting=${encodeURIComponent(waiting)}`}`);
      if (reply.status === 200) live = reply.data as unknown as Live;
    } catch {
      // The interface is not running, so nothing is attached that anyone could be using.
    }
    cached = { at: Date.now(), live };
    return live;
  }
  const forget = () => { cached = { at: 0, live: null }; };
  const mine = (live: Live | null, ctx: ExtensionContext) => (live?.attached ?? []).filter((item) => ownedBy(item, ctx));

  const syncMcp = createMcpLinks(pi, async (app, failed, ctx) => { await request("POST", "/mcp", { app, session: sessionOf(ctx), failed }); });

  async function stateOf(item: Attached): Promise<string> {
    try {
      const answer = await request("GET", `/status?app=${encodeURIComponent(item.app)}`, undefined, undefined, STATE_MS);
      return answer.status === 200 ? stateLine(item.name, answer.data.status) : "";
    } catch {
      return "";
    }
  }

  async function update(live: Live | null, ctx: ExtensionContext): Promise<string> {
    if (live === null) return "";
    const items = mine(live, ctx);
    const failed = await syncMcp(items.filter((item) => item.phase === "ready").map((item) => ({ app: item.app, since: item.since, servers: (item.kit?.mcp ?? []).filter((entry) => !entry.everywhere) })), ctx);
    const result = news(items, told);
    told = result.told;
    const states = await Promise.all(result.look.map(stateOf));
    return [result.text, ...states, ...failed.map((name) => `MCP ${name} 没有连上，先用别的方式。`)].filter((line) => line !== "").join("\n");
  }

  const restore = async (_event: unknown, ctx: ExtensionContext) => { told = toldBefore(ctx); };
  pi.on("session_start", restore);
  pi.on("session_tree", restore);
  pi.on("session_compact", restore);

  pi.on("before_agent_start", async (_event, ctx) => {
    forget();
    const text = await update(await readLive(), ctx);
    return text === "" ? undefined : { message: { customType: MESSAGE, content: text, display: false, details: { told } } };
  });

  /** Has the gateway look at the connection, and waits while it gets a dropped one back, so the result can say how that went. */
  async function relinked(apps: string[], signal: AbortSignal | undefined): Promise<void> {
    try {
      await Promise.all(apps.map((app) => request("GET", `/status?app=${encodeURIComponent(app)}&fresh=1`, undefined, signal, 20_000)));
      for (const deadline = Date.now() + RELINK_MS; Date.now() < deadline;) {
        const live = (await request("GET", "/live", undefined, signal)).data as unknown as Live;
        if (!live.attached.some((item) => apps.includes(item.app) && item.link === "joining")) return;
        await sleep(Math.min(pollMs, 500), undefined, { signal });
      }
    } catch {
      // Stopped by the user, or the interface is restarting: the command's own error still says what happened.
    }
  }

  // The user may have pressed a button in the meantime; say so with the result, not only at the next message.
  const watched = new Map<string, string[]>();
  pi.on("tool_result", async (event, ctx) => {
    const apps = watched.get(event.toolCallId);
    if (apps === undefined) return undefined;
    watched.delete(event.toolCallId);
    const text = event.content.map((part) => (part.type === "text" ? part.text : "")).join("");
    // A script that ran and failed answers with ok:false, so the connection is fine and there is nothing to look into.
    if (OFFLINE.test(text) || (event.isError && !/"ok":\s*false/.test(text))) await relinked(apps, ctx.signal);
    forget();
    const news = await update(await readLive(), ctx);
    return news === "" ? undefined : { content: [...event.content, { type: "text" as const, text: `\n[软件] ${news}` }], ...(event.structuredContent === undefined ? {} : { structuredContent: event.structuredContent }) };
  });

  type Params = { app?: string; launch?: string; version?: string; close?: boolean; label?: string; script?: string; say?: string; params?: unknown[]; confirm?: string };
  const reply = (text: string, details: Record<string, unknown> = {}) => ({ content: [{ type: "text" as const, text }], details: { ...details, told } });
  const ask = async (ctx: ExtensionContext, title: string, body: string) => ctx.hasUI && (await ctx.ui.confirm(title, body, { blockedKind: "permission" }));

  /** What is installed and running. Null for software that cannot tell, and for an interface too old to ask. */
  async function situationOf(app: Listed, signal: AbortSignal | undefined): Promise<Situation | null> {
    if (app.check !== true) return null;
    const answer = await request("GET", `/check?app=${encodeURIComponent(app.id)}`, undefined, signal, 40_000);
    return answer.status === 200 ? (answer.data as unknown as Situation) : null;
  }

  /** Asks for the folder until the program is found in it. Null when the user gives up. */
  async function locate(app: Listed, signal: AbortSignal | undefined, ctx: ExtensionContext): Promise<Listed | null> {
    let title = `未找到 ${app.name}，请指定位置`;
    for (;;) {
      // The interface offers to browse because the placeholder ends in “文件夹”.
      const place = (await ctx.ui.input(title, `${app.name} 所在的文件夹`, { signal }))?.trim();
      if (!place) return null;
      const answer = await request("POST", "/locate", { app: app.id, place }, signal, 40_000);
      if (answer.status === 200) return (answer.data.apps as Listed[]).find((item) => item.id === app.id) ?? null;
      title = String(answer.data.error);
    }
  }

  async function attach(listed: Listed, params: Params, signal: AbortSignal | undefined, ctx: ExtensionContext) {
    let app = listed;
    const session = sessionOf(ctx);
    const version = params.version?.trim() ?? "";
    const live = (await request("GET", "/live", undefined, signal)).data as unknown as Live;
    const current = live.attached.find((item) => item.app === app.id);
    const here = current?.session === session;
    if (!here && live.general.mention === "off") return reply(`用户设成了由自己接入。请用户在左栏的“软件操控”里接入 ${app.name}。`);
    const active = current !== undefined && current.phase !== "lost" && current.phase !== "failed";
    let agreed = false;
    if (!active && params.launch !== "running" && app.open !== true && app.programs?.length === 0) {
      if (!ctx.hasUI) return reply(`没有找到 ${app.name}。请用户在设置的“软件操控”里指定位置。`);
      const found = await locate(app, signal, ctx);
      if (found === null) return reply(`没有找到 ${app.name}，用户也没有指定位置，没接入。`);
      app = found;
      agreed = true;
    }
    // Nothing to choose when it is already attached or the user said how to start it.
    const now = version === "" && (params.launch || active) ? null : await situationOf(app, signal);
    let exe = "";
    let remember = false;
    if (now !== null) {
      const choice = choose(app.name, now, version);
      if ("why" in choice) return reply(`${choice.why}\n${describeSituation(app.name, now)}`);
      if ("ask" in choice) {
        const labels = choice.ask.map((item) => item.label);
        if (!ctx.hasUI) return reply(`要先定用哪一个：${labels.join("、")}。问过用户，再用 version 说明。`);
        const picked = choice.ask[labels.indexOf((await ctx.ui.select(`选择要接入的 ${app.name}`, labels)) ?? "")];
        if (picked === undefined) return reply(`用户没有选，${app.name} 没接入。`);
        exe = picked.file;
        agreed = true;
        // A version the user named is for this time only.
        remember = version === "";
      } else exe = choice.file;
    } else if (version !== "") {
      exe = app.programs?.find((item) => isVersion(app.name, item, version))?.file ?? "";
      if (exe === "") return reply(`没有找到 ${app.name} ${version}。装着的版本：${versionsOf(app) || "无"}。`);
    }
    if (!here && !agreed && live.general.mention === "ask" && !(await ask(ctx, `接入 ${app.name}`, "接入当前会话，由智能体操作。"))) return reply(`用户没有同意接入 ${app.name}。`);
    const body = { app: app.id, session, ...(params.launch ? { launch: params.launch } : {}), ...(exe ? { exe } : {}), ...(remember ? { remember } : {}) };
    let answer = await request("POST", "/attach", body, signal, 60_000);
    if (answer.status === 409 && answer.data.owner !== undefined) {
      if (!(await ask(ctx, `转移 ${app.name}`, `${app.name} 正由其他会话使用。转移到当前会话后，原会话将无法继续操作。`))) return reply(`${app.name} 正给另一个会话用，没有转过来。`);
      answer = await request("POST", "/attach", { ...body, move: true }, signal, 60_000);
    }
    if (answer.status !== 200) return reply(`没接上：${answer.data.error}`);
    const deadline = Date.now() + openMs;
    for (;;) {
      forget();
      const item = mine(await readLive(), ctx).find((entry) => entry.app === app.id);
      if (item === undefined) return reply(`${app.name} 又被断开了。`);
      if ((item.phase !== "opening" && item.link !== "joining") || Date.now() > deadline) {
        const changed = await update(cached.live, ctx);
        const text = remember && item.phase === "ready" ? `${changed}\n用户选的这个版本已记为默认，以后直接用它。` : changed;
        // Not connected: hand over the facts, so the next step is chosen from what is there instead of guessed.
        const broken = item.phase === "ready" && item.link === "broken";
        const after = item.phase === "failed" || broken ? await situationOf(app, signal).catch(() => null) : null;
        if (after !== null) return reply(`${text || (broken ? `${app.name} 还开着，但没能重新连上：${item.linkError}` : item.error)}\n${describeSituation(app.name, after)}\n能自己换办法就换，例如接另一个版本；要用户动手的，说清楚要做什么。`, { app: app.id, phase: item.phase });
        return reply(text || (broken ? `${app.name} 还开着，但没能重新连上：${item.linkError}。请用户存好文件后重开它，再接一次。` : `${app.name} 本来就接在这个会话上。`), { app: app.id, phase: item.phase });
      }
      await sleep(Math.min(pollMs, 500), undefined, { signal });
    }
  }

  async function detach(app: { id: string; name: string }, params: Params, signal: AbortSignal | undefined, ctx: ExtensionContext) {
    const { general, attached } = (await request("GET", "/live", undefined, signal)).data as unknown as Live;
    const item = attached.find((entry) => entry.app === app.id && ownedBy(entry, ctx));
    // The user opened it, so only the user decides to close it.
    const close = item?.byUser ? params.close === true && (await ask(ctx, `保存并关闭 ${app.name}`, `${app.name} 由用户打开。选择“否”则仅断开，软件保持打开。`)) : params.close ?? (general.detach === "close" || (general.detach === "ask" && (await ask(ctx, `断开 ${app.name}`, "是否同时保存并关闭？选择“否”则软件保持打开。"))));
    const answer = await request("POST", "/detach", { app: app.id, session: sessionOf(ctx), close }, signal, 290_000);
    if (answer.status !== 200) return reply(`没断开：${answer.data.error}`);
    delete told[app.id];
    forget();
    await update(await readLive(), ctx);
    return reply(answer.data.closed ? `${app.name} 已保存、关闭并断开。` : `${app.name} 已断开，软件还开着。`);
  }

  async function saveAction(app: { id: string; name: string }, params: Params, signal: AbortSignal | undefined, ctx: ExtensionContext) {
    const { label, script, say } = params;
    if (!label || (script === undefined) === (say === undefined)) return reply("要给出 label，以及 script 和 say 其中一个。");
    const allowed = await ask(ctx, `为 ${app.name} 添加动作“${label}”`, `${script === undefined ? "运行时发送以下内容" : "运行时执行以下脚本"}：\n\n${(script ?? say ?? "").slice(0, 4_000)}`);
    if (!allowed) return reply("用户没有同意，按钮没加。");
    const answer = await request("POST", `/actions/${encodeURIComponent(app.id)}`, { label, ...(script === undefined ? { say } : { script }), ...(params.params ? { params: params.params } : {}), ...(params.confirm ? { confirm: params.confirm } : {}) }, signal);
    return reply(answer.status === 200 ? `按钮“${label}”加好了，在 ${app.name} 面板的动作里。` : `没加上：${answer.data.error}`);
  }

  pi.registerTool({
    name: TOOL,
    label: "Software",
    promptSnippet: "Connect desktop software (Blender, Gaea ...) to this conversation so the user can watch and join in",
    description:
      "Connects desktop creation software to this conversation. When the user wants to work in such software, call action=attach first: it starts the software " +
      "or finds the running one, shows it to the user, and returns how to control it. If the program is not found it asks the user for the folder, so call it anyway. detach ends it (never kill the process). status reads the software's own state. " +
      "check tells which versions are installed and running and why one cannot be reached; it works before anything is attached and changes nothing. " +
      "save_action turns a routine the user wants to repeat into a button. list shows what is available.",
    parameters: PARAMETERS,
    async execute(_toolCallId, params, signal, _onUpdate, ctx: ExtensionContext) {
      let listed: Reply;
      try {
        listed = await request("GET", "", undefined, signal, 20_000);
      } catch (err) {
        if (signal?.aborted) throw err;
        return reply("Oxherd 的界面服务没有运行，软件接不上。");
      }
      const apps = (listed.data.apps ?? []) as Listed[];
      const usable = apps.filter((item) => item.broken === undefined);
      const lines = usable.map((item) => `- ${item.id}（${item.name}）：${item.exe ? (item.launch ?? []).map((mode) => mode.id).join(" / ") + ((item.programs?.length ?? 0) > 1 ? `；版本 ${versionsOf(item)}` : "") : "没找到程序，接入时会请用户指定位置"}`);
      if (params.action === "list") return reply(`能接的软件：\n${lines.join("\n")}`);
      const wanted = (params.app ?? "").trim().toLowerCase();
      const app = usable.find((item) => item.id === wanted || item.name.toLowerCase() === wanted);
      if (app === undefined) return reply(`没有“${params.app ?? ""}”。能接的软件：\n${lines.join("\n")}`);
      if (params.action === "attach") return attach(app, params, signal, ctx);
      if (params.action === "detach") return detach(app, params, signal, ctx);
      if (params.action === "save_action") return saveAction(app, params, signal, ctx);
      if (params.action === "check") {
        const now = await situationOf(app, signal);
        return reply(now === null ? `${app.name} 没有更多可查的。装着的版本：${versionsOf(app) || "没找到"}。` : describeSituation(app.name, now));
      }
      const answer = await request("GET", `/status?app=${encodeURIComponent(app.id)}`, undefined, signal, 20_000);
      return reply(answer.status === 200 ? JSON.stringify(answer.data.status) : String(answer.data.error));
    },
  });

  return async function check(toolName: string, toolCallId: string, input: Record<string, unknown>, ctx: ExtensionContext): Promise<string | null> {
    if (FILE_TOOLS.has(toolName)) return null;
    let live = await readLive();
    if (live === null || live.attached.length === 0) return null;
    const command = SHELL_TOOLS.has(toolName) ? String(input.command ?? input.cmd ?? "") : "";
    const victim = killed(live.attached, command);
    if (victim) return `${victim.name} 正接着，强行结束会丢掉没保存的内容。要关就用 software 工具的 detach，它会先保存；没有反应就告诉用户，由用户处理。`;
    const deadline = Date.now() + waitMs;
    let waited = false;
    for (;;) {
      const hits: ReturnType<typeof touched> = touched(live?.attached ?? [], toolName, input).filter(({ item, control }) => control.mineOnly !== true || (control.off && ownedBy(item, ctx)));
      if (hits.length === 0) return null;
      const foreign = hits.find(({ item }) => !ownedBy(item, ctx));
      if (foreign) return `${foreign.item.name} 正给另一个会话用。确实要用的话，调用 software 工具接入，用户同意后会转过来。`;
      const refused = hits.find(({ control }) => count(control.refuse ?? [], command) > 0);
      if (refused) return `接着 ${refused.item.name} 的时候不能用这条命令，它会另开一个、强行重启或换掉整个工程。要换文件就用脚本在里面打开，要结束就用 software 工具的 detach。`;
      const off = hits.find(({ control }) => control.off);
      if (off) return `用户停用了 ${off.item.name} 的“${off.control.label}”，请换用其他控制工具。`;
      const held = hits.find(({ item, readonly }) => item.holder === "user" && !readonly);
      const handsOff = live?.general.handsOff;
      if (held === undefined || handsOff === "go") {
        // The scene may be different now, so the model looks again instead of repeating what it planned before.
        if (waited) return `用户刚交还 ${hits[0].item.name}，这一步没有执行。${await update(live, ctx)}\n先看一下现在的状态，再决定要不要照原样做。`;
        watched.set(toolCallId, [...new Set(hits.map(({ item }) => item.app))]);
        return null;
      }
      const { name, app } = held.item;
      if (handsOff === "look") return `用户正在操作 ${name}，现在只能看，不能改。先做不用动 ${name} 的事，或者停下来等用户交还。`;
      if (Date.now() > deadline) return `用户还在操作 ${name}，等了 ${Math.round(waitMs / 60_000)} 分钟没有交还。告诉用户你做到哪了，然后停下。`;
      waited = true;
      try {
        await sleep(pollMs, undefined, { signal: ctx.signal });
      } catch {
        return "已停止等待，这一步没有执行。";
      }
      live = (await readLive(app)) ?? live;
    }
  };
}
