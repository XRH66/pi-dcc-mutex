// starter-slice1/extensions/dcc-mutex/software.ts
// Software mode: connects running software (Blender, Gaea ...) to this session and keeps everyone out of each other's way.
// The Oxherd gateway owns the facts (what is attached where, who has the controls); this file asks it and never keeps
// its own copy. Without Oxherd nothing here is registered.
//
// - `software` tool: attach / detach / status / save_action, so the user can just say it.
// - before a run: tells the model what changed since it was last told, as a message at the end, so the prompt cache holds.
// - before a tool call that touches attached software: refuses software another session is using, and waits while the
//   user has the controls.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const TOOL = "software";
const MESSAGE = "xh_software";
const LIVE_CACHE_MS = 1_000;
const SHELL_TOOLS = new Set(["bash", "powershell", "bg_run", "bg_start"]);
/** Never touch software; skipping them keeps ordinary work free of lookups. */
const FILE_TOOLS = new Set(["read", "write", "edit", "grep", "find", "find_files", "ls", TOOL]);

interface Control { id: string; label: string; hint: string; off: boolean; match: string[]; readonly: string[]; tools: string[]; refuse?: string[] }
interface Attached {
  app: string; name: string; session: string; window: boolean; pid: number | null; program?: string; byUser?: boolean; phase: "opening" | "ready" | "failed" | "lost"; holder: "agent" | "user";
  since: number; error: string; notes: Array<{ at: number; text: string }>; control: Control[]; script: { ext: string; hint: string } | null; skills: string[];
}
interface Live { general: { mention: "attach" | "ask" | "off"; detach: "keep" | "close" | "ask"; handsOff: "wait" | "look" | "go" }; attached: Attached[] }
/** One entry of the software list. */
interface Listed { id: string; name: string; broken?: string; exe?: string | null; programs?: Array<{ file: string; version: string }>; launch?: Array<{ id: string; label: string }> }
interface Reply { status: number; data: Record<string, any> }
/** What the model already knows about one piece of software. */
type Told = Record<string, { since: number; phase: string; notesAt: number; name: string }>;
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

function describe(item: Attached): string {
  const control = item.control.filter((entry) => !entry.off);
  return [
    `${item.name} 已接入这个会话，${item.window ? "用户能在界面里看着它的画面，也可能自己上手操作" : "在后台运行，没有窗口"}。`,
    ...(item.byUser ? ["它是用户自己打开的，里面可能有没保存的内容。换文件、清空场景之前先说一声；断开时留着它，不要关。"] : []),
    "控制方式：",
    ...control.map((entry) => `- ${entry.label}：${entry.hint || "直接用它的工具"}`),
    ...(item.skills.length > 0 ? [`相关技能：${item.skills.join("、")}。`] : []),
    ...(item.script ? [`用户想把一组操作存成按钮时，用 software 工具的 save_action。脚本写法：${item.script.hint}`] : []),
    "不要另开一个。每一步先用一句话说要做什么，再动手。",
  ].join("\n");
}

const versionsOf = (app: Listed): string => [...new Set((app.programs ?? []).map((item) => item.version).filter((item) => item !== ""))].join("、");

const PHASE_TEXT = {
  opening: (item: Attached) => `${item.name} 正在打开。`,
  ready: (item: Attached) => `${item.name} 打开好了。`,
  failed: (item: Attached) => `${item.name} 没接上：${item.error}`,
  lost: (item: Attached) => `${item.name} 已经关了。要继续用就用 software 工具重新接入。`,
};

