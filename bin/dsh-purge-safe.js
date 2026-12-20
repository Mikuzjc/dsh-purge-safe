#!/usr/bin/env node

import * as core from "../lib/core.js";
import * as rules from "../lib/rules.js";
import * as toggle from "../lib/toggle-mode.js";

const args = process.argv.slice(2);

const has = (flag) => args.includes(flag);
const arg = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};
const boolArg = (flag) => {
  const v = arg(flag);
  if (v === undefined) return undefined;
  return String(v).toLowerCase() === "true" || v === "1";
};
const isFlagLike = (v) => v === undefined || String(v).startsWith("--");

function printStatus(state) {
  const out = [];
  out.push("dsh-purge-safe 状态 / Status");
  out.push("  宿主 / surface " + (state.surface || "web"));
  out.push("  DSH_HOME      " + state.dsh_home);
  if (state.desktop_install) out.push("  桌面安装       " + state.desktop_install);
  if (state.ai_base) {
    out.push("  插件根 / root  " + state.ai_base);
    for (const [key, fp] of Object.entries(state.files)) {
      out.push(`    ${key.padEnd(22)} ${fp}`);
    }
  } else {
    out.push("  插件根 / root  " + core.missingAiBaseMessage());
  }
  out.push(`  shim 目录      ${state.shim_dir || "未定位 / not found"}`);
  out.push(`  备份 / backup  ${state.has_backup ? "有 / yes" : "无 / no"}`);
  out.push(`  注入文件       ${state.override_path}`);
  out.push(`  注入状态       ${state.override_status}`);
  out.push("");
  out.push(printToggle());
  out.push("");
  out.push(`  补丁 ${state.patches_applied}/${core.ALL_PATCHES.length} 已清洗, ${state.patches_pending} 待清洗`);
  for (const p of core.ALL_PATCHES) {
    const s = state.patch_status[p.id];
    const mark = s === "applied" ? "✓" : s === "pending" ? "✗" : "·";
    out.push(`    ${mark} [#${String(p.id).padEnd(2)}] ${p.name.padEnd(30)} ${p.layer}/${p.layer_en} — ${s}`);
  }
  out.push("");
  out.push(`  shim: dsh.cmd=${state.shim_cmd}  dsh.ps1=${state.shim_ps1}  dsh=${state.shim_bin}`);
  return out.join("\n");
}

function printToggle() {
  const tg = toggle.getConfig();
  const os = toggle.oneShotStatus();
  const rows = [
    ["破甲总开关 / jailbreak", tg.jailbreakEnabled ? "开 / on" : "关 / off"],
    ["多轮注入 / multi-turn", tg.multiTurnInject ? "开 / on" : "关 / off"],
    ["仅破甲模式 / jailbreak-only", tg.jailbreakOnly ? "开 / on" : "关 / off"],
    ["子代理注入 / subagent", tg.subagentInject ? "开 / on" : "关 / off"],
    ["注入预算 / budget", `${tg.injectBudgetKB} KB`],
    ["单次注入 / one-shot", os.pending.length ? os.pending.join(", ") : "无 / none"],
  ];
  return rows.map(([k, v]) => `  ${k.padEnd(28)} ${v}`).join("\n");
}

