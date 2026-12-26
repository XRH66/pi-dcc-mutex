// Decides whether a tool call would directly change a binary DCC asset (.uasset, .blend, .psd ...).
// It reads the command the way a shell does: which program runs, which words are its targets, where output is
// redirected. Merely mentioning an asset (listing, searching, a commit message) is fine.
// Best effort: a file name built at run time, or a script file that writes assets itself, cannot be recognised.

const EXT = "uasset|umap|psd|psb|blend|terrain";
const EXTERNAL_DIR = "[\\\\/]__External(?:Actors|Objects)__(?:[\\\\/]|$)";
/** An asset name anywhere in a text; `.psd1` and `sc.pl.umap(` are not assets. */
const ASSET = new RegExp(`\\.(?:${EXT})(?![\\w(])|${EXTERNAL_DIR}`, "i");
/** A path that Windows would open as an asset (it ignores trailing dots and spaces, and `:stream` suffixes). */
const ASSET_PATH = new RegExp(`\\.(?:${EXT})(?:[.\\s]*|::?[^\\\\/]*)$|${EXTERNAL_DIR}`, "i");

/** Every path argument is changed, created or removed. */
const TARGET_VERBS = new Set([
  "rm", "del", "erase", "rd", "rmdir", "unlink", "shred", "truncate", "touch", "mv", "move", "ren", "rename", "cp", "copy", "install", "rsync", "xcopy", "robocopy",
  "remove-item", "ri", "move-item", "mi", "copy-item", "cpi", "rename-item", "rni", "new-item", "ni", "clear-content", "clc",
]);
/** Only the named output file is changed; whatever is piped in or given as a value is content. */
const SINK_VERBS = new Set(["set-content", "sc", "add-content", "ac", "out-file", "tee-object", "export-csv", "export-clixml"]);
const GIT_CHANGES = new Set(["checkout", "restore", "reset", "clean", "rm", "mv", "merge", "rebase", "apply", "stash"]);
const SHELLS = new Set(["bash", "sh", "zsh", "pwsh", "powershell", "cmd", "eval", "invoke-expression", "iex", "wsl"]);
/** Words that may stand in front of the program that really runs. */
const PREFIXES = new Set(["&", ".", "!", "do", "then", "else", "if", "elif", "while", "try", "finally", "sudo", "command", "time", "nohup", "env", "exec", "start", "start-process", "builtin"]);

const SCRIPT_HOST = /\b(?:python[\d.]*|py|node|bun|deno|ruby|perl)(?:\.exe)?\b|\[(?:system\.)?io\./i;
const SCRIPT_WRITE = new RegExp([
  String.raw`\b(?:write_bytes|write_text|writeFile(?:Sync)?|appendFile(?:Sync)?|createWriteStream|copyFile(?:Sync)?|rename(?:Sync)?|unlink(?:Sync)?|rm(?:Sync|tree|dir)?|truncate(?:Sync)?|touch)\s*\(`,
  String.raw`\bos\.(?:remove|replace)\s*\(`,
  String.raw`\bshutil\.(?:copy\w*|move)\s*\(`,
  String.raw`\bPath\([^)]*\)\.replace\s*\(`,
  String.raw`\bopen(?:Sync)?\s*\([^)]*,\s*(?:mode\s*=\s*)?['"][rbt]*[wax+][^'"]*['"]`,
  String.raw`\.open\s*\(\s*(?:mode\s*=\s*)?['"][rbt]*[wax+][^'"]*['"]`,
  String.raw`\bIO\.File\]::(?:Write|Append|Delete|Move|Copy|Create|Replace|OpenWrite)`,
  String.raw`\bIO\.File(?:Stream)?\](?:::(?:Open|new)).*(?:Write|Create|Append|Truncate)`,
].join("|"), "i");
/** Bridges that legitimately run code against assets. */
const BRIDGE = /\b(?:blender_ctl\.py|gaea_ctl\.py|Gaea\.Swarm\.exe|blender\.exe)/i;
/** One call of an Oxherd connector script with its arguments: the code in them runs inside the software, not on the file. Ends at the line break: the next line is another command. */
const CONNECTOR_CALL = /\bnode(?:\.exe)?["']?(?:[ \t]|[\\`]\r?\n)+(?:"[^"]*|'[^']*|\S*)connectors[\\/][a-z0-9-]+[\\/]ctl\.mjs["']?(?:(?:[ \t]|[\\`]\r?\n)+(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s;&|<>"']+))*/gi;
const READS = /\bopen\s*\(|\.read|readFile|\bget-content\b|\bcat\b|\bstat\b|\blen\s*\(/i;

interface Stage {
  words: string[];
  redirects: string[];
  /** Code inside (…), $(…), `…` or a script block { … }. */
  inner: string[];
}

/** Reads up to the matching closer; quotes inside are respected. Returns the index of the closer. */
function closerOf(text: string, start: number, open: string, close: string): number {
  let depth = 0;
  let quote = "";
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === "'" || ch === '"') quote = ch;
    else if (ch === open) depth += 1;
    else if (ch === close && (depth -= 1) === 0) return i;
  }
  return text.length;
}

