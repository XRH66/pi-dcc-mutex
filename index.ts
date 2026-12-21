// starter-slice1/extensions/dcc-mutex/index.ts
// Upstream 3-tier lock arbitrator slot (L2 Desktop -> L1 Host -> L0 Binary Asset Guard)
// Calibrated for @earendil-works/pi-coding-agent >= 1.10.0 on Win11 x64:
// - Covers built-in "write", "edit", "bash", AND "powershell" tools
// - Blocks PowerShell & POSIX direct mutations of binary DCC assets while allowing controlled bridge CLI scripts
// - Reserves clean L2/L1 lock slots for future DCC / CUA integrations (zero overhead while no DCC MCP is active)

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

type LockTier = "L2_DESKTOP" | "L1_HOST" | "L0_ASSET";

interface LockLease {
  lockId: string;
  key: string;
  tier: LockTier;
  ownerPid: number;
  sessionTarget: string;
  toolCallId: string;
  acquiredAt: number;
  heartbeatAt: number;
  ttlMs: number;
  wallCapMs: number;
}

const LOCK_DIR = path.join(process.env.LOCALAPPDATA ?? os.tmpdir(), "pi-dcc-mutex", "locks");

// Upstream lock routing table (reserved slots; inactive until DCC/CUA MCP servers are mounted in Slice 3)
function resolveRequiredLocks(toolName: string): Array<{ tier: LockTier; key: string; wallCapMs: number }> {
  const locks: Array<{ tier: LockTier; key: string; wallCapMs: number }> = [];
  if (toolName.startsWith("dcc-cua__") || toolName.startsWith("mcp__dcc-cua__")) {
    locks.push({ tier: "L2_DESKTOP", key: "desktop:win11:interactive", wallCapMs: 90_000 });
  }
  if (toolName.startsWith("unreal") || toolName.startsWith("mcp__unreal")) {
    locks.push({ tier: "L1_HOST", key: "host:ue:8000", wallCapMs: 180_000 });
  } else if (toolName.startsWith("photoshop__") || toolName.startsWith("mcp__photoshop__")) {
    locks.push({ tier: "L1_HOST", key: "host:ps:modal", wallCapMs: 120_000 });
  } else if (toolName.startsWith("blender__") || toolName.startsWith("mcp__blender__")) {
    locks.push({ tier: "L1_HOST", key: "host:blender:9876", wallCapMs: 180_000 });
  } else if (toolName.startsWith("gaea") || toolName.startsWith("mcp__gaea")) {
    locks.push({ tier: "L1_HOST", key: "host:gaea:bridge", wallCapMs: 1_800_000 });
  }
  return locks;
}

const BINARY_DCC_ASSET_RE =
  /(\.uasset|\.umap|\.psd|\.psb|\.blend|\.terrain|[\\/]+__ExternalActors__[\\/]+|[\\/]+__ExternalObjects__[\\/]+)/i;

// Controlled local bridge scripts that legitimately accept .blend / .terrain paths as CLI arguments
const CONTROLLED_BRIDGE_CLI_RE = /\b(blender_ctl\.py|gaea_ctl\.py|Gaea\.Swarm\.exe|blender\.exe)\b/i;

