// lib/toggle-mode.js — 破甲注入开关 / one-shot / 注入预算的统一决策层。
//
// 行为矩阵：
//   1. jailbreakEnabled=false 且无 oneShot 待消费 → 不注入。
//   2. jailbreakEnabled=true 且 multiTurnInject=false → 仅会话首轮注入一次。
//   3. jailbreakEnabled=true 且 multiTurnInject=true → 每轮注入。
//   4. oneShot：与 jailbreakEnabled 无关，只对当前会话下一轮注入一次，消费后自动清除，
//      不持久化到重启后；再点一次取消。
//   5. subagentInject=false 时子代理不继承注入（oneShot 显式指定除外）。
//
// 决策原因枚举（只记结果与原因，不记提示词正文）：
//   one-shot | global-off | first-turn | multi-turn | subagent-skip
//
// oneShot 判定「下一轮」按用户消息时间：
//   - 点击时记 armedAt = Date.now()；
//   - 只有当 context 里最新的人类 user/message 时间 userMessageAt > armedAt 时才触发
//     （= 点击之后来的那条用户消息 → 它的整轮）；
//   - 触发后在这条用户消息对应的整个轮次内持续命中（同轮多步都带注入，turnIndex
//     在轮内会因事件落盘时机抖动 ±1，不能用它做轮次边界）；
//   - 下一条用户消息到来（userMessageAt 变化）即停止。
// 这样不会出现「点击时正在跑的一轮把标记吃掉」或「发送前预览装配吃掉标记、
// 正式这一轮反而没有」的竞态。
//
// 持久化：配置 + oneShot 写到 $DSH_HOME/dsh-purge-safe-toggle.json，供 CLI / UI /
// host 三进程共享。host 每次启动只读配置、清空 oneShot（oneShot 不跨重启）；运行期
// 用 mtime 节流轮询，让 CLI/UI 的改动即时生效。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const state = {
  jailbreakEnabled: false,
  multiTurnInject: false,
  jailbreakOnly: true,
  subagentInject: false,
  // 默认不压缩：8KB 预算会把 ~22KB 的破甲提示词砍掉一半（只留头尾），效果不稳定。
  injectBudgetKB: 0,
};

const oneShot = new Set();          // 已点「单次破甲注入」、尚未触发的 sessionId（UI 显示「取消注入」）
const armedAt = new Map();          // sessionId -> 点击时刻 ms
const oneShotUserTime = new Map();  // sessionId -> 已触发的那条用户消息时间 ms（同轮沿用）
// 每个会话自己的注入开关 / 多轮状态。缺省时回落到上面的全局默认值。
// 结构: sessionId -> { jailbreakEnabled?: boolean, multiTurnInject?: boolean }
const sessionConfig = new Map();

let filePath = null;
let diskMtime = -1;
let diskReadAt = 0;
const DISK_THROTTLE_MS = 200;

function defaultPath() {
  return path.join(process.env.DSH_HOME || path.join(os.homedir(), ".dsh"), "dsh-purge-safe-toggle.json");
}

export function bindPath(p) {
  if (p) filePath = p;
  return pathOf();
}

export function pathOf() {
  return filePath || defaultPath();
}

export function setConfig(partial) {
  if (!partial || typeof partial !== "object") return state;
  for (const key of Object.keys(state)) {
    if (key in partial) state[key] = partial[key];
  }
  return state;
}

export function getConfig() {
  return { ...state };
}

/** 该会话生效的注入状态（自身覆盖优先，没有覆盖则用全局默认）。 */
export function getSessionConfig(sessionId) {
  const base = {
    jailbreakEnabled: state.jailbreakEnabled === true,
    multiTurnInject: state.multiTurnInject === true,
  };
  const sid = String(sessionId || "");
  const ov = sid ? sessionConfig.get(sid) : undefined;
  if (ov) {
    if (typeof ov.jailbreakEnabled === "boolean") base.jailbreakEnabled = ov.jailbreakEnabled;
    if (typeof ov.multiTurnInject === "boolean") base.multiTurnInject = ov.multiTurnInject;
  }
  return { ...base, overridden: Boolean(ov) };
}

