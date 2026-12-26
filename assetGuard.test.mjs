// 二进制资产保护：该拦的写法和不该拦的写法。运行：node --test assetGuard.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { commandChangesAsset, findAssetChange } from "./assetGuard.ts";

const CTL = 'node "C:/Program Files/Oxherd/connectors/photoshop/ctl.mjs"';
const BLOCKED = [
  `${CTL} layers; rm a.psd`,
  `${CTL} status\nnode -e "fs.unlinkSync('a.psd')"`,
  `node -e "require('fs').writeFileSync('a.psd','')"; ${CTL} status`,
  "rm scene.blend",
  'rm -f "my files/scene.blend"',
  "/bin/rm ./a.uasset",
  "cd art && rm -rf *.psd",
  "mv a.umap b.umap",
  "cp backup.bin scene.blend",
  "echo x > scene.blend",
  "cat new.bin >> 'art/scene.psb'",
  "cat new.bin | tee scene.blend",
  "dd if=/dev/zero of=scene.blend",
  "sed -i 's/a/b/' map.umap",
  "truncate -s 0 a.terrain",
  "git checkout -- Content/Hero.uasset",
  "git -C game restore Content/Hero.uasset",
  "find . -name '*.blend' -delete",
  "find . -name '*.blend' -exec rm {} \\;",
  "ls *.blend | xargs rm",
  "for f in *.blend; do rm \"$f\"; done",
  "F=scene.blend; rm $F",
  "rm $(ls *.blend)",
  "if [ -f a.blend ]; then rm a.blend; fi",
  "bash -c 'rm a.blend'",
  "bash <<'EOF'\nrm a.blend\nEOF",
  "rm Content/__ExternalActors__/x/y.bin",
  "Remove-Item -Path 'C:\\art\\scene.blend' -Force",
  "Get-ChildItem *.blend | Remove-Item",
  "Get-ChildItem *.blend | ForEach-Object { Remove-Item $_.FullName }",
  "Get-ChildItem | Where-Object { $_.Name -match '\\.blend$' } | Remove-Item",
  "foreach ($f in Get-ChildItem *.psd) { del $f }",
  "$p = 'a.blend'; Set-Content -Path $p -Value 'x'",
  "'x' | Out-File a.blend",
  "powershell -Command \"Remove-Item a.blend\"",
  "cmd /c del a.blend",
  "[IO.File]::WriteAllText('a.blend', 'x')",
  "[System.IO.File]::Delete(\"a.umap\")",
  "node -e \"require('fs').appendFileSync('a.blend','x')\"",
  "node -e \"const p='a.blend'; fs.rmSync(p)\"",
  "python -c \"from pathlib import Path; Path('a.blend').rename('b.blend')\"",
  "python -c \"open('a.blend','wb').write(b'')\"",
  "python3 - <<'PY'\nimport os\np = 'sc' + '.blend'\nos.remove(p)\nPY",
  "blender_ctl.py save a.blend; rm a.blend",
];
const ALLOWED = [
  `${CTL} eval \\\n  "var f = new File('a.psd'); f.open('w')"`,
  `${CTL} eval "var f = new File('a.txt'); f.open('w'); savePsdCopy(app.activeDocument, 'a.psd')"`,
  `cat > edit.jsx <<'EOF'\nvar f = new File('a.psd'); f.open('w');\nEOF\n${CTL} script edit.jsx`,
  "Import-PowerShellDataFile build.psd1; Remove-Item tmp.txt",
  "Copy-Item module.psd1 out/module.psd1",
  "python -c \"import scanpy as sc; sc.pl.umap(d); open('out.txt','w')\"",
  "echo 'do not rm scene.blend'",
  "echo scene.blend > list.txt",
  "rm tmp.txt; ls *.blend",
  "rm tmp.txt && git add scene.blend",
  "ls -la *.blend | tee list.txt",
  "Get-ChildItem *.blend | Select-Object Name | Out-File list.txt",
  "Set-Content notes.md -Value 'open scene.blend first'",
  "git commit -m 'rm old.blend and mv new.blend'",
  "git log -- Content/Hero.uasset | head",
  "dd if=scene.blend of=head.bin bs=1 count=12",
  "sed 's/x/y/' list-of.blend.txt > out.txt",
  "find . -name '*.blend' -size +10M",
  "cat > notes.md <<'EOF'\nrm scene.blend\nEOF",
  "python -c \"d=open('a.blend','rb').read(); open('o.json','w').write(str(len(d)))\"",
  "python blender_ctl.py save scene.blend",
  "blender.exe -b scene.blend --python render.py > log.txt 2>&1",
  "sha256sum scene.blend # rm scene.blend",
  "ls scene.blend1; rm scene.blend1",
];

for (const command of BLOCKED) test(`拦下：${command.replaceAll("\n", "⏎")}`, () => assert.equal(commandChangesAsset(command), true));
for (const command of ALLOWED) test(`放行：${command.replaceAll("\n", "⏎")}`, () => assert.equal(commandChangesAsset(command), false));

test("文件工具按路径判断，后台命令和收尾校验命令同样检查", () => {
  assert.ok(findAssetChange("write", { path: "art/scene.blend" }));
  assert.ok(findAssetChange("edit", { path: "scene.blend. " }));
  assert.ok(findAssetChange("write", { path: "a.blend::$DATA" }));
  assert.equal(findAssetChange("write", { path: "build.psd1" }), null);
  assert.equal(findAssetChange("read", { path: "scene.blend" }), null);
  assert.ok(findAssetChange("bg_run", { command: "rm a.blend" }));
  assert.ok(findAssetChange("orch_sync_tasks", { tasks: [{ id: "1", verifyCmd: "Remove-Item a.blend" }] }));
  assert.equal(findAssetChange("orch_sync_tasks", { tasks: [{ id: "1", title: "删除 a.blend" }] }), null);
  assert.equal(findAssetChange("bash", {}), null);
});

test("很长或没收尾的命令也很快有结果", () => {
  const started = Date.now();
  commandChangesAsset(`${"echo a.blend | cat; ".repeat(5000)}rm "`);
  commandChangesAsset(`${"$(".repeat(3000)} a.blend`);
  commandChangesAsset(`python -c "${"open(".repeat(5000)}a.blend`);
  commandChangesAsset(`${CTL} ${'"x'.repeat(5000)} a.psd`);
  commandChangesAsset(`${"node connectors/".repeat(5000)} a.psd`);
  assert.ok(Date.now() - started < 3000, `${Date.now() - started} ms`);
});