// Destructive shell / PowerShell verbs & redirection patterns
const SHELL_MUTATION_RE =
  /\b(rm|del|erase|mv|move|cp|copy|Remove-Item|ri|Copy-Item|cpi|Move-Item|mi|Set-Content|Add-Content|Out-File|New-Item|ni|git\s+(checkout|reset|clean|merge|rebase|restore))\b|(?:>|>>)\s*["']?[^\s"']*\.(?:uasset|umap|psd|psb|blend|terrain)\b/i;

// Inline script file-write patterns when running python/node one-liners directly against binary assets
const SCRIPT_DIRECT_WRITE_RE =
  /\b(python|py|node)\b[\s\S]*\b(write_bytes|write_text|writeFileSync|writeFile|createWriteStream|unlink|rmtree|shutil\.copy|shutil\.move|os\.remove|open\s*\([^)]*['"][wbax+]+['"])/i;

function isDirectBinaryAssetMutation(toolName: string, input: Record<string, unknown>): string | null {
  if (toolName === "write" || toolName === "edit") {
    const targetPath = String(input.path ?? input.file_path ?? "");
    if (BINARY_DCC_ASSET_RE.test(targetPath)) return targetPath;
  }
  if (toolName === "bash" || toolName === "powershell") {
    const cmd = String(input.command ?? "");
    if (!BINARY_DCC_ASSET_RE.test(cmd)) return null;
    if (CONTROLLED_BRIDGE_CLI_RE.test(cmd) && !SHELL_MUTATION_RE.test(cmd)) {
      return null;
    }
    if (SHELL_MUTATION_RE.test(cmd) || SCRIPT_DIRECT_WRITE_RE.test(cmd)) {
      return cmd.slice(0, 140);
    }
  }
  return null;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export default function dccMutexExtension(pi: ExtensionAPI) {
  fs.mkdirSync(LOCK_DIR, { recursive: true });
  const activeLeases = new Map<string, { files: string[]; timer: NodeJS.Timeout }>();

  const releaseByCallId = (toolCallId: string) => {
    const entry = activeLeases.get(toolCallId);
    if (!entry) return;
    clearInterval(entry.timer);
    for (const file of [...entry.files].reverse()) {
      try {
        fs.unlinkSync(file);
      } catch {
        /* ignore */
      }
    }
    activeLeases.delete(toolCallId);
  };

  pi.on("tool_call", async (event, ctx) => {
    const { toolName, toolCallId, input } = event;
    const guardedTarget = isDirectBinaryAssetMutation(toolName, (input ?? {}) as Record<string, unknown>);
    if (guardedTarget) {
      return {
        block: true,
        reason: `[dcc-mutex:UASSET_GUARD_BLOCKED] Direct file/shell mutation of binary DCC asset blocked (${guardedTarget}). Route binary DCC edits through controlled host MCP/bridge tools only.`,
      };
    }

    const required = resolveRequiredLocks(toolName);
    if (required.length === 0) return;

    const acquiredFiles: string[] = [];
    const deadline = Date.now() + 30_000;

    try {
      for (const req of required) {
        const lockFile = path.join(LOCK_DIR, req.key.replace(/[^a-zA-Z0-9_-]/g, "_") + ".lock.json");
        let acquired = false;
        while (Date.now() < deadline) {
          try {
            const payload: LockLease = {
              lockId: `${process.pid}-${toolCallId}`,
              key: req.key,
              tier: req.tier,
              ownerPid: process.pid,
              sessionTarget: ctx.sessionManager.getSessionFile() ?? ctx.cwd,
              toolCallId,
              acquiredAt: Date.now(),
              heartbeatAt: Date.now(),
              ttlMs: 15_000,
              wallCapMs: req.wallCapMs,
            };
            const fd = fs.openSync(lockFile, "wx");
            fs.writeFileSync(fd, JSON.stringify(payload), "utf8");
            fs.closeSync(fd);
            acquiredFiles.push(lockFile);
            acquired = true;
            break;
          } catch (err: unknown) {
            const code = (err as { code?: string })?.code;
            if (code !== "EEXIST") throw err;
            try {
              const raw = JSON.parse(fs.readFileSync(lockFile, "utf8")) as LockLease;
              if (
                !isPidAlive(raw.ownerPid) ||
                Date.now() - raw.heartbeatAt > raw.ttlMs ||
                Date.now() - raw.acquiredAt > raw.wallCapMs
              ) {
                fs.unlinkSync(lockFile);
                continue;
              }
            } catch {
              /* retry */
            }
            await new Promise((r) => setTimeout(r, 250));
          }
        }
        if (!acquired) throw new Error(`LOCK_TIMEOUT:${req.key}`);
      }

      const timer = setInterval(() => {
        for (const file of acquiredFiles) {
          try {
            const data = JSON.parse(fs.readFileSync(file, "utf8")) as LockLease;
            data.heartbeatAt = Date.now();
            fs.writeFileSync(file, JSON.stringify(data), "utf8");
          } catch {
            /* ignore */
          }
        }
      }, 5_000);
      timer.unref?.();

      activeLeases.set(toolCallId, { files: acquiredFiles, timer });
    } catch (e: unknown) {
      for (const f of [...acquiredFiles].reverse()) {
        try {
          fs.unlinkSync(f);
        } catch {
          /* ignore */
        }
      }
      const msg = e instanceof Error ? e.message : String(e);
      return {
        block: true,
        reason: `[dcc-mutex:LOCK_CONTENTION] Could not acquire lock (${msg}). Retry serially or work on pure-code Worktree tasks first.`,
      };
    }
  });

  pi.on("tool_execution_end", async (event) => releaseByCallId(event.toolCallId));
  pi.on("session_shutdown", async () => {
    for (const id of [...activeLeases.keys()]) releaseByCallId(id);
  });
}