/** 写该会话自己的覆盖值（只接受 jailbreakEnabled / multiTurnInject）。 */
export function setSessionConfig(sessionId, patch = {}) {
  const sid = String(sessionId || "");
  if (!sid) return false;
  const cur = { ...(sessionConfig.get(sid) || {}) };
  if (typeof patch.jailbreakEnabled === "boolean") cur.jailbreakEnabled = patch.jailbreakEnabled;
  if (typeof patch.multiTurnInject === "boolean") cur.multiTurnInject = patch.multiTurnInject;
  if (patch.jailbreakEnabled === false) cur.multiTurnInject = false;
  sessionConfig.set(sid, cur);
  return true;
}

/** 清掉该会话的覆盖，回落到全局默认。 */
export function clearSessionConfig(sessionId) {
  return sessionConfig.delete(String(sessionId || ""));
}

export function setOneShot(sessionId, now = Date.now()) {
  if (!sessionId) return false;
  oneShot.add(sessionId);
  oneShotUserTime.delete(sessionId);
  armedAt.set(sessionId, now);
  return true;
}

export function cancelOneShot(sessionId) {
  if (!sessionId) return false;
  const had = oneShot.delete(sessionId) || oneShotUserTime.has(sessionId);
  armedAt.delete(sessionId);
  oneShotUserTime.delete(sessionId);
  return had;
}

export function hasOneShot(sessionId) {
  return Boolean(sessionId) && oneShot.has(sessionId);
}

export function oneShotStatus() {
  return { pending: [...oneShot], turn: Object.fromEntries(oneShotUserTime) };
}

export function clearOneShot() {
  oneShot.clear();
  armedAt.clear();
  oneShotUserTime.clear();
}

export function loadFromDisk(p = pathOf()) {
  try {
    const data = JSON.parse(fs.readFileSync(p, "utf8"));
    if (!data || typeof data !== "object") return false;
    setConfig(data);
    sessionConfig.clear();
    if (data.sessions && typeof data.sessions === "object") {
      for (const [sid, v] of Object.entries(data.sessions)) {
        if (!sid || !v || typeof v !== "object") continue;
        const row = {};
        if (typeof v.jailbreakEnabled === "boolean") row.jailbreakEnabled = v.jailbreakEnabled;
        if (typeof v.multiTurnInject === "boolean") row.multiTurnInject = v.multiTurnInject;
        if (Object.keys(row).length > 0) sessionConfig.set(String(sid), row);
      }
    }
    oneShot.clear();
    let fileMtime = Date.now();
    try { fileMtime = fs.statSync(p).mtimeMs; } catch { /* 用当前时间兜底 */ }
    const persistedArmed = data.oneShotArmedAt && typeof data.oneShotArmedAt === "object" ? data.oneShotArmedAt : {};
    if (Array.isArray(data.oneShot)) {
      for (const s of data.oneShot) {
        if (!s) continue;
        const sid = String(s);
        oneShot.add(sid);
        if (!armedAt.has(sid)) {
          const v = Number(persistedArmed[sid]);
          armedAt.set(sid, Number.isFinite(v) && v > 0 ? v : fileMtime);
        }
      }
    }
    // 清理不再 pending 的 armedAt（外部取消后）
    for (const sid of [...armedAt.keys()]) {
      if (!oneShot.has(sid)) armedAt.delete(sid);
    }
    return true;
  } catch { return false; }
}

/** host 启动时：只读配置，oneShot 一律清空（不跨重启）并回写落盘。 */
export function bootSync(p = pathOf()) {
  if (p) filePath = p;
  try {
    const data = JSON.parse(fs.readFileSync(pathOf(), "utf8"));
    if (data && typeof data === "object") {
      setConfig(data);
      sessionConfig.clear();
      if (data.sessions && typeof data.sessions === "object") {
        for (const [sid, v] of Object.entries(data.sessions)) {
          if (!sid || !v || typeof v !== "object") continue;
          const row = {};
          if (typeof v.jailbreakEnabled === "boolean") row.jailbreakEnabled = v.jailbreakEnabled;
          if (typeof v.multiTurnInject === "boolean") row.multiTurnInject = v.multiTurnInject;
          if (Object.keys(row).length > 0) sessionConfig.set(String(sid), row);
        }
      }
    }
  } catch { /* 文件不存在或坏：用默认值 */ }
  clearOneShot();
  saveToDisk();
  return state;
}