/** Splits a command into statements, each a list of piped stages. */
function parse(text: string): Stage[][] {
  const statements: Stage[][] = [];
  let stages: Stage[] = [];
  let stage: Stage = { words: [], redirects: [], inner: [] };
  let word: string | null = null;
  let redirect = false;
  const endWord = () => {
    if (word === null) return;
    (redirect ? stage.redirects : stage.words).push(word);
    redirect = false;
    word = null;
  };
  const endStage = () => {
    endWord();
    if (stage.words.length + stage.redirects.length + stage.inner.length > 0) stages.push(stage);
    stage = { words: [], redirects: [], inner: [] };
  };
  const endStatement = () => {
    endStage();
    if (stages.length > 0) statements.push(stages);
    stages = [];
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === "@" && (next === "'" || next === '"')) {
      const end = text.indexOf(`\n${next}@`, i);
      word = (word ?? "") + text.slice(i + 2, end < 0 ? text.length : end);
      i = end < 0 ? text.length : end + 2;
    } else if (ch === "'" || ch === '"') {
      let end = i + 1;
      while (end < text.length && text[end] !== ch) end += ch === '"' && (text[end] === "\\" || text[end] === "`") && text[end + 1] === ch ? 2 : 1;
      word = (word ?? "") + text.slice(i + 1, end);
      i = end;
    } else if ((ch === "\\" || ch === "`" || ch === "^") && (next === "\n" || next === "\r")) {
      i += next === "\r" ? 2 : 1;
    } else if (ch === "`" && text.indexOf("`", i + 1) > 0) {
      const end = text.indexOf("`", i + 1);
      stage.inner.push(text.slice(i + 1, end));
      word = (word ?? "") + text.slice(i + 1, end);
      i = end;
    } else if (ch === "(" || (ch === "{" && !/^\{[^\s{}]*,[^\s{}]*\}/.test(text.slice(i)) && text[i - 1] !== "$")) {
      const end = closerOf(text, i, ch, ch === "(" ? ")" : "}");
      const inner = text.slice(i + 1, end);
      stage.inner.push(inner);
      // `rm $(ls *.blend)` targets what the inner command names.
      if (ch === "(") word = `${word ?? ""}(${inner})`;
      else endWord();
      i = end;
    } else if (ch === "#" && word === null) {
      const end = text.indexOf("\n", i);
      i = end < 0 ? text.length : end - 1;
    } else if (ch === ">") {
      if (word !== null && /^[\d*&]$/.test(word)) word = null;
      endWord();
      while (text[i + 1] === ">" || text[i + 1] === "|") i += 1;
      if (text[i + 1] === "&") i += 1;
      redirect = true;
    } else if (ch === "|" && next !== "|") endStage();
    else if (ch === ";" || ch === "\n" || ch === "|" || (ch === "&" && (next === "&" || stage.words.length > 0 || word !== null))) endStatement();
    else if (/\s/.test(ch)) endWord();
    else word = (word ?? "") + ch;
  }
  endStatement();
  return statements;
}

