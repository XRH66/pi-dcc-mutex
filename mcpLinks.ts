// extensions/dcc-mutex/mcpLinks.ts
// MCP servers that belong to one piece of software: connected to this session while the software is attached, and taken
// away again when it is detached, closed, or the user switches them off.
//
// The server entry stays in ~/.pi/agent/mcp.json, switched off there so that other sessions never start it. The secrets
// in it are read here and handed to Pi directly; they do not pass through the interface.

import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

const CONNECT_MS = 8_000;
const POLL_MS = 50;

export interface McpServer { key: string; name: string; server: string }
/** `since` is when the software was attached: a new attachment is reported afresh. */
type Wanted = Array<{ app: string; since: number; servers: McpServer[] }>;
type Entry = Record<string, unknown>;

/** The entry as the user wrote it, minus the switch. Undefined when the file or the entry is gone. */
export function readEntry(name: string, file = path.join(getAgentDir(), "mcp.json")): Entry | undefined {
  try {
    const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "").replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (part) => (part[0] === '"' ? part : " "));
    const entry = (JSON.parse(text) as { mcpServers?: Record<string, Entry> }).mcpServers?.[name];
    if (typeof entry !== "object" || entry === null) return undefined;
    const { enabled: _enabled, disabled: _disabled, ...rest } = entry;
    return rest;
  } catch {
    return undefined;
  }
}

/**
 * Returns `sync`: makes the connected servers match `wanted`, waits a moment for new ones, and names the ones that just
 * turned out not to connect. `report` tells the interface which servers of an app are down, whenever that changes.
 */
export function createMcpLinks(pi: ExtensionAPI, report: (app: string, failed: string[], ctx: ExtensionContext) => Promise<void>, connectMs = CONNECT_MS) {
  const linked = new Map<string, McpServer & { app: string }>();
  const reported = new Map<string, string>();
  const isUp = ({ server }: McpServer): boolean => {
    // Pi's own MCP support names tools mcp__server__tool, pi-mcp-extension mcp_server_tool.
    const prefix = new RegExp(`^mcp_{1,2}${server.replace(/[^A-Za-z0-9_]/g, "_")}_`);
    return pi.getAllTools().some((tool) => prefix.test(tool.name) && tool.exposure !== "hidden");
  };

  return async function sync(wanted: Wanted, ctx: ExtensionContext): Promise<string[]> {
    const all = wanted.flatMap(({ app, servers }) => servers.map((entry) => ({ ...entry, app })));
    for (const entry of [...linked.values()]) {
      if (all.some((item) => item.server === entry.server)) continue;
      linked.delete(entry.server);
      try { pi.unregisterMcpServer(entry.server); } catch { /* Pi dropped it already */ }
    }
    const fresh = all.filter((item) => !linked.has(item.server));
    for (const item of fresh) {
      linked.set(item.server, item);
      const config = readEntry(item.name);
      if (config === undefined) continue;
      try { pi.registerMcpServer(item.server, { ...config, lifecycle: "eager" } as Parameters<ExtensionAPI["registerMcpServer"]>[1]); } catch { /* an entry Pi does not accept shows up as not connected */ }
    }
    const deadline = Date.now() + connectMs;
    while (fresh.some((item) => !isUp(item)) && Date.now() < deadline && !ctx.signal?.aborted) await sleep(POLL_MS);
    for (const { app, since, servers } of wanted) {
      const failed = servers.filter((item) => !isUp(item)).map((item) => item.key);
      const state = `${since} ${failed.join("\n")}`;
      if (reported.get(app) === state || (failed.length === 0 && !reported.has(app))) continue;
      reported.set(app, state);
      await report(app, failed, ctx).catch(() => undefined);
    }
    for (const app of [...reported.keys()]) if (!wanted.some((item) => item.app === app)) reported.delete(app);
    return fresh.filter((item) => !isUp(item)).map((item) => item.name);
  };
}