/** What to tell the model, given what it knows. An empty text means nothing changed. */
export function news(attached: Attached[], told: Told): { text: string; told: Told } {
  const lines: string[] = [];
  const next: Told = {};
  for (const item of attached) {
    const known = told[item.app]?.since === item.since ? told[item.app] : undefined;
    if (known === undefined && item.phase === "ready") lines.push(describe(item));
    else if (known?.phase !== item.phase) lines.push(known?.phase === "opening" && item.phase === "ready" ? describe(item) : PHASE_TEXT[item.phase](item));
    const fresh = item.notes.filter((note) => note.at > (known?.notesAt ?? 0));
    lines.push(...fresh.map((note) => `- ${note.text}`));
    next[item.app] = { since: item.since, phase: item.phase, notesAt: item.notes.at(-1)?.at ?? 0, name: item.name };
  }
  for (const [app, known] of Object.entries(told)) if (next[app] === undefined) lines.push(`${known.name} 已从这个会话断开，不要再操作它。`);
  return { text: lines.join("\n"), told: next };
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
  action: Type.Union([Type.Literal("list"), Type.Literal("attach"), Type.Literal("detach"), Type.Literal("status"), Type.Literal("save_action")]),
  app: Type.Optional(Type.String({ description: "Software id or name, e.g. blender" })),
  launch: Type.Optional(Type.String({ description: "attach: window | background | running. Omit to use the user's setting" })),
  version: Type.Optional(Type.String({ description: "attach: which installed version, e.g. 4.2. Omit unless the user names one" })),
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

  function update(live: Live | null, ctx: ExtensionContext): string {
    if (live === null) return "";
    const result = news(mine(live, ctx), told);
    told = result.told;
    return result.text;
  }

  const restore = async (_event: unknown, ctx: ExtensionContext) => { told = toldBefore(ctx); };
  pi.on("session_start", restore);
  pi.on("session_tree", restore);
  pi.on("session_compact", restore);

  pi.on("before_agent_start", async (_event, ctx) => {
    forget();
    const text = update(await readLive(), ctx);
    return text === "" ? undefined : { message: { customType: MESSAGE, content: text, display: false, details: { told } } };
  });

  // The user may have pressed a button in the meantime; say so with the result, not only at the next message.
  const watched = new Set<string>();
  pi.on("tool_result", async (event, ctx) => {
    if (!watched.delete(event.toolCallId)) return undefined;
    forget();
    const text = update(await readLive(), ctx);
    return text === "" ? undefined : { content: [...event.content, { type: "text" as const, text: `\n[软件] ${text}` }], ...(event.structuredContent === undefined ? {} : { structuredContent: event.structuredContent }) };
  });

  type Params = { app?: string; launch?: string; version?: string; close?: boolean; label?: string; script?: string; say?: string; params?: unknown[]; confirm?: string };
  const reply = (text: string, details: Record<string, unknown> = {}) => ({ content: [{ type: "text" as const, text }], details: { ...details, told } });
  const ask = async (ctx: ExtensionContext, title: string, body: string) => ctx.hasUI && (await ctx.ui.confirm(title, body, { blockedKind: "permission" }));

  async function attach(app: Listed, params: Params, signal: AbortSignal | undefined, ctx: ExtensionContext) {
    const session = sessionOf(ctx);
    const version = params.version?.trim();
    const program = version ? app.programs?.find((item) => item.version === version || item.version.startsWith(`${version}.`)) : undefined;
    if (version && program === undefined) return reply(`没有找到 ${app.name} ${version}。装着的版本：${versionsOf(app) || "无"}。`);
    const live = (await request("GET", "/live", undefined, signal)).data as unknown as Live;
    const current = live.attached.find((item) => item.app === app.id);
    if (current?.session !== session) {
      if (live.general.mention === "off") return reply(`用户设成了由自己接入。请用户在左栏的“软件”里接入 ${app.name}。`);
      if (live.general.mention === "ask" && !(await ask(ctx, `接入 ${app.name}`, "接到这个会话，由智能体操作。"))) return reply(`用户没有同意接入 ${app.name}。`);
    }
    const body = { app: app.id, session, ...(params.launch ? { launch: params.launch } : {}), ...(program ? { exe: program.file } : {}) };
    let answer = await request("POST", "/attach", body, signal, 60_000);
    if (answer.status === 409 && answer.data.owner !== undefined) {
      if (!(await ask(ctx, `把 ${app.name} 转过来`, `${app.name} 正给另一个会话用。转过来以后，那个会话就不能操作它了。`))) return reply(`${app.name} 正给另一个会话用，没有转过来。`);
      answer = await request("POST", "/attach", { ...body, move: true }, signal, 60_000);
    }
    if (answer.status !== 200) return reply(`没接上：${answer.data.error}`);
    const deadline = Date.now() + openMs;
    for (;;) {
      forget();
      const item = mine(await readLive(), ctx).find((entry) => entry.app === app.id);
      if (item === undefined) return reply(`${app.name} 又被断开了。`);
      if (item.phase !== "opening" || Date.now() > deadline) {
        const text = update(cached.live, ctx);
        return reply(text || `${app.name} 本来就接在这个会话上。`, { app: app.id, phase: item.phase });
      }
      await sleep(Math.min(pollMs, 500), undefined, { signal });
    }
  }

  async function detach(app: { id: string; name: string }, params: Params, signal: AbortSignal | undefined, ctx: ExtensionContext) {
    const { general, attached } = (await request("GET", "/live", undefined, signal)).data as unknown as Live;
    const item = attached.find((entry) => entry.app === app.id && ownedBy(entry, ctx));
    // The user opened it, so only the user decides to close it.
    const close = item?.byUser ? params.close === true && (await ask(ctx, `保存并关掉 ${app.name}`, `${app.name} 是你自己打开的。选“否”就只断开，让它开着。`)) : params.close ?? (general.detach === "close" || (general.detach === "ask" && (await ask(ctx, `断开 ${app.name}`, "要不要顺便保存并关掉它？选“否”就让它开着。"))));
    const answer = await request("POST", "/detach", { app: app.id, session: sessionOf(ctx), close }, signal, 290_000);
    if (answer.status !== 200) return reply(`没断开：${answer.data.error}`);
    delete told[app.id];
    forget();
    return reply(answer.data.closed ? `${app.name} 已保存、关闭并断开。` : `${app.name} 已断开，软件还开着。`);
  }

  async function saveAction(app: { id: string; name: string }, params: Params, signal: AbortSignal | undefined, ctx: ExtensionContext) {
    const { label, script, say } = params;
    if (!label || (script === undefined) === (say === undefined)) return reply("要给出 label，以及 script 和 say 其中一个。");
    const allowed = await ask(ctx, `给 ${app.name} 加一个按钮“${label}”`, `${script === undefined ? "点它就发这句话" : "点它就运行这段脚本"}：\n\n${(script ?? say ?? "").slice(0, 4_000)}`);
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
      "or finds the running one, shows it to the user, and returns how to control it. detach ends it (never kill the process). status reads the software's own state. " +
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
      const lines = usable.map((item) => `- ${item.id}（${item.name}）：${item.exe ? (item.launch ?? []).map((mode) => mode.id).join(" / ") + ((item.programs?.length ?? 0) > 1 ? `；版本 ${versionsOf(item)}` : "") : "没找到程序，要用户在设置的“软件”里指一下位置"}`);
      if (params.action === "list") return reply(`能接的软件：\n${lines.join("\n")}`);
      const wanted = (params.app ?? "").trim().toLowerCase();
      const app = usable.find((item) => item.id === wanted || item.name.toLowerCase() === wanted);
      if (app === undefined) return reply(`没有“${params.app ?? ""}”。能接的软件：\n${lines.join("\n")}`);
      if (params.action === "attach") return attach(app, params, signal, ctx);
      if (params.action === "detach") return detach(app, params, signal, ctx);
      if (params.action === "save_action") return saveAction(app, params, signal, ctx);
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
      const hits = touched(live?.attached ?? [], toolName, input);
      if (hits.length === 0) return null;
      const foreign = hits.find(({ item }) => !ownedBy(item, ctx));
      if (foreign) return `${foreign.item.name} 正给另一个会话用。确实要用的话，调用 software 工具接入，用户同意后会转过来。`;
      const refused = hits.find(({ control }) => count(control.refuse ?? [], command) > 0);
      if (refused) return `接着 ${refused.item.name} 的时候不能用这条命令，它会另开一个、强行重启或换掉整个工程。要换文件就用脚本在里面打开，要结束就用 software 工具的 detach。`;
      const off = hits.find(({ control }) => control.off);
      if (off) return `用户关掉了 ${off.item.name} 的“${off.control.label}”这条路，请换一种控制方式。`;
      const held = hits.find(({ item, readonly }) => item.holder === "user" && !readonly);
      const handsOff = live?.general.handsOff;
      if (held === undefined || handsOff === "go") {
        // The scene may be different now, so the model looks again instead of repeating what it planned before.
        if (waited) return `用户刚交还 ${hits[0].item.name}，这一步没有执行。${update(live, ctx)}\n先看一下现在的状态，再决定要不要照原样做。`;
        watched.add(toolCallId);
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