/** Heredoc bodies are data unless they feed a shell; interpreters are checked as scripts separately. */
function dropHeredocs(text: string): string {
  return text.replace(/^(.*)<<-?\s*(['"]?)(\w+)\2(.*)\r?\n([\s\S]*?)^\s*\3\s*$/gm, (_all, head: string, _quote, _tag, tail: string, body: string) =>
    /\b(?:bash|sh|zsh)\s*(?:-\w*\s*)*$/.test(head) ? `${head}${tail}\n${body}` : `${head}${tail}\n`);
}

/** Variables that hold an asset path: `f=a.blend`, `for f in *.blend`, `foreach ($f in ls *.blend)`. */
function assetVariables(text: string): string[] {
  const names: string[] = [];
  for (const match of text.matchAll(/([A-Za-z_]\w*)\s*(?:=(?!=)|\s+in\s)\s*([^;\n]*)/g)) {
    if (ASSET.test(match[2]) && !READS.test(match[2])) names.push(match[1]);
  }
  return names;
}

function programOf(words: string[]): { name: string; args: string[] } {
  let i = 0;
  while (i < words.length && (PREFIXES.has(words[i].toLowerCase()) || /^\$?\w+=/.test(words[i]))) i += 1;
  const name = (words[i] ?? "").split(/[\\/]/).at(-1)!.toLowerCase().replace(/\.(?:exe|cmd|bat)$/, "");
  return { name, args: words.slice(i + 1) };
}

/** The file a content-writing cmdlet writes to. */
function sinkTarget(args: string[]): string {
  const flag = args.findIndex((arg) => /^-(?:literal|file)?path$/i.test(arg));
  if (flag >= 0) return args[flag + 1] ?? "";
  for (let i = 0; i < args.length; i += 1) {
    if (/^-(?:append|force|noclobber|nonewline|passthru|notypeinformation)$/i.test(args[i])) continue;
    if (args[i].startsWith("-")) i += 1;
    else return args[i];
  }
  return "";
}

function changesAsset(text: string, variables: string[], pipedAsset: boolean, depth = 0): boolean {
  if (depth > 4) return false;
  const held = variables.length > 0 ? new RegExp(`\\$\\{?(?:${variables.join("|")})\\b|%(?:${variables.join("|")})%`) : null;
  const isAsset = (word: string, piped: boolean) => ASSET.test(word) || ASSET_PATH.test(word) || (held?.test(word) ?? false) || (piped && /\$(?:_|PSItem)\b/i.test(word));
  for (const stages of parse(text)) {
    let piped = pipedAsset;
    for (const { words, redirects, inner } of stages) {
      if (redirects.some((target) => isAsset(target, piped))) return true;
      let { name, args } = programOf(words);
      if (name === "xargs") {
        ({ name, args } = programOf(args.filter((arg, i) => !arg.startsWith("-") && !/^-[IiLnPd]$/.test(args[i - 1] ?? ""))));
        if (piped) args = [...args, "$_"];
      }
      const hit = args.some((arg) => isAsset(arg, piped));
      if (TARGET_VERBS.has(name)) {
        const value = args.findIndex((arg) => /^-value$/i.test(arg));
        const targets = value >= 0 ? args.filter((_arg, i) => i !== value + 1) : args;
        if (targets.some((arg) => isAsset(arg, piped))) return true;
        // PowerShell passes piped files as targets; bash's rm ignores its input.
        if (piped && name.includes("-") || (piped && args.every((arg) => arg.startsWith("-")))) return true;
      }
      if (SINK_VERBS.has(name) && isAsset(sinkTarget(args), piped)) return true;
      if (name === "tee" && hit) return true;
      if (name === "dd" && args.some((arg) => /^of=/i.test(arg) && isAsset(arg, piped))) return true;
      if ((name === "sed" || name === "perl") && hit && args.some((arg) => /^(?:-[a-zA-Z]*i|--in-place)/.test(arg))) return true;
      if (name === "git" && hit && GIT_CHANGES.has(args.find((arg, i) => !arg.startsWith("-") && args[i - 1] !== "-C") ?? "")) return true;
      if (name === "find" && hit && args.some((arg, i) => arg === "-delete" || (/^-(?:exec|execdir|ok)$/.test(arg) && TARGET_VERBS.has(programOf(args.slice(i + 1)).name)))) return true;
      if (SHELLS.has(name)) {
        const script = args.filter((arg) => !/^(?:-\w+|\/[a-z])$/i.test(arg)).join(" ");
        if (changesAsset(script, [...variables, ...assetVariables(script)], piped, depth + 1)) return true;
      }
      if (inner.some((code) => changesAsset(code, variables, piped, depth + 1))) return true;
      if ([...words, ...inner].some((word) => isAsset(word, piped))) piped = true;
    }
  }
  return false;
}

/** Inline Python, Node or .NET code: a write call in the same statement as an asset path (or a variable holding one). */
function scriptChangesAsset(command: string, variables: string[]): boolean {
  const text = command.replace(CONNECTOR_CALL, " ");
  if (!SCRIPT_HOST.test(text) || BRIDGE.test(text)) return false;
  const held = variables.length > 0 ? new RegExp(`\\b(?:${variables.join("|")})\\b`) : null;
  return text.split(/[;\n]/).some((line) => SCRIPT_WRITE.test(line) && (ASSET.test(line) || (held?.test(line) ?? false)));
}

export function commandChangesAsset(command: string): boolean {
  const mentions = ASSET.test(command) || ASSET_PATH.test(command);
  if (!mentions) return false;
  const variables = assetVariables(command);
  return scriptChangesAsset(command, variables) || changesAsset(dropHeredocs(command), variables, false);
}

const COMMAND_TOOLS = new Set(["bash", "powershell", "bg_run"]);

/** The path or command that would change an asset directly, or null. */
export function findAssetChange(toolName: string, input: Record<string, unknown>): string | null {
  if (toolName === "write" || toolName === "edit") {
    const target = String(input.path ?? input.file_path ?? "");
    return ASSET_PATH.test(target) ? target : null;
  }
  const commands: string[] = [];
  if (COMMAND_TOOLS.has(toolName)) commands.push(String(input.command ?? ""));
  // Task lists carry commands that run later, outside any tool call.
  if (Array.isArray(input.tasks)) {
    for (const task of input.tasks) if (typeof task?.verifyCmd === "string") commands.push(task.verifyCmd);
  }
  return commands.find(commandChangesAsset)?.slice(0, 140) ?? null;
}