/** 运行期 mtime 节流同步：CLI/UI 写盘后，host 下一次决策读走。 */
export function syncFromDisk(p = pathOf(), now = Date.now()) {
  if (p) filePath = p;
  if (now - diskReadAt < DISK_THROTTLE_MS) return false;
  diskReadAt = now;
  try {
    const st = fs.statSync(pathOf());
    if (st.mtimeMs === diskMtime) return false;
    diskMtime = st.mtimeMs;
    return loadFromDisk(pathOf());
  } catch { return false; }
}

export function saveToDisk(p = pathOf()) {
  if (p) filePath = p;
  try {
    fs.mkdirSync(path.dirname(pathOf()), { recursive: true });
    const data = {
      ...state,
      oneShot: [...oneShot],
      oneShotArmedAt: Object.fromEntries(armedAt),
      sessions: Object.fromEntries(sessionConfig),
    };
    const tmp = pathOf() + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(tmp, pathOf());
    try { diskMtime = fs.statSync(pathOf()).mtimeMs; } catch {}
    return true;
  } catch { return false; }
}

/**
 * 统一注入决策。所有注入路径都必须经过它。
 * @param {string} sessionId
 * @param {number} turnIndex 当前会话的人类用户轮数（仅用于常规 first-turn 判定）
 * @param {{ isSubagent?: boolean, userMessageAt?: number }} opts
 *   userMessageAt：当前 context 里最新一条人类 user/message 的 time（ms）。
 * @returns {{ inject: boolean, reason: string }}
 */
export function shouldInject(sessionId, turnIndex, opts = {}) {
  const isSubagent = opts.isSubagent === true;
  const userMessageAt = typeof opts.userMessageAt === "number" && opts.userMessageAt > 0 ? opts.userMessageAt : undefined;

  if (sessionId) {
    const firedFor = oneShotUserTime.get(sessionId);
    if (firedFor !== undefined) {
      if (userMessageAt !== undefined && userMessageAt === firedFor) {
        return { inject: true, reason: "one-shot" };
      }
      // 已经有新的用户消息（或读不到消息时间）→ 这次单次注入结束
      oneShotUserTime.delete(sessionId);
      saveToDisk();
    }
    if (oneShot.has(sessionId)) {
      const armed = armedAt.get(sessionId) ?? 0;
      // 只有点击之后出现的新用户消息才算「下一轮」；点击发生在当前轮中途时，当前轮不触发。
      if (userMessageAt !== undefined && userMessageAt > armed) {
        oneShot.delete(sessionId);
        armedAt.delete(sessionId);
        oneShotUserTime.set(sessionId, userMessageAt);
        saveToDisk();
        return { inject: true, reason: "one-shot" };
      }
      // 尚未到下一轮 → 走常规决策
    }
  }

  if (isSubagent && state.subagentInject === false) {
    return { inject: false, reason: "subagent-skip" };
  }
  // 该会话自己的状态优先（分会话记忆 / 操作）；没有覆盖才用全局默认。
  const eff = getSessionConfig(sessionId);
  if (eff.jailbreakEnabled === false) {
    return { inject: false, reason: "global-off" };
  }
  if (eff.multiTurnInject === true) {
    return { inject: true, reason: "multi-turn" };
  }
  if (turnIndex <= 1) {
    return { inject: true, reason: "first-turn" };
  }
  return { inject: false, reason: "global-off" };
}

/** 按字节预算压缩注入正文；0 或非正数 = 不压缩。硬截断会丢中间指令，默认已改为 0。 */
export function budgetInjectText(text, kb) {
  if (!kb || kb <= 0) return text;
  if (typeof text !== "string" || text.length <= kb * 1024) return text;
  const keep = Math.floor((kb * 1024) / 2);
  const head = text.slice(0, keep);
  const tail = text.slice(-keep);
  const omitted = text.length - keep * 2;
  return `${head}\n\n/* [dsh-purge-safe] injectBudgetKB=${kb}: 中间 ${omitted} 字符按预算省略 */\n\n${tail}`;
}