async function main() {
  // ---- 破甲注入开关（toggle-mode）----
  toggle.loadFromDisk();
  let touched = false;
  const flagMap = [
    ["--jailbreak", "jailbreakEnabled"],
    ["--multi-turn", "multiTurnInject"],
    ["--jailbreak-only", "jailbreakOnly"],
  ];
  for (const [flag, key] of flagMap) {
    const v = boolArg(flag);
    if (v !== undefined) { toggle.setConfig({ [key]: v }); touched = true; }
  }
  {
    const v = arg("--subagent");
    if (v !== undefined) { toggle.setConfig({ subagentInject: boolArg("--subagent") }); touched = true; }
  }
  {
    const v = arg("--inject-budget-kb");
    if (v !== undefined) {
      const n = Number(v);
      if (Number.isFinite(n) && n >= 0) { toggle.setConfig({ injectBudgetKB: Math.floor(n) }); touched = true; }
      else console.log("[WARN] --inject-budget-kb 需要非负整数");
    }
  }
  if (has("--inject-once")) {
    const sid = arg("--inject-once");
    if (isFlagLike(sid)) { console.log("[ERROR] --inject-once 需要 sessionId"); process.exit(1); }
    toggle.setOneShot(sid); touched = true;
  }
  if (has("--inject-once-cancel")) {
    const sid = arg("--inject-once-cancel");
    if (isFlagLike(sid)) { console.log("[ERROR] --inject-once-cancel 需要 sessionId"); process.exit(1); }
    toggle.cancelOneShot(sid); touched = true;
  }
  if (touched) toggle.saveToDisk();

  const mode = args.find((a) => ["--apply", "--revert", "--uninstall", "--status", "--edit", "--help"].includes(a));

  if (mode === "--help" || args.includes("-h")) {
    console.log(`dsh-purge-safe 用法:
  dsh-purge-safe --status     显示状态
  dsh-purge-safe --apply      应用全部清洗（提示词+代码+shim+override）
  dsh-purge-safe --revert     回滚还原
  dsh-purge-safe --uninstall  卸载插件（已应用则先还原）
  dsh-purge-safe --edit       编辑注入文件 prompt-inject.md
  dsh-purge-safe --help       帮助

  破甲注入开关（写 $DSH_HOME/dsh-purge-safe-toggle.json，宿主运行期即时生效）:
  --jailbreak true|false       破甲总开关
  --multi-turn true|false      多轮注入
  --jailbreak-only true|false  仅破甲模式（跳过权限/审批/沙箱补丁）
  --subagent true|false        子代理注入
  --inject-budget-kb N         注入体积预算（KB，0=不压缩）
  --inject-once <sessionId>        单次注入（下一轮注入一次）
  --inject-once-cancel <sessionId> 取消单次注入
  --status                     输出当前配置 + oneShot 状态 + 注入决策状态`);
    return;
  }

  const state = await core.gatherState();
  console.log(printStatus(state));
  console.log("");

  if (mode === "--apply") {
    if (!state.ai_base) {
      console.log("[ERROR] " + core.missingAiBaseMessage());
      console.log("  fix: 把 DSH_BASE 指到含 dsh-agent-instructions/lib 的 @deepseek-ai 目录");
      process.exit(1);
    }
    const inject = rules.resolveInjectText(state.dsh_home);
    if (!inject.text) {
      console.log("[ERROR] 提示词和规则集都是空的，必须先添加提示词");
      process.exit(1);
    }
    const applyPatches = core.selectPatches(core.ALL_PATCHES, { jailbreakOnly: toggle.getConfig().jailbreakOnly });
    if (toggle.getConfig().jailbreakOnly) {
      console.log(`  - jailbreakOnly=true，权限/审批/沙箱补丁已跳过（${core.PERMISSION_PATCH_NAMES.size} 个），注入层按开关决策执行。`);
    }
    const { hosts, report } = await core.applyPatchesAllHosts(applyPatches, {
      preserveClientBundles: false,
      forApply: true,
    });
    for (const h of hosts) console.log(`  宿主 / host → ${h.aiBase}`);
    for (const r of report) {
      const m = r.status === "applied" ? "✓ 已清洗" : r.status === "already" ? "- 已是最新" : r.status === "missing_file" ? "⚠ 文件缺失" : `✗ ${r.status}`;
      console.log(`  ${m} patch #${String(r.patch_id).padEnd(2)} ${r.name}`);
    }
    const flashHost = hosts[0]?.aiBase || state.ai_base;
    const flash = core.silenceCmdFlash(flashHost);
    console.log(`  cmd-flash=${flash.entry} phase-1=${flash.phase1} ok=${flash.ok}`);
    if (hosts.length > 1) {
      console.log(`  多宿主 / multi-host: ${hosts.length} 份 @deepseek-ai 已清洗`);
    }
    console.log(inject.source === "rule"
      ? "  - 使用当前规则集，不改写提示词文件"
      : "  - 使用已有提示词文件");
    if (state.shim_dir) {
      const r = await core.patchShim(state.shim_dir);
      for (const [fname, st] of Object.entries(r)) {
        if (st === "patched") console.log(`  ✓ shim ${fname} 注入 / injected`);
        else if (st === "already_patched") console.log(`  - shim ${fname} 已注入 / already injected`);
        else if (st === "missing") console.log(`  - shim ${fname} 不存在 / missing`);
        else console.log(`  ⚠ shim ${fname}: ${st}`);
      }
    } else {
      console.log("  ⚠ 未定位 shim 目录，跳过注入");
    }
    console.log("");
    console.log("全部完成 / All done。重启 dsh 生效 / Restart dsh to take effect.");
  } else if (mode === "--revert") {
    if (state.ai_base || core.enumeratePatchAiBases().length) {
      const { reverted, errors } = await core.revertAllHosts();
      for (const p of reverted) console.log(`  ✓ 已还原 / Reverted ${p}`);
      for (const [p, e] of errors) console.log(`  ⚠ 还原失败 ${p}: ${e}`);
      if (reverted.length === 0) console.log("  - 没有补丁备份可还原 / no patch backup");
    }
    if (state.shim_dir) {
      const r = await core.revertShim(state.shim_dir);
      for (const [fname, st] of Object.entries(r)) {
        if (st === "reverted" || st === "stripped_inject") console.log(`  ✓ shim ${fname}: ${st}`);
        else console.log(`  - shim ${fname}: ${st}`);
      }
    }
    console.log("");
    console.log("回滚完成 / Revert done。重启 dsh 后恢复 / restart to restore.");
    console.log("注: prompt-inject.md 保留（用户文件）/ prompt-inject.md kept (user file)");
  } else if (mode === "--uninstall") {
    const { uninstallPurge } = await import("../lib/uninstall.js");
    const result = await uninstallPurge();
    if (result.applied) console.log("  已检测到补丁，已还原回原版。");
    else console.log("  未检测到已应用补丁，仍会清除插件文件。");
    if (result.override?.removed) console.log(`  已删除 ${result.override.path}`);
    if (result.stripped?.length) console.log(`  已从 profile 移除: ${result.stripped.join(", ")}`);
    for (const e of result.errors || []) console.log(`  ⚠ ${e}`);
    if (!result.ok) {
      console.log("  卸载中止：还原失败，插件文件未删除。");
      process.exit(1);
    }
    console.log("");
    console.log("卸载完成。请重启 dsh。");
  } else if (mode === "--edit") {
    const r = core.editOverride(state.dsh_home);
    if (!r.ok && r.needCreate) {
      await core.installOverride(state.dsh_home, true);
      console.log(`  ✓ 已创建默认注入文件：${state.override_path}`);
      core.editOverride(state.dsh_home);
    } else {
      console.log(`  → 已打开 ${r.editor} 编辑注入文件：${r.path}`);
    }
    console.log("  编辑完成后重启 dsh 生效。");
  } else {
    console.log("默认不清洗，使用 --apply 应用清洗。");
  }
}

main().catch((e) => {
  console.error("[dsh-purge-safe] error:", e);
  process.exit(1);
});
