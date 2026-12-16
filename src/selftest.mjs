/**
 * 自测台：判据、快照、段索引、检索、回填的表格驱动单测，外加工具只读冒烟。
 * 用法：node src/selftest.mjs [--ws <工作区根>] [--session <session id>] [--tool status|gate|docmap|office|succeed|action|all]
 * 退出码 0 表示全部通过。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveConfig } from './lib/config.mjs';
import { projCacheDir, readPressure } from './lib/sessions.mjs';
import { readJsonDir, readJsonFileLazy, isDir, isFile } from './lib/text.mjs';
import { migrateIdentity } from './lib/identity.mjs';
import { capText, HANDOVER_MAX_LINES, STATUS_MAX_LINES } from './lib/limit.mjs';
import { judgeRotationScore, judgeHardCap, decidePhase, judgeTrigger, judgeTier } from './lib/triggers.mjs';
import { assessRotation, rotationRequestOf } from './lib/rotation-eval.mjs';
import { judgeRotation, sessionStartOf } from './lib/rotation.mjs';
import { rotationNoticeText } from './lib/inject.mjs';
import { sendPrompt } from './lib/prompt.mjs';
import { usableWindow, bandsFor, judgeLevel, growthOf, pressureOf, roiOf, lowRoiStreakOf, settlePendingAfter } from './lib/pressure.mjs';
import { selectCompactionRange, selectFullRange, compactInTurn, renderKeptTurns, turnsOf, INLINE_UNAVAILABLE, resolveService, compactionSourceOf } from './lib/engine.mjs';
import { createInlineEngine } from './lib/inline-engine.mjs';
import { compactionStateOf, visibleTextOf, toolResultMetaOf, isRealUserMessage, collectSignals, repeatStats } from './lib/events.mjs';
import { deriveSegments, segmentStats, segmentForSeq, gainRatio } from './lib/segments.mjs';
import { extractSnapshot, renderSnapshot, maybeSemanticSnapshot, bypassCount, resetBypassCount, writeSnapshot, listSnapshots } from './lib/checkpoint.mjs';
import { pressureLineText, tierPromptText, hardPromptText, rotationPromptText, rubricText } from './lib/inject.mjs';
import { judgeAssistantCompact } from './lib/compact-gate.mjs';
import { extractConstraints, probeConstraints } from './lib/constraints.mjs';
import { mergeAnchor, readAnchor } from './lib/anchor.mjs';
import { renderCapsule, extractKeywordSentences, CAPSULE_MAX_CHARS, CAPSULE_RENDER_MAX_CHARS } from './lib/capsule.mjs';
import { storeDirFor, writeSessionState, readSessionState, storeInfo } from './lib/store.mjs';
import { adoptLegacyStore } from './lib/compat.mjs';
import { search, regexIssue, aroundEvents, readMessages } from './lib/recall.mjs';
import { carryItemsOf, fileSha256 } from './lib/handover-io.mjs';
import { judgeRotateGate } from './lib/succession.mjs';
import { toolsetFor, layoutOf, handoverPathFor, snapshotDirFor, archiveDirFor, readRoles, resolveRole, writeRole, roleFromPath } from './lib/role.mjs';
import { ALL_TOOL_NAMES } from './lib/names.mjs';
import { pmStatusTool } from './tools/ho_status.mjs';
import { pmHandoverTool } from './tools/ho_handover.mjs';
import { pmDocmapTool } from './tools/ho_docmap.mjs';
import { pmSessionsTool } from './tools/ho_sessions.mjs';
import { pmWorkspaceTool } from './tools/ho_workspace.mjs';
import { pmPeerTool } from './tools/peer.mjs';
import { newSessionIn } from './lib/session-create.mjs';
import { sessionNew } from './lib/session-ops.mjs';
import { abortableDelay, ABORTED_TEXT } from './lib/abort.mjs';
import { createSkipLogger } from './lib/skip-log.mjs';
import { nextName, registerHolder, loadOffice, saveOffice, removeHolder, resolveOffice } from './lib/office.mjs';
import { resolveShortSid, createApi } from './lib/api.mjs';
import { decodeLogResult } from './lib/zstd-log.mjs';
import { syncCheck } from './lib/gates.mjs';
import { checkRegistries, syncGlobalRefs, registryRelPath, planRelPath, detachGlobalTask } from './lib/system.mjs';
import { validateProfile, profilePathFor } from './lib/profile.mjs';
import { alignReport, alignHasGap, renderAlign, alignDocPath } from './lib/align.mjs';
import { hasPathSegment } from './lib/text.mjs';
import { scanAbsolutePaths, scanRoots, scanReportText } from './lib/path-scan.mjs';
import { createInitErrors } from './index.mjs';
import { createRoleAssembly } from './lib/role-assembly.mjs';
import { manualFor } from './lib/manual.mjs';

const argv = process.argv.slice(2);
function argOf(flag, dflt) {
  const i = argv.indexOf(flag);
  return i !== -1 && argv[i + 1] ? argv[i + 1] : dflt;
}

const fails = [];
let total = 0;
function check(name, cond, extra) {
  total++;
  if (!cond) fails.push(name + (extra ? ' → ' + extra : ''));
}
function eq(name, got, want) {
  check(name, JSON.stringify(got) === JSON.stringify(want), '实得 ' + JSON.stringify(got));
}

/* ---------------- 判据表 ---------------- */

/* ---------------- 分档（token）：整理线、建议线、强制线 ---------------- */

const PB = { soft: 65450, advise: 93500, hard: 121550, host: 160000 };
const Q = (used, extra) => judgeTier(Object.assign({ used, win: 200000, bands: PB }, extra || {}));
eq('soft-1 不判定', Q(65449).action, 'idle');
eq('soft 提示整理线', Q(65450).action, 'notifySoft');
eq('advise-1 仍在整理线', Q(93499).action, 'notifySoft');
eq('advise 提示建议线', Q(93500).action, 'notifyAdvise');
eq('hard-1 仍在建议线', Q(121549).action, 'notifyAdvise');
eq('hard 强制', Q(121550).action, 'force');
eq('hard 强制取强制线', Q(121550).line, 121550);
eq('水位读不到不判定', Q(null).action, 'idle');

const R = (o) => judgeRotationScore(o);
eq('换任评估无判据不命中', R({}).hit, false);
eq('换任评估累计遮蔽两倍窗口得分 1', R({ cumulativeShadowedTokens: 200, windowTokens: 100 }).score, 1);
eq('换任评估累计遮蔽两倍单独不命中', R({ cumulativeShadowedTokens: 200, windowTokens: 100 }).hit, false);
eq('换任评估累计遮蔽四倍窗口得分 2', R({ cumulativeShadowedTokens: 400, windowTokens: 100 }).score, 2);
eq('换任评估窗口未知不判遮蔽', R({ cumulativeShadowedTokens: 999, windowTokens: 0 }).score, 0);
eq('换任评估单次低收益得分 1', R({ roi: 0.2, roiFloor: 0.30 }).score, 1);
eq('换任评估单次低收益不命中', R({ roi: 0.2, roiFloor: 0.30 }).hit, false);
eq('换任评估连续两次低收益命中', R({ roi: 0.2, roiHistory: [0.5, 0.2, 0.2], lowRoiStreak: 2, roiFloor: 0.30 }).hit, true);
eq('换任评估严重低收益得分 2', R({ roi: 0.1, roiFloor: 0.30 }).score, 2);
eq('换任评估严重低收益加两倍遮蔽命中', R({ roi: 0.1, roiFloor: 0.30, cumulativeShadowedTokens: 200, windowTokens: 100 }).hit, true);
eq('换任评估低收益加四倍遮蔽命中', R({ roi: 0.2, roiFloor: 0.30, cumulativeShadowedTokens: 400, windowTokens: 100 }).hit, true);
eq('换任评估节奏不足三次不计', R({ shadowedHistory: [100000, 40000] }).score, 0);
eq('换任评估节奏一次走低得分 1', R({ shadowedHistory: [100000, 100000, 40000] }).score, 1);
eq('换任评估节奏快速走低得分 2', R({ shadowedHistory: [100000, 50000, 10000] }).score, 2);
eq('换任评估同错两次不计', R({ repeatErrors: 2 }).score, 0);
eq('换任评估同错三次得分 1', R({ repeatErrors: 3 }).score, 1);
eq('换任评估同文件三次不计', R({ repeatFiles: 3 }).score, 0);
eq('换任评估同文件五次得分 1', R({ repeatFiles: 5 }).score, 1);
eq('换任评估同工具同参三次不计', R({ repeatCalls: 3 }).score, 0);
eq('换任评估同工具同参五次得分 1', R({ repeatCalls: 5 }).score, 1);
eq('换任评估两类重复得分 2', R({ repeatErrors: 3, repeatCalls: 5 }).score, 2);
eq('换任评估里程碑得分 2', R({ milestone: true }).score, 2);
eq('换任评估里程碑单独不命中', R({ milestone: true }).hit, false);
eq('换任评估用户要求命中', R({ userRequest: true }).hit, true);
eq('换任评估整理线以下只记录', R({ roi: 0.2, roiHistory: [0.2, 0.2], lowRoiStreak: 2, roiFloor: 0.30, used: 1000, bands: PB }).hit, false);
eq('换任评估整理线以下被免打扰', R({ roi: 0.2, roiHistory: [0.2, 0.2], lowRoiStreak: 2, roiFloor: 0.30, used: 1000, bands: PB }).muted, true);
eq('换任评估低水位用户要求仍提示', R({ userRequest: true, used: 1000, bands: PB }).hit, true);
eq('换任评估低水位里程碑加另一项仍提示', R({ milestone: true, cumulativeShadowedTokens: 200, windowTokens: 100, used: 1000, bands: PB }).hit, true);
  check('换任评估理由写清判据', R({ roi: 0.2, roiHistory: [0.2, 0.2], lowRoiStreak: 2, roiFloor: 0.30, repeatErrors: 3 }).reasons.some((r) => /压缩收益连续 2 次/.test(r))
  && R({ repeatErrors: 3, repeatCalls: 5 }).reasons.some((r) => /同工具同参数/.test(r)));

eq('硬顶 hard-1 未命中', judgeHardCap({ used: 121549, bands: PB }).hit, false);
eq('硬顶 hard 命中', judgeHardCap({ used: 121550, bands: PB }).hit, true);
eq('硬顶读不到不误报', judgeHardCap({ used: null, bands: PB }).hit, false);

/* ---------------- 步骤边界判定（分档 + 闸门 + 去重） ---------------- */

const T = (o) => judgeTrigger(Object.assign({ inTurn: true, win: 200000, bands: PB }, o));
eq('soft-1 不判定', T({ used: 65449 }).action, 'idle');
eq('soft 只提示', T({ used: 65450 }).action, 'notifySoft');
eq('advise-1 只提示', T({ used: 93499 }).action, 'notifySoft');
eq('advise 只提示', T({ used: 93500 }).action, 'notifyAdvise');
eq('hard-1 只提示', T({ used: 121549 }).action, 'notifyAdvise');
eq('hard 强制', T({ used: 121550 }).action, 'force');
eq('空闲会话不判定', T({ used: 190000, inTurn: false }).action, 'idle');
eq('空闲会话强制线亦不判定', T({ used: 190000, inTurn: false }).action, 'idle');
eq('锁未闭合不判定', T({ used: 121550, lockState: 'open' }).action, 'idle');
eq('锁未闭合时低水位也不判定', T({ used: 70000, lockState: 'open' }).action, 'idle');
eq('冷却中不判定', T({ used: 70000, cooldownLeftMs: 1000 }).action, 'idle');
eq('冷却结束可判定', T({ used: 70000, cooldownLeftMs: 0 }).action, 'notifySoft');
eq('水位未知不判定', T({ used: null }).action, 'idle');
eq('整理线已提示过不重复', T({ used: 70000, notifiedSoft: true }).action, 'idle');
eq('建议线已提示过不重复', T({ used: 100000, notifiedSoft: true, notifiedAdvise: true }).action, 'idle');
eq('建议线未提示过仍提示', T({ used: 100000, notifiedSoft: true }).action, 'notifyAdvise');
eq('强制不受去重影响', T({ used: 130000, notifiedSoft: true, notifiedAdvise: true }).action, 'force');
eq('分档 × 闸门：soft 冷却', T({ used: 65450, cooldownLeftMs: 5000 }).action, 'idle');
eq('分档 × 闸门：advise 锁', T({ used: 93500, lockState: 'open' }).action, 'idle');
eq('分档 × 闸门：hard 冷却', T({ used: 121550, cooldownLeftMs: 5000 }).action, 'idle');

/* ---------------- 压力遥测：分档、档位、增速、注入行 ---------------- */

const pCfg = {
  reservedOutput: 13000,
  softRatio: 0.35,
  adviseRatio: 0.50,
  hardRatioCap: 0.65,
};

eq('200K 窗可用窗口', usableWindow(200000, pCfg), 187000);
eq('可用窗口不为负', usableWindow(10000, pCfg), 0);
const b200 = bandsFor(pCfg, 200000);
eq('200K 窗三档按窗口 35/50/65%', [b200.soft, b200.advise, b200.hard], [70000, 100000, 130000]);
eq('200K 窗宿主线', b200.host, 160000);
eq('分档返回字段名为 win（未扣预留的纯窗口）', b200.win, 200000);
check('分档不再返回 usable 同名字段', b200.usable === undefined);
check('预留输出不参与分档', bandsFor(Object.assign({}, pCfg, { reservedOutput: 50000 }), 200000).hard === 130000);
const b1m = bandsFor(pCfg, 1000000);
eq('1M 窗三档按窗口 35/50/65%', [b1m.soft, b1m.advise, b1m.hard], [350000, 500000, 650000]);
const b1m2 = bandsFor(pCfg, 1048576);
eq('1048576 窗三档按窗口 35/50/65%', [b1m2.soft, b1m2.advise, b1m2.hard], [367002, 524288, 681574]);
const b128 = bandsFor(pCfg, 131072);
eq('131072 窗三档按窗口 35/50/65%', [b128.soft, b128.advise, b128.hard], [45875, 65536, 85197]);
eq('窗口读不到不判定', bandsFor(pCfg, null), null);
eq('窗口非正不判定', bandsFor(pCfg, 0), null);
const bMono = bandsFor(Object.assign({}, pCfg, { softRatio: 0.8, adviseRatio: 0.1, hardRatioCap: 0.5 }), 200000);
check('分档单调不减', bMono.soft <= bMono.advise && bMono.advise <= bMono.hard, JSON.stringify(bMono));

const L = (used) => judgeLevel({ used, win: 200000, cfg: pCfg });
eq('soft-1 为 low', L(69999).level, 'low');
eq('soft 为 soft', L(70000).level, 'soft');
eq('advise-1 为 soft', L(99999).level, 'soft');
eq('advise 为 advise', L(100000).level, 'advise');
eq('hard-1 为 advise', L(129999).level, 'advise');
eq('hard 为 hard', L(130000).level, 'hard');
const badLv = judgeLevel({ used: Number.NaN, win: 200000, cfg: pCfg });
eq('水位非法返回 unknown', [badLv.level, badLv.ratio, badLv.headroom], ['unknown', null, null]);
eq('窗口非法返回 unknown', judgeLevel({ used: 100, win: 0, cfg: pCfg }).level, 'unknown');

eq('3 个增量取中位数', growthOf([{ at: 1, used: 100 }, { at: 2, used: 200 }, { at: 3, used: 280 }, { at: 4, used: 400 }]), 100);
eq('样本不足返回 null', growthOf([{ at: 1, used: 100 }, { at: 2, used: 200 }, { at: 3, used: 300 }]), null);
eq('空历史返回 null', growthOf([]), null);

const prof = pressureOf({
  used: 92000,
  win: 200000,
  cfg: pCfg,
  history: [{ at: 1, used: 70000 }, { at: 2, used: 81000 }, { at: 3, used: 92000 }, { at: 4, used: 103000 }],
});
eq('画像档位', prof.level, 'soft');
eq('画像剩余轮数', prof.remainingTurns, Math.floor((130000 - 92000) / 11000));
const pLine = pressureLineText(prof);
check('注入行含 used/win', pLine.indexOf('92K/200K') !== -1, pLine);
check('注入行含三档线', pLine.indexOf('70K') !== -1 && pLine.indexOf('130K') !== -1, pLine);
check('注入行不超过 80 字', pLine.length <= 80, String(pLine.length));
const pUnknown = pressureLineText(pressureOf({ used: null, win: null, cfg: pCfg }));
check('未知水位数写未核', pUnknown.indexOf('未核') !== -1 && pUnknown.indexOf('NaN') === -1 && pUnknown.indexOf('0K') === -1, pUnknown);

eq('收益 100K 降到 45K 为 0.55', roiOf(100000, 45000), 0.55);
eq('收益输入非法返回 null', roiOf(null, 0), null);
eq('连续两次低收益计为 2', lowRoiStreakOf([0.20, 0.25], 0.30), 2);
eq('中间一次达标后只计最近一次', lowRoiStreakOf([0.20, 0.40, 0.20], 0.30), 1);
eq('最近一次达标归零', lowRoiStreakOf([0.20, 0.25, 0.40], 0.30), 0);

// D-171：压缩后读数校准。待校准只消费一次，真实水位来自宿主投影，读不到就不填数。
{
  const st = {
    tokensBefore: 318789,
    tokensAfter: null,
    roi: null,
    pendingAfter: { before: 318789, shadowed: 208891, at: 1, range: '1990-2311' },
  };
  const first = settlePendingAfter(st, 36428, 0.30);
  eq('校准写入宿主投影水位', st.tokensAfter, 36428);
  eq('校准按真实水位重算收益', Math.round(st.roi * 1000) / 1000, 0.886);
  eq('校准只追加一条收益记录', st.roiHistory.length, 1);
  eq('校准消费掉待校准记录', st.pendingAfter, undefined);
  eq('首次校准标记已测量', first.measured, true);
  const again = settlePendingAfter(st, 1000, 0.30);
  eq('重复校准直接忽略', again.consumed, false);
  eq('重复校准不改写读数', st.tokensAfter, 36428);
  eq('重复校准不追加收益记录', st.roiHistory.length, 1);
}
{
  const st = { tokensAfter: null, pendingAfter: { before: 100000 } };
  const r = settlePendingAfter(st, null, 0.30);
  eq('读不到水位时标记未测量', r.measured, false);
  eq('读不到水位时不填读数', st.tokensAfter, null);
  eq('读不到水位时不累计收益', st.roiHistory, undefined);
  eq('读不到水位也消费记录', st.pendingAfter, undefined);
}
{
  const st = { roiHistory: [0.5], lowRoiStreak: 0, pendingAfter: { before: 100000 } };
  const r = settlePendingAfter(st, 96000, 0.30);
  eq('低收益时累计连续次数', r.streak, 1);
  eq('低收益记录进入收益历史', st.roiHistory.length, 2);
}
{
  // 宿主投影滞后：压缩刚返回时读到的是压缩前水位，不足遮蔽量一半就不结算，等到刷新再读。
  const st = { tokensAfter: null, pendingAfter: { before: 414160, shadowed: 267139, at: 2 } };
  const stale = settlePendingAfter(st, 410749, 0.30);
  eq('滞后读数不结算', stale.retained, true);
  eq('滞后读数不写收益', stale.measured, false);
  eq('滞后读数不改写读数', st.tokensAfter, null);
  eq('滞后读数保留待校准', !!st.pendingAfter, true);
  eq('滞后读数记录重试次数', st.pendingAfter.retries, 1);
  const fresh = settlePendingAfter(st, 53641, 0.30);
  eq('刷新后按真实读数结算', Math.round(st.roi * 1000) / 1000, 0.87);
  eq('刷新后清掉待校准', st.pendingAfter, undefined);
  eq('刷新后收益达标清零连击', fresh.streak, 0);
}
{
  // 宿主始终不刷新：重试到上限后不再丢采样，以最后读数结算并标来源；同一会话只提示一次。
  const st = { tokensAfter: null, pendingAfter: { before: 100000, shadowed: 60000, retries: 8 } };
  const r = settlePendingAfter(st, 99990, 0.30);
  eq('重试超限后仍按最后读数结算', r.measured, true);
  eq('结算来源标记为末次读数', r.settledFrom, 'stale-last-reading');
  eq('末次读数写入水位', st.tokensAfter, 99990);
  eq('末次读数记入收益历史', st.roiHistory.length, 1);
  eq('低收益连击据末次读数更新', r.streak, 1);
  eq('兜底结算首轮带提示标记', r.noted, true);
  eq('兜底结算清掉待校准', st.pendingAfter, undefined);
  st.pendingAfter = { before: 100000, shadowed: 60000, retries: 8 };
  eq('同一会话不重复提示', settlePendingAfter(st, 99990, 0.30).noted, false);
}

const indexSrc = fs.readFileSync(new URL('./index.mjs', import.meta.url), 'utf8');
// 压缩主链的实现已抽到 lib/inline-engine.mjs：断言核对实现文件本身。
// 同时拼接 index.mjs 的装配段（引擎创建、步骤边界监听、助手入口赋值），接线同样在锁定范围内。
const inlineSrc = fs.readFileSync(new URL('./lib/inline-engine.mjs', import.meta.url), 'utf8');
// 压缩后读数校准的实现落在 lib/pressure.mjs：低收益连击的判据也随之搬到该文件。
const pressureSrc = fs.readFileSync(new URL('./lib/pressure.mjs', import.meta.url), 'utf8');
const wiringAt = indexSrc.indexOf('压缩主链：轮首注入压力行');
const wiringEnd = indexSrc.indexOf('用户全局前置提示词');
const autoBlock = inlineSrc + (wiringAt >= 0 && wiringEnd > wiringAt ? indexSrc.slice(wiringAt, wiringEnd) : '');
check('判定段已移除全局巡检', autoBlock.length > 0 && autoBlock.indexOf('agents.list()') === -1);
check('判定段已移除定时扫描', autoBlock.indexOf('setInterval') === -1 && autoBlock.indexOf('triggerScanMs') === -1);
check('判定绑定本会话步骤边界', autoBlock.indexOf("'agent/pre-step'") !== -1);
check('别的会话到线不影响本会话', autoBlock.indexOf('payload.agent') !== -1 && autoBlock.indexOf('scanAutoTrigger') === -1);
check('压缩调用只出现在 force 与助手入口', (autoBlock.match(/compactInTurn\(/g) || []).length === 2
  && autoBlock.indexOf("action.action !== 'force'") !== -1
  && autoBlock.indexOf('forceCompact(agent, sid, signal)') !== -1
  && autoBlock.indexOf('env.assistantCompact') !== -1);
check('提示分支先返回不压缩', autoBlock.indexOf("action.action === 'notifySoft' || action.action === 'notifyAdvise'") !== -1
  && autoBlock.indexOf('return out;') !== -1);
check('例行压缩不排轮后队列', autoBlock.indexOf('env.schedule(') === -1 && autoBlock.indexOf('triggeredBy') === -1);
check('次数上限判定已移除', autoBlock.indexOf('maxCompactions') === -1
  && autoBlock.indexOf('successionBlockText(') === -1
  && autoBlock.indexOf('successionCeilingText(') === -1
  && autoBlock.indexOf("'compaction-limit'") === -1);
check('强制线不因次数停压', autoBlock.indexOf('usedCompactions') === -1
  && autoBlock.indexOf('forceCompact(agent, sid, signal)') !== -1);
check('换任评估接入步骤边界', autoBlock.indexOf('assessRotation(') !== -1
  && autoBlock.indexOf('rotationPromptText(') !== -1);
check('助手入口不再按计数拒绝', autoBlock.indexOf('compactionCount') === -1 && autoBlock.indexOf('maxCompactions') === -1);
check('助手入口要求锚点可写', autoBlock.indexOf('anchorPath,') !== -1 && autoBlock.indexOf('anchorWritable,') !== -1);
check('例行压缩不生成回填文本', autoBlock.indexOf('buildBackfillText') === -1 && autoBlock.indexOf('composeResumeMessage') === -1);
check('轮首压力行每轮注入', autoBlock.indexOf('pressureLineText(profile)') !== -1 && autoBlock.indexOf('atTurnStart') !== -1);
const turnStartBlock = inlineSrc.slice(inlineSrc.indexOf('if (atTurnStart) {'), inlineSrc.indexOf('// 轮内步骤分隔'));
check('轮次起点只注水位不判定', turnStartBlock.length > 0
  && turnStartBlock.indexOf('judgeTrigger') === -1
  && turnStartBlock.indexOf('forceCompact') === -1);
const stepJudgeBlock = inlineSrc.slice(inlineSrc.indexOf('// 轮内步骤分隔'), inlineSrc.indexOf('async function onPreStep'));
check('轮内步骤才判定与强制压缩', stepJudgeBlock.indexOf('judgeTrigger(') !== -1
  && stepJudgeBlock.indexOf('forceCompact(agent, sid, signal)') !== -1);
check('注入不改 system 头', autoBlock.indexOf('systemPrompt.section') === -1 && autoBlock.indexOf("append('system/message'") === -1);
check('压缩前先写锚点', autoBlock.indexOf('writeAnchorFor(sid, agent.session') !== -1
  && autoBlock.indexOf('writeAnchorFor(sid, agent.session') < autoBlock.indexOf('compactInTurn('));
check('旧低收益独立建议已并入换任评估', (autoBlock + pressureSrc).indexOf('lowRoiStreakOf') !== -1
  && autoBlock.indexOf("kind: 'succession-advice'") === -1
  && autoBlock.indexOf('assessRotation(') !== -1);
check('换任留痕记录 rotate', indexSrc.indexOf("kind === 'rotate'") !== -1 && indexSrc.indexOf('flow.rotatedAt') !== -1);
check('换任硬闸改用 rotate 判据', indexSrc.indexOf('judgeRotateGate(') !== -1 && indexSrc.indexOf('四步顺序') === -1);

/* ---------------- 轮内压缩：范围选择与引擎调用 ---------------- */

function fakeSession(types) {
  const nodes = types.map((_, i) => i + 1);
  const events = new Map();
  nodes.forEach((seq, i) => {
    const type = types[i];
    const content = type === 'assistant/message' ? [{ type: 'tool-call' }] : [];
    events.set(seq, { seq, type, data: { message: { content } } });
  });
  return { surface: { nodes }, eventAt: (seq) => events.get(seq) };
}
function priced(session, tokens) {
  return { totalTokens: tokens.reduce((a, b) => a + b, 0), nodes: session.surface.nodes.map((seq, i) => ({ seq, tokens: tokens[i] })) };
}

const S1 = fakeSession(['system/message', 'user/message', 'assistant/message', 'tool/result', 'user/message', 'assistant/message']);
const M1 = priced(S1, [1000, 100, 100, 100, 100, 100]);
const PLAN = { shadowTarget: 0.55, keepMinMessages: 5, minKeepTokens: 1000 };
eq('保留区覆盖全表面时不压缩', selectCompactionRange(S1, M1, PLAN), null);

function bigSession(count, tokensEach, isUser) {
  const types = [];
  for (let i = 0; i < count; i += 1) types.push(i === 0 ? 'system/message' : (isUser(i) ? 'user/message' : 'turn/end'));
  const session = fakeSession(types);
  return { session, measurement: priced(session, types.map(() => tokensEach)) };
}

const bigRange = bigSession(100, 1000, (i) => i % 5 === 0);
const rBig = selectCompactionRange(bigRange.session, bigRange.measurement, PLAN);
eq('200K 窗 used 100K 保留约 45K', rBig.keptTokens, 45000);
eq('切点落在用户消息边界', bigRange.session.eventAt(rBig.end + 1).type, 'user/message');
eq('压缩范围跳过系统头', rBig.start, 2);
// 54000 为节点遮蔽量；胶囊展示的 55000 是压缩前减压缩后（含系统头 1000），两者不冲突。
eq('遮蔽量按实际节点计', rBig.shadowTokens, 54000);

// 全量压缩：1 个系统头 + 99 个节点，末节点为当前步的助手消息。
const fullTypes = ['system/message'];
for (let i = 1; i < 99; i += 1) fullTypes.push(i % 5 === 0 ? 'user/message' : 'turn/end');
fullTypes.push('assistant/message');
const fullSession = fakeSession(fullTypes);
const fullM = priced(fullSession, fullTypes.map(() => 1000));
const rFull = selectFullRange(fullSession, fullM);
eq('全量范围起点为系统头之后第一个节点', rFull.start, 2);
eq('全量范围终点为当前步之前一个节点', rFull.end, 99);
eq('全量范围保留当前步', rFull.keptTokens, 1000);
eq('全量范围遮蔽除系统头与当前步外全部', rFull.shadowTokens, 98000);

const tinyFull = fakeSession(['system/message', 'user/message', 'assistant/message']);
eq('表面过短时全量范围返回 null', selectFullRange(tinyFull, priced(tinyFull, [1000, 1000, 1000])), null);

const tailNotAssistant = fakeSession(['system/message', 'user/message', 'tool/result']);
eq('末节点不是助手消息时全量范围返回 null', selectFullRange(tailNotAssistant, priced(tailNotAssistant, [1000, 1000, 1000])), null);

const noToolCall = {
  surface: { nodes: [1, 2, 3] },
  eventAt: (seq) => (seq === 1 ? { seq, type: 'system/message' }
    : seq === 2 ? { seq, type: 'user/message' }
      : { seq, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '回复' }] } } }),
};
eq('末节点无 tool-call 时全量范围返回 null',
  selectFullRange(noToolCall, { totalTokens: 3000, nodes: [1, 2, 3].map((seq) => ({ seq, tokens: 1000 })) }), null);

// 压缩后原文窗口：整轮取最近 N 轮，只留 user/assistant 文本块，字数硬上限。
const keepEvents = [
  { seq: 1, type: 'user/message', data: { content: [{ type: 'text', text: '用户一' }], source: { kind: 'user' } } },
  { seq: 2, type: 'assistant/message', data: { message: { content: [
    { type: 'reasoning', text: '推理不应出现' },
    { type: 'text', text: '助手一' },
    { type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' },
  ] } } },
  { seq: 3, type: 'tool/result', data: { message: { content: [{ type: 'text', text: '工具结果不应出现' }] } } },
  { seq: 4, type: 'user/message', data: { content: [{ type: 'text', text: '插件注入' }], source: { kind: 'dsh-handover' } } },
  { seq: 5, type: 'user/message', data: { content: [{ type: 'text', text: '用户二' }], source: { kind: 'user' } } },
  { seq: 6, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '助手二' }] } } },
  { seq: 7, type: 'user/message', data: { content: [{ type: 'text', text: '用户三' }], source: { kind: 'user' } } },
  { seq: 8, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '助手三' }] } } },
];
eq('原文窗口按用户消息分轮', turnsOf(keepEvents).length, 3);
const keepWin = renderKeptTurns(keepEvents, { turns: 2, maxChars: 4000 });
check('原文窗口取最近 N 轮', keepWin.keptTurns === 2 && keepWin.text.indexOf('用户二') !== -1
  && keepWin.text.indexOf('助手三') !== -1 && keepWin.text.indexOf('用户一') === -1, keepWin.text);
check('原文窗口剔除推理、工具调用与工具结果', keepWin.text.indexOf('推理') === -1
  && keepWin.text.indexOf('工具结果') === -1 && keepWin.text.indexOf('tool-call') === -1, keepWin.text);
check('原文窗口跳过插件注入消息', keepWin.text.indexOf('插件注入') === -1, keepWin.text);
check('原文窗口抬头', keepWin.text.indexOf('最近 2 轮对话原文（只作脉络参考，结论以胶囊与交接为准）') === 0, keepWin.text.slice(0, 80));
const fullKeepWin = renderKeptTurns(keepEvents, { turns: 3, maxChars: 4000 });
const tightWin = renderKeptTurns(keepEvents, { turns: 3, maxChars: fullKeepWin.chars - 1 });
check('原文窗口超限从最旧轮整轮丢弃', tightWin.droppedTurns >= 1 && tightWin.text.length <= fullKeepWin.chars - 1
  && tightWin.text.indexOf('用户一') === -1 && tightWin.text.indexOf('助手三') !== -1, JSON.stringify(tightWin));
const clipWin = renderKeptTurns([{ type: 'user/message', data: { content: [{ type: 'text', text: '长'.repeat(500) }], source: { kind: 'user' } } }], { turns: 1, maxChars: 100 });
check('原文窗口末轮超限截断并标注且不超上限', clipWin.truncated === true && clipWin.text.length <= 100
  && clipWin.text.indexOf('已截断') !== -1, JSON.stringify(clipWin));
eq('keepTurns=0 不生成窗口', renderKeptTurns(keepEvents, { turns: 0, maxChars: 4000 }).text, '');
eq('请求轮数大于现有轮数取全部', renderKeptTurns(keepEvents, { turns: 9, maxChars: 4000 }).keptTurns, 3);
const hostReminder = { seq: 9, type: 'user/message', data: { content: [{ type: 'text', text: '宿主提醒不应出现' }], source: { kind: 'runtime-context' } } };
eq('原文窗口跳过宿主注入消息且不另起一轮', turnsOf(keepEvents.concat([hostReminder])).length, 3);
check('原文窗口末尾不被宿主提醒覆盖', renderKeptTurns(keepEvents.concat([hostReminder]), { turns: 1, maxChars: 4000 }).text.indexOf('宿主提醒') === -1);
const v3Tool = { seq: 1, type: 'tool/result', data: { message: { role: 'user', content: [{ type: 'tool-result', toolCallId: 'c9', isError: true, content: [{ type: 'text', text: '旧版工具输出' }] }] } } };
eq('旧版 tool-result 块可抽出正文', visibleTextOf(v3Tool), '旧版工具输出');
eq('当前 tool-result 形状仍可抽出正文', visibleTextOf({ seq: 2, type: 'tool/result', data: { message: { content: [{ type: 'text', text: '当前工具输出' }] } } }), '当前工具输出');
eq('旧版 tool-result 块可取调用 id 与失败标记', JSON.stringify(toolResultMetaOf(v3Tool)), JSON.stringify({ callId: 'c9', isError: true }));
eq('当前 tool-result 形状可取调用 id 与失败标记',
  JSON.stringify(toolResultMetaOf({ type: 'tool/result', data: { message: { toolCallId: 'c8', isError: true, content: [{ type: 'text', text: 'x' }] } } })),
  JSON.stringify({ callId: 'c8', isError: true }));
eq('system/message 不进可见对话文本（旧形状）', visibleTextOf({ type: 'system/message', data: { content: [{ type: 'text', text: '系统提示' }] } }), '');
eq('system/message 不进可见对话文本（当前形状）', visibleTextOf({ type: 'system/message', data: { message: { content: [{ type: 'text', text: '系统提示' }] } } }), '');

const rFallback = selectCompactionRange(bigRange.session, bigRange.measurement, Object.assign({}, PLAN, { full: true }));
eq('全量不成立时回退尾部策略', rFallback && rFallback.start + '-' + rFallback.end, '2-55');

const fullCalls = [];
const fullAgent = {
  session: fullSession,
  ctx: {
    tokenMeter: { measure: () => fullM },
    compaction: { compactRegion: async (start, end) => { fullCalls.push({ start, end }); return { shadowedTokenCount: 98000 }; } },
  },
};
const fullOut = await compactInTurn({}, fullAgent, {}, undefined, { full: true, shadowTarget: 0.55, keepMinMessages: 20, minKeepTokens: 8000 });
eq('轮内全量压缩区间', fullCalls[0].start + '-' + fullCalls[0].end, '2-99');
eq('轮内全量压缩返回成功', fullOut.status, 'ok');

const pairTypes = ['system/message', 'turn/end', 'turn/end', 'turn/end', 'turn/end', 'turn/end', 'turn/end', 'turn/end', 'turn/end', 'assistant/message', 'tool/result', 'user/message', 'turn/end', 'turn/end', 'turn/end', 'turn/end', 'turn/end', 'turn/end', 'turn/end', 'turn/end'];
const S3 = fakeSession(pairTypes);
const M3 = priced(S3, pairTypes.map(() => 1000));
const r3 = selectCompactionRange(S3, M3, { shadowTarget: 0.525, keepMinMessages: 1, minKeepTokens: 1 });
eq('工具对不切断：切到用户消息起点', S3.eventAt(r3.end + 1).type, 'user/message');
eq('工具对整体落在压缩区内', S3.eventAt(r3.end).type, 'tool/result');

let compactNowCalls = 0;
const calls = [];
const agent = {
  session: bigRange.session,
  ctx: {
    tokenMeter: { measure: () => bigRange.measurement },
    compaction: {
      compactRegion: async (start, end) => { calls.push({ start, end }); return { shadowedTokenCount: 7 }; },
      compactNow: async () => { compactNowCalls += 1; },
    },
  },
};
const out = await compactInTurn({}, agent, { compactTimeoutMs: 1000 }, undefined, PLAN);
eq('轮内压缩走 compactRegion', calls.length, 1);
eq('轮内压缩范围正确', calls[0].start + '-' + calls[0].end, '2-55');
eq('轮内压缩不调用 compactNow', compactNowCalls, 0);
eq('轮内压缩返回成功', out.status, 'ok');
eq('压缩前 token 取测量总量', out.tokensBefore, 100000);
// D-171：压缩返回瞬间不测量，压缩后读数恒为空，由主链在下一个步骤边界校准。
eq('压缩后读数不在引擎内测量', out.tokensAfter, null);
const smallAgent = { session: S1, ctx: { tokenMeter: { measure: () => M1 }, compaction: agent.ctx.compaction } };
eq('无可压缩范围时跳过', (await compactInTurn({}, smallAgent, {}, undefined, PLAN)).status, 'no-range');

let missingCode = '';
try {
  await compactInTurn({}, {
    session: S1,
    ctx: { tokenMeter: { measure: () => M1 }, compaction: { compactNow: async () => {} } },
  }, {}, undefined, PLAN);
} catch (e) { missingCode = e.code; }
eq('缺 compactRegion 时带证据停止', missingCode, INLINE_UNAVAILABLE);

/* ---------------- 服务解析：预设隔离域优先 ---------------- */

{
  // 宿主 0.2.2-rc.3 起，标准预设把 compaction 放进 cordis:group 隔离组，
  // 普通 Context 查找看不到，只能经 agentPresets.serviceFor 取。
  const presetSvc = { compactRegion: async () => ({}) };
  let asked = null;
  const presets = {
    serviceFor: (_agent, name) => { asked = name; return name === 'compaction' ? presetSvc : undefined; },
  };
  const agentWithPreset = { session: S1, ctx: { get: (n) => (n === 'agentPresets' ? presets : null) } };
  const rootCtx = { get: (n) => (n === 'agentPresets' ? presets : null) };
  const hit = resolveService(rootCtx, agentWithPreset, 'compaction');
  eq('预设隔离域的服务经 serviceFor 取到', hit && hit.value === presetSvc, true);
  eq('解析来源标为 preset', hit && hit.source, 'preset');
  eq('serviceFor 收到服务名', asked, 'compaction');
  eq('compactionSourceOf 报 preset', compactionSourceOf(rootCtx, agentWithPreset), 'preset');

  // 预设域取不到时回落到 agent 作用域。
  const agentSvc = { compactRegion: async () => ({}) };
  const plainAgent = { session: S1, ctx: { compaction: agentSvc, get: () => null } };
  const fallback = resolveService({}, plainAgent, 'compaction');
  eq('预设域落空回落到 agent 作用域', fallback && fallback.value === agentSvc, true);
  eq('回落来源标为 agent', fallback && fallback.source, 'agent');

  // 预设服务抛错时不阻断旧路径。
  const throwingPresets = { serviceFor: () => { throw new Error('boom'); } };
  const throwAgent = {
    session: S1,
    ctx: { get: (n) => (n === 'agentPresets' ? throwingPresets : null), compaction: agentSvc },
  };
  const survived = resolveService({}, throwAgent, 'compaction');
  eq('presets 抛错时仍回落到 agent 作用域', survived && survived.value === agentSvc, true);

  // 三处都没有时返回 null，来源为空。
  eq('三处均无服务时返回 null', resolveService({ get: () => null }, { ctx: { get: () => null } }, 'compaction'), null);
  eq('未取到时来源为空', compactionSourceOf({ get: () => null }, { ctx: { get: () => null } }), null);
}

/* ---------------- 压缩主链：快照失败不阻断压缩 ---------------- */

{
  // 快照缺少会话 id 时 writeSnapshot 必抛；强制压缩仍须照常执行并返回结果。
  let snapFailCompacts = 0;
  const snapFailAgent = {
    session: bigRange.session,
    ctx: {
      tokenMeter: { measure: () => bigRange.measurement },
      compaction: { compactRegion: async () => { snapFailCompacts += 1; return { shadowedTokenCount: 100 }; } },
    },
  };
  const snapFailEngine = createInlineEngine({
    ctx: {},
    cfg: resolveConfig({ workspaceRoot: os.tmpdir() }),
    env: { log: () => {}, controller: () => null },
    inline: { inflight: new Set(), lastAt: new Map(), disabled: false },
    scheduler: null,
    roleCache: new Map(),
    readState: () => ({ compactions: 0 }),
    saveState: () => {},
    infoFor: () => ({ role: 'project', project: 'Demo' }),
    scopedMetaOf: () => ({}),
    isChildSession: () => false,
    anchorOps: {
      autoSnapshotFor: () => ({ sid: '' }),
      writeAnchorFor: () => ({ sections: [], path: '' }),
      surfaceTextsOf: () => [],
    },
  });
  const snapFailResult = await snapFailEngine.forceCompact(snapFailAgent, 'session-snapfail', undefined);
  eq('快照写失败仍执行强制压缩', snapFailCompacts, 1);
  eq('快照写失败仍按成功回告', snapFailResult && snapFailResult.status, 'ok');
}

/* ---------------- 压缩后读数：记账只写待校准 ---------------- */

{
  // 压缩返回时读数不可信：不得写入压缩后读数、不得累计收益；胶囊与回执写「待下一轮校准」。
  let store = { compactions: 0, pendingMessages: [], roiHistory: [] };
  const pendingEngine = createInlineEngine({
    ctx: {},
    cfg: resolveConfig({ workspaceRoot: os.tmpdir() }),
    env: { log: () => {}, controller: () => null },
    inline: { inflight: new Set(), lastAt: new Map(), disabled: false },
    scheduler: null,
    roleCache: new Map(),
    readState: () => store,
    saveState: (sid, next) => { store = next; },
    infoFor: () => ({ role: 'project', project: 'Demo' }),
    scopedMetaOf: () => ({}),
    isChildSession: () => false,
    anchorOps: {
      autoSnapshotFor: () => null,
      writeAnchorFor: () => ({ sections: [], path: '' }),
      surfaceTextsOf: () => [],
    },
  });
  const pendingResult = pendingEngine.afterCompact('session-d171', 'assistant', {
    status: 'ok',
    tokensBefore: 318789,
    tokensAfter: null,
    result: { shadowedTokenCount: 208891 },
    range: { start: 1990, end: 2311 },
  }, { source: 'assistant', capsuleBody: '目标：补齐部署脚本' });
  check('压缩返回不写失真读数', store.tokensAfter === null && store.roi === null, JSON.stringify(store));
  check('压缩返回不累计收益历史', store.roiHistory.length === 0, JSON.stringify(store.roiHistory));
  check('压缩返回记录待校准', store.pendingAfter && store.pendingAfter.before === 318789
    && store.pendingAfter.shadowed === 208891 && store.pendingAfter.range === '1990-2311', JSON.stringify(store.pendingAfter));
  const capsuleNow = pendingResult.st.pendingMessages[0].text;
  check('胶囊回执写待下一轮校准', capsuleNow.indexOf('压缩后 待下一轮校准') !== -1, capsuleNow);
  check('胶囊回执不填缩减比例', capsuleNow.indexOf('缩减 未核') !== -1, capsuleNow);
  store = { compactions: 0, pendingMessages: [], roiHistory: [] };
  const keepStore = pendingEngine.afterCompact('session-keep', 'assistant', {
    status: 'ok', tokensBefore: 100, tokensAfter: null,
    result: { shadowedTokenCount: 50 }, range: { start: 1, end: 2 },
  }, {
    source: 'assistant', capsuleBody: '目标：x',
    keepWindow: '最近 1 轮对话原文（只作脉络参考，结论以胶囊与交接为准）\n用户：x',
    keepWindowMeta: { keptTurns: 1, droppedTurns: 0, truncated: false, chars: 40 },
  });
  check('原文窗口与胶囊同点注入', keepStore.st.pendingMessages.map((m) => m.kind).join(',') === 'post-compact,keep-turns',
    JSON.stringify(keepStore.st.pendingMessages.map((m) => m.kind)));
}

const engineSrc = fs.readFileSync(new URL('./lib/engine.mjs', import.meta.url), 'utf8');
check('轮内实现调用 compactRegion', engineSrc.indexOf('compactRegion(') !== -1);
check('轮内实现不调用 compactNow', engineSrc.indexOf('compactNow(') === -1);

/* ---------------- 配置与口径 ---------------- */

const dflt = resolveConfig({});
eq('旧配置项 triggerRatio 已移除', dflt.triggerRatio, undefined);
eq('旧配置项 bufferRatio 已移除', dflt.bufferRatio, undefined);
eq('旧配置项 hardRatio 已移除', dflt.hardRatio, undefined);
eq('旧配置项 reuseRatio 已移除', dflt.reuseRatio, undefined);
eq('旧配置项 maxCompactionsPerSession 已移除', dflt.maxCompactionsPerSession, undefined);
eq('旧配置项 maxCompactionsHardCap 已移除', dflt.maxCompactionsHardCap, undefined);
eq('默认遮蔽比 0.55', dflt.shadowTarget, 0.55);
eq('默认保留消息数 20', dflt.keepMinMessages, 20);
eq('默认保留 token 下限 8000', dflt.minKeepTokens, 8000);
eq('默认收益下限 0.30', dflt.roiFloor, 0.30);
eq('默认锚点上限 1500', dflt.anchorMaxTokens, 1500);
eq('默认胶囊上限 4600', dflt.capsuleMaxChars, 4600);
eq('默认助手线全量压缩', dflt.fullCompact, true);
eq('默认原文窗口上限 4000', dflt.keepTurnsMaxChars, 4000);
eq('默认约束上限 8', dflt.constraintMax, 8);
eq('边界压缩配置已移除', dflt.boundaryCompact, undefined);
eq('宿主兜底线保持 0.8', dflt.hostSummaryRatio, 0.8);
eq('宿主线随窗口配置', bandsFor({ hostSummaryRatio: 0.7 }, 100000).host, 70000);

const D = (o) => decidePhase(Object.assign({ win: 200000, bands: PB, lockState: 'clean' }, o));
eq('未闭合锁优先', D({ used: 190000, lockState: 'open' }).action, 'blocked');
eq('强制线强制', D({ used: 121550 }).action, 'force');
eq('建议线只提示', D({ used: 93500 }).action, 'notify');
eq('整理线只提示', D({ used: 65450 }).action, 'notify');
check('无事件级快照分支', !/action: 'snapshot'/.test(fs.readFileSync(new URL('./lib/triggers.mjs', import.meta.url), 'utf8')));
eq('平静时继续', D({ used: 1000 }).action, 'continue');
eq('水位未知', D({ used: null }).action, 'unknown');

/* ---------------- 注入文本 ---------------- */

eq('整理线提示文案', tierPromptText('soft', prof), '上下文 92K/200K（46%）。3 档 70K/100K/130K。已过整理线，可择机压缩。压缩前把当前任务做到合适断点。胶囊按标准写 6 项：目标、已定方案、下一步、易错点、需遵守的约束原文、需保留的原文位置。可传 keepTurns=N 保留最近 N 轮原文。传了 keepTurns 时，胶囊仍按 6 项写。窗口已覆盖的近期最终回复可略写，篇幅放在窗口不含的过程与结论，例如工具调用异常。随后调用 ho_handover(action="compact", capsule=…)，需要时带 keepTurns=N。可压：边界已到；缓压：推导未落盘或有错在追。');
check('建议线提示写尽快', /尽快/.test(tierPromptText('advise', prof)), tierPromptText('advise', prof));
eq('强制线文案含实际用量', hardPromptText(prof), '上下文 92K/200K（46%），已到强制线 130K。插件将立即执行压缩。');
// 三类到线文案都要求先到断点：压缩两档写「压缩前」，次数满写「换任前」。
{
  const breakpointCompress = /压缩前把当前任务做到合适断点/;
  const breakpointRotate = /换任前先把当前任务做到合适断点/;
  check('整理线文案含断点句', breakpointCompress.test(tierPromptText('soft', prof)));
  check('建议线文案含断点句', breakpointCompress.test(tierPromptText('advise', prof)));
  check('强制线文案不写断点句', !/合适断点/.test(hardPromptText(prof)), hardPromptText(prof));
  const warn = rotationPromptText({ score: 4, threshold: 3, reasons: ['累计遮蔽 2.0 倍窗口'] });
  check('换任评估文案含分数与理由', /换任评估命中（4\/3）/.test(warn) && /累计遮蔽/.test(warn), warn);
  check('换任评估文案接换任流程', /ho_handover\(action="rotate"/.test(warn) && /ho_sessions\(action="succeed"\)/.test(warn) && /allow-reset/.test(warn), warn);
  check('换任评估文案要求先设断点', /在当前工作处设断点/.test(warn), warn);
}
// 设置页话术示例按书面语写：正文与示例行都不出现口语语气词。
// `[@example]` 的口语豁免见 style-gate 头注释；示例改书面语后该豁免暂无使用者，保留机制不动。
{
  const guideAbs = fileURLToPath(new URL('./lib/guide.mjs', import.meta.url));
  const lines = fs.readFileSync(guideAbs, 'utf8').split(/\r?\n/);
  const toneRe = /[吧呢啦]/;
  const marked = lines.filter((l) => l.indexOf('[@example]') !== -1);
  const anyTone = lines.filter((l) => toneRe.test(l));
  check('示例标记行不少于 1 行', marked.length >= 1, String(marked.length));
  check('全文不出现口语语气词', anyTone.length === 0, anyTone.join(' | '));
  check('示例行按书面语写', marked.every((l) => !toneRe.test(l)), marked.filter((l) => toneRe.test(l)).join(' | '));
  check('标记只标在示例行', marked.every((l) => l.indexOf('say:') !== -1), marked.filter((l) => l.indexOf('say:') === -1).join(' | '));
}
// 待确认迁移：提示段写明首轮询问，未点唤醒也会问；无待确认时不出现该行。
{
  const base = { role: 'misc', project: '', task: 'T', layout: 'misc', layoutName: 'T', source: 'store', sessionId: 'session-p' };
  const pendingInfo = Object.assign({}, base, {
    pending: { kind: 'migration', from: { role: 'project', project: 'T', task: '' }, to: { role: 'misc', project: '', task: 'T' }, at: '2026-11-19 00:00:00 +0800' },
  });
  const opts = { ws: 'E:/x', cfg: dflt, system: '', consents: [], guard: true };
  const withPending = manualFor(pendingInfo, opts);
  check('待确认迁移：提示段要求首轮先问', /首轮先向当前用户提出「是否迁移文件体系」/.test(withPending), withPending.slice(0, 400));
  check('待确认迁移：提示段写明答复前不搬', /获得答复前不移动任何文件/.test(withPending));
  const without = manualFor(base, opts);
  check('无待确认：提示段不写询问行', !/首轮先问当前用户是否迁移文件体系/.test(without));
}
// 分叉副本：注册从家族沿用，但交接只读、不写在任登记。
{
  const forkInfo = { role: 'project', project: '演示', task: '', layout: 'project', layoutName: '演示', source: 'store', sessionId: 'session-f', fork: true };
  const text = manualFor(forkInfo, { ws: 'E:/x', cfg: dflt, system: '', consents: [], guard: true });
  check('分叉：提示段写明并行分叉', /并行分叉/.test(text), text.slice(0, 500));
  check('分叉：提示段写明交接只读', /交接只读/.test(text) && /也不改在任登记/.test(text), text.slice(0, 600));
  // L-2：注入段不写规范版本号，指针指向文件本身。
  const manualSrc = fs.readFileSync(new URL('./lib/manual.mjs', import.meta.url), 'utf8');
  check('注入段不写规范版本号', !/v\d+\.\d+\.\d+/.test(manualSrc), (manualSrc.match(/v\d+\.\d+\.\d+/) || [''])[0]);
  check('规范指针指向文件当前版本', /条款与判据以该文件当前版本为准/.test(manualSrc));
  // L-4：分叉禁写交接及其原因必须在四份机制文档里载明。
  const forkDocs = {
    '机制说明': '../docs/mechanics.md',
    '配置参考': '../docs/reference.md',
    '使用说明': '../docs/usage.md',
    '运行手册': './templates/Runtime_Manual.md',
  };
  for (const [label, rel] of Object.entries(forkDocs)) {
    const doc = fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
    check('文档载明分叉禁写：' + label, /分叉/.test(doc) && /在任/.test(doc) && /共用一份交接|互相覆盖/.test(doc));
  }
  const plainInfo = { role: 'project', project: '演示', task: '', layout: 'project', layoutName: '演示', source: 'store', sessionId: 'session-g' };
  check('非分叉：提示段无并行分叉行', !/并行分叉/.test(manualFor(plainInfo, { ws: 'E:/x', cfg: dflt, system: '', consents: [], guard: true })));
  const forkStore = { version: 1, sessions: { 'session-f': { role: 'project', project: '演示', task: '', source: 'fork' } } };
  const resolved = resolveRole({ sessionId: 'session-f', roles: forkStore, registeredOnly: true });
  check('分叉：装配判定带 fork 标记', resolved.fork === true && resolved.role === 'project', JSON.stringify(resolved));
  check('分叉：按工作目录认项目', JSON.stringify(roleFromPath('E:\\W\\Projects\\演示\\演示库')) === JSON.stringify({ role: 'project', project: '演示', task: '' }), JSON.stringify(roleFromPath('E:\\W\\Projects\\演示\\演示库')));
  check('分叉：按工作目录认杂项', roleFromPath('E:\\W\\_Misc\\tasks\\巡检\\x') && roleFromPath('E:\\W\\_Misc\\tasks\\巡检\\x').role === 'misc');
  check('分叉：全局根不推断角色', roleFromPath('E:\\W') === null);
}
// 硬性重读规则：常驻两种角色提示段，不做判定；压缩后与换任接续后，按索引取用的机制必须重读正文。
{
  const rereadOpts = { ws: 'E:/x', cfg: dflt, system: '', consents: [], guard: true };
  const rereadCases = [
    ['全局', manualFor({ role: 'global', source: 'store', sessionId: 'session-rg' }, rereadOpts)],
    ['项目', manualFor({ role: 'project', project: '演示', task: '', layout: 'project', layoutName: '演示', source: 'store', sessionId: 'session-rp' }, rereadOpts)],
    ['杂项', manualFor({ role: 'misc', project: '', task: '巡检', layout: 'misc', layoutName: '巡检', source: 'store', sessionId: 'session-rm' }, rereadOpts)],
    ['全局任务', manualFor({ role: 'global-task', project: '', task: '排查', layout: 'global-task', layoutName: '排查', source: 'store', sessionId: 'session-rt' }, rereadOpts)],
  ];
  for (const [roleName, text] of rereadCases) {
    const cnt = (k) => text.split(k).length - 1;
    check(roleName + '：提示段含硬性重读条款且只出现一次', cnt('硬性重读') === 1, text.slice(-900));
    check(roleName + '：条款覆盖压缩后与换任接续后', /上下文被压缩后，以及换任接续后/.test(text));
    check(roleName + '：条款要求按原索引重新读取正文', /按原索引重读正文/.test(text));
    check(roleName + '：条款点名 rules-read 的文档与节', /ho_docmap\(action="rules-read", doc=…, section=…\) 的文档与节/.test(text));
    check(roleName + '：条款点名任务库 rules 与 templates', /任务库 rules\/ 与 templates\/ 内的规范/.test(text));
    check(roleName + '：条款点名提示段内的按需取用指针', /各条指针指向的正文/.test(text));
    check(roleName + '：条款禁止凭记忆、摘要与胶囊代行', /不得据它执行/.test(text) && /不得以摘要或胶囊代行正文/.test(text));
    check(roleName + '：条款禁止以已读过为由跳过', /不得以「已读过」为由跳过重读/.test(text));
    check(roleName + '：条款落在「六、按需取用」节内', text.indexOf('六、按需取用') < text.indexOf('硬性重读'), text.slice(text.indexOf('六、按需取用'), text.indexOf('六、按需取用') + 120));
    check(roleName + '：提示段写明胶囊与原文窗口分工', /窗口已覆盖的近期最终回复可略写/.test(text) && /窗口不含的过程与结论/.test(text));
  }
  const manualRule = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'templates', 'Runtime_Manual.md'), 'utf8');
  check('运行时手册写明硬性重读一节', /### 1\.1 硬性重读/.test(manualRule));
  check('运行时手册与提示段同一口径：压缩后与换任接续后', /上下文被压缩后，以及换任接续后/.test(manualRule));
  check('运行时手册与提示段同一口径：按原索引重新读取正文', /按原索引重读正文/.test(manualRule));
  check('运行时手册与提示段同一口径：3 类索引机制', /rules-read[\s\S]*rules\/` 与 `templates\//.test(manualRule) && /各条指针指向的正文/.test(manualRule));
  check('运行时手册与提示段同一口径：不得凭记忆、摘要与胶囊代行', /不得据压缩前的记忆执行/.test(manualRule) && /不得以摘要或胶囊代行正文/.test(manualRule));
  check('运行时手册与提示段同一口径：胶囊与原文窗口分工', /窗口已覆盖的近期最终回复可略写/.test(manualRule) && /窗口不含的过程与结论/.test(manualRule));
}
check('rubric 不超过 220 字', rubricText().length <= 220, String(rubricText().length));
check('rubric 含 fire 四条', /子任务完成/.test(rubricText()) && /即将切换阶段/.test(rubricText())
  && /噪声不少于 30%/.test(rubricText()) && /余量低于预计下一阶段增量/.test(rubricText()));
check('rubric 含 suppress 四条', /多步推导未落盘/.test(rubricText()) && /未解决的错误/.test(rubricText())
  && /上一条工具结果尚未消费/.test(rubricText()) && /距上次压缩不足 3 轮/.test(rubricText()));
check('旧次数换任提示文案已移除', !/换任前先把当前任务做到合适断点/.test(rotationPromptText({ score: 4, threshold: 3, reasons: [] })));

/* ---------------- 助手压缩前置校验（不设次数门槛） ---------------- */

const G = (o) => judgeAssistantCompact(Object.assign({
  sid: 'session-g', role: 'project', anchorPath: 'E:/x/anchor.md', anchorWritable: true,
  lockState: 'clean', inflight: false,
  pendingCompaction: false, pendingToolCalls: 1,
}, o || {}));
eq('全部条件齐备可压缩', G().ok, true);
eq('压缩次数不再拦助手入口', G({ compactionCount: 6, maxCompactions: 4 }).ok, true);
eq('未注入提示不再是条件', G({ lastTierPromptAt: 0 }).ok, true);
eq('交接更新时间不再是条件', G({ handoverMtimeMs: 0, handoverPath: '' }).ok, true);
eq('无锚点路径拒绝', G({ anchorPath: '' }).ok, false);
eq('锚点不可写拒绝', G({ anchorWritable: false }).ok, false);
check('锚点不可写给处置', /锚点不可写/.test(G({ anchorWritable: false }).reason)
  && /重试/.test(G({ anchorWritable: false }).reason), G({ anchorWritable: false }).reason);
eq('锁未闭合拒绝', G({ lockState: 'open' }).ok, false);
eq('进行中压缩拒绝', G({ inflight: true }).ok, false);
eq('助手闸门不校验未闭合工具调用', G({ pendingToolCalls: 2 }).ok, true);
eq('普通会话拒绝', G({ role: 'plain' }).ok, false);
check('闸门不再含旧两项', G().checks.every((c) => c.name !== '提示注入' && c.name !== '交接更新时间'), JSON.stringify(G().checks));
check('闸门含锚点且不含压缩计数', G().checks.some((c) => c.name === '锚点可写')
  && G().checks.every((c) => c.name !== '压缩计数'), JSON.stringify(G().checks));

/* ---------------- 约束抽取与探针 ---------------- */

const extracted = extractConstraints([
  { text: '不要修改配置文件。必须跑完自测；别删日志', seq: 3 },
  { text: '用户说「不要动 A 文件」后继续', seq: 5 },
  { text: '不要修改配置文件', seq: 7 },
  { text: '略', seq: 8 },
], { max: 8 });
eq('约束抽取保留最早顺序与去重', extracted.map((c) => c.text), ['不要修改配置文件', '必须跑完自测', '别删日志', '用户说「不要动 A 文件」后继续']);
eq('约束带来源序号', extracted[0].seq, 3);
const manyConstraints = Array.from({ length: 10 }, (_, i) => '必须完成第' + (i + 1) + '项验收').join('。');
eq('约束上限 8 条', extractConstraints([{ text: manyConstraints, seq: 1 }], { max: 8 }).length, 8);
eq('4 字约束保留', extractConstraints([{ text: '必须先做', seq: 1 }]).length, 1);
eq('3 字约束丢弃', extractConstraints([{ text: '必须做', seq: 1 }]).length, 0);
eq('120 字约束保留', extractConstraints([{ text: '不要' + '好'.repeat(118), seq: 1 }]).length, 1);
eq('121 字约束丢弃', extractConstraints([{ text: '不要' + '好'.repeat(119), seq: 1 }]).length, 0);

const cons = [{ text: '不要修改配置文件' }, { text: '必须跑完自测' }];
const probe = probeConstraints(['这里提到 不要修改配置文件，但没有提自测'], cons);
eq('探针命中 1 条', probe.kept, 1);
eq('探针缺失项按原文返回', probe.missing, ['必须跑完自测']);
const probeEmpty = probeConstraints([], cons);
eq('空文本时命中为 0', probeEmpty.kept, 0);
eq('空文本时全部缺失', probeEmpty.missing.length, 2);

/* ---------------- 压缩后胶囊 ---------------- */

const capsuleAnchor = {
  goal: '补齐部署脚本',
  status: '进行中',
  constraints: ['不要修改配置文件', '必须跑完自测'],
  facts: ['部署目录为 D:/ws/deploy'],
  decisions: ['采用 A 方案'],
  pending: ['补回滚分支', '同步文档'],
  files: ['D:/ws/deploy/run.ps1'],
  pointers: ['E:/x/PLAN.md'],
};
const capsule = renderCapsule({
  anchor: capsuleAnchor,
  anchorPath: 'E:/sessions/s1/dsh-handover/anchor.md',
  before: 100000,
  after: 45000,
  shadow: 55000,
  count: 2,
  max: 4,
  missing: ['必须跑完自测'],
});
check('胶囊不超过 4600 字', capsule.length <= 4600, String(capsule.length));
for (const head of ['[压缩完成·机制兜底]', '目标：', '约束（逐条原文）：', '近期关键字摘录：']) {
  check('机制胶囊含段 ' + head, capsule.indexOf(head) !== -1);
}
check('胶囊含前后 token 与次序', /压缩前 100K，压缩后 45K/.test(capsule) && /第 2 次/.test(capsule), capsule);
// D-171：压缩后读数未知时不填数，写明待下一轮校准。
const pendingCapsule = renderCapsule({
  anchor: capsuleAnchor,
  anchorPath: 'E:/a.md',
  before: 318789,
  after: null,
  shadow: 208891,
  count: 1,
  max: 4,
});
check('压缩后未知写待下一轮校准', pendingCapsule.indexOf('压缩后 待下一轮校准') !== -1, pendingCapsule);
check('压缩后未知不填缩减比例', pendingCapsule.indexOf('缩减 未核') !== -1, pendingCapsule);
check('机制胶囊不含锚点路径', capsule.indexOf('E:/sessions/s1/dsh-handover/anchor.md') === -1);
check('无摘录写（无）', capsule.indexOf('近期关键字摘录：（无）') !== -1, capsule);
check('缺失约束加原文标注', /必须跑完自测（以本行原文为准）/.test(capsule), capsule);
check('未缺失约束不加标注', !/不要修改配置文件（以本行原文为准）/.test(capsule));
check('默认渲染机制兜底', renderCapsule({ anchor: capsuleAnchor, anchorPath: 'E:/a.md' }).indexOf('[压缩完成·机制兜底]') === 0);

const assistantBody = '目标：补齐部署脚本\n已定方案：沿用 A 方案\n下一步：补回滚分支\n易错点：不得改动配置\n约束：不要修改配置文件\n原文位置：E:/x/PLAN.md';
const assistantCapsule = renderCapsule({
  source: 'assistant',
  body: assistantBody,
  anchorPath: 'E:/sessions/s1/dsh-handover/anchor.md',
  before: 100000,
  after: 45000,
  shadow: 55000,
  count: 2,
  max: 4,
});
check('助手胶囊抬头', assistantCapsule.indexOf('[压缩完成·助手胶囊]') === 0, assistantCapsule);
check('助手胶囊保留正文原样', assistantCapsule.indexOf(assistantBody) !== -1, assistantCapsule);
check('助手胶囊含压缩信息', /压缩前 100K，压缩后 45K/.test(assistantCapsule) && /第 2 次/.test(assistantCapsule));
check('助手胶囊含召回提示', assistantCapsule.indexOf('ho_status(view="recall", query="…")') !== -1, assistantCapsule);
check('助手胶囊不含机制约束段', assistantCapsule.indexOf('约束（逐条原文）：') === -1, assistantCapsule);
check('助手胶囊不做探针标记', assistantCapsule.indexOf('（以本行原文为准）') === -1);
check('标签可覆盖来源', renderCapsule({ label: '[压缩完成·助手胶囊]', body: '目标：测试' }).indexOf('[压缩完成·助手胶囊]') === 0);
const longExcerpt = '错误'.repeat(1200);
const longCapsule = renderCapsule({
  anchor: { goal: '目标', constraints: ['不要修改配置文件'] },
  excerpts: [longExcerpt, longExcerpt],
  anchorPath: 'E:/sessions/s1/dsh-handover/anchor.md',
  before: 100000,
  after: 45000,
  count: 1,
  max: 4,
});
check('超长胶囊不裁剪', longCapsule.split(longExcerpt).length - 1 === 2 && longCapsule.length > CAPSULE_RENDER_MAX_CHARS, String(longCapsule.length));
check('胶囊保留约束', longCapsule.indexOf('不要修改配置文件') !== -1);

// M-1：机制兜底按渲染上限裁剪，优先级为约束逐条原文在前，末尾写明省略条数。
{
  const meta = {};
  const capped = renderCapsule(Object.assign({
    anchor: { goal: '目标', constraints: ['不要修改配置文件', '不得联网'] },
    excerpts: Array.from({ length: 6 }, () => longExcerpt),
    anchorPath: 'E:/sessions/s1/dsh-handover/anchor.md',
    before: 100000, after: 45000, shadow: 55000, count: 1, max: 4,
    limit: CAPSULE_RENDER_MAX_CHARS,
  }), meta);
  check('机制兜底裁到上限内', capped.length <= CAPSULE_RENDER_MAX_CHARS, String(capped.length));
  check('裁剪后约束逐条全在', capped.indexOf('不要修改配置文件') !== -1 && capped.indexOf('不得联网') !== -1);
  check('裁剪回执标记', meta.trimmed === true && meta.rawChars > CAPSULE_RENDER_MAX_CHARS && meta.omitted > 0, JSON.stringify(meta));
  check('裁剪写明省略条数', /（已省略 \d+ 条摘录句，约束 2 条全保留）/.test(capped), capped.slice(-90));
}
// H-1：锚点丢弃在胶囊尾行留回执，且不被裁剪说明挤掉末行位置。
{
  const droppedCapsule = renderCapsule({
    anchor: { goal: '目标', constraints: ['约束一', '约束二'] },
    excerpts: ['下一步：补回滚分支'],
    anchorPath: 'E:/a.md',
    cfg: { constraintMax: 8 },
    dropped: { constraints: 1, facts: 0, decisions: 0 },
  });
  check('胶囊尾行报丢弃约束数', /已丢弃 1 条约束（上限 8 条，原文不保留）$/.test(droppedCapsule), droppedCapsule.slice(-60));
}

const kwEvents = [];
function kw(seq, turn, text, source) {
  kwEvents.push({ seq, type: 'user/message', data: { turn, content: [{ type: 'text', text }], source: source || { kind: 'user' } } });
}
kw(1, 1, '第一轮：普通叙述');
kw(2, 2, '待办：补回滚分支');
kw(3, 3, '普通叙述第二轮');
kw(4, 4, '路径 D:/ws/deploy/run.ps1');
kw(5, 5, '未完成：同步文档');
kw(6, 6, '错误：权限不足');
kw(7, 7, '异常：解压失败');
kw(8, 8, '下一步：复跑自检');
eq('关键词句按最近 6 轮抽取', extractKeywordSentences(kwEvents, { turns: 6 }),
  ['路径 D:/ws/deploy/run.ps1', '未完成：同步文档', '错误：权限不足', '异常：解压失败', '下一步：复跑自检']);
eq('抽不到关键词返回空', extractKeywordSentences([{ type: 'user/message', data: { turn: 1, content: [{ type: 'text', text: '普通叙述' }] } }]), []);
eq('插件注入消息跳过', extractKeywordSentences([{ type: 'user/message', data: { turn: 1, content: [{ type: 'text', text: '下一步：注入' }], source: { kind: 'dsh-handover' } } }]), []);

/* ---------------- 合成事件 ---------------- */

function ev(seq, type, data, time) {
  return { seq, type, time: time || 1794700000000 + seq * 1000, data };
}
function user(seq, text, time) {
  return ev(seq, 'user/message', { content: [{ type: 'text', text }], source: { kind: 'user' } }, time);
}
function say(seq, text, time) {
  return ev(seq, 'assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text }] } }, time);
}
function toolCall(seq, id, name, args) {
  return ev(seq, 'assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args || {}) }] } });
}
function toolResult(seq, callId, text, isError) {
  return ev(seq, 'tool/result', { turn: 1, step: 1, message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text }], isError: isError === true } });
}
function summary(seq, text, id) {
  return ev(seq, 'compaction/summary', { compactionId: id || ('c' + seq), summary: [{ type: 'text', text }] });
}

const RECORDS = [
  user(1, '目标：把部署脚本补齐。'),
  user(2, '已确认：部署目录为 D:/ws/deploy。'),
  say(3, '先读脚本。'),
  toolCall(4, 'call-1', 'read', { file_path: 'D:/ws/deploy/run.ps1' }),
  toolResult(5, 'call-1', '脚本内容', false),
  user(6, '下一步：补充回滚分支。'),
  toolCall(7, 'call-2', 'write', { file_path: 'D:/ws/deploy/run.ps1' }),
  toolResult(8, 'call-2', '写入失败：权限不足', true),
  toolResult(9, 'call-2', '写入失败：权限不足', true),
  summary(10, '## Primary Request and Intent\n- 补齐部署脚本与回滚分支。', 'c10'),
  user(20, '继续补回滚。'),
  summary(30, '## Current Work\n- 回滚分支已完成。', 'c30'),
];

/* ---------------- 换任评估的数据采集 ---------------- */

{
  const hostReminder = ev(101, 'user/message', {
    content: [{ type: 'text', text: '请换任' }],
    source: { kind: 'runtime-context' },
  });
  const realAsk = ev(102, 'user/message', {
    content: [{ type: 'text', text: '现在换任' }],
    source: { kind: 'user' },
  });
  const questionAsk = ev(103, 'user/message', {
    content: [{ type: 'text', text: '要不要换任？' }],
    source: { kind: 'user' },
  });
  const discussionAsk = ev(104, 'user/message', {
    content: [{ type: 'text', text: '把宏观的那四条判据都保留，然后以后的换任按照这些软机制来做综合触发。' }],
    source: { kind: 'user' },
  });
  eq('宿主提醒不进用户消息', collectSignals([hostReminder]).userMessages.length, 0);
  eq('宿主提醒不算用户换任要求', rotationRequestOf(collectSignals([hostReminder]).userMessages), false);
  eq('用户明确要求换任可识别', rotationRequestOf(collectSignals([realAsk]).userMessages), true);
  eq('讨论换任的问句不算要求', rotationRequestOf(collectSignals([questionAsk]).userMessages), false);
  eq('长段讨论换任不算要求', rotationRequestOf(collectSignals([discussionAsk]).userMessages), false);
  const call = (seq, name, args) => ev(seq, 'assistant/message', {
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 'call-' + seq, name, arguments: JSON.stringify(args) }] },
  });
  const rep = repeatStats(collectSignals([
    call(1, 'read', { path: 'a.txt' }),
    call(2, 'read', { path: 'a.txt' }),
    call(3, 'read', { path: 'a.txt' }),
  ]));
  eq('同工具同参数重复计数', rep.repeatCalls, 3);
  const longErr = 'Error: grep search failed: ' + 'x'.repeat(140) + 'pathA.kt';
  eq('长错误按完整文本区分不同文件', repeatStats({
    failures: [{ text: longErr }, { text: longErr.replace('pathA.kt', 'pathB.kt') }],
  }).repeatErrors, 1);
  eq('相同错误三次计 3 次', repeatStats({
    failures: [{ text: 'same error' }, { text: 'same error' }, { text: 'same error' }],
  }).repeatErrors, 3);
  const longBase = 'A'.repeat(500);
  eq('长错误后段不同不算同错', repeatStats(collectSignals([
    toolResult(1, 'c1', longBase + 'tail-one', true),
    toolResult(2, 'c2', longBase + 'tail-two', true),
  ])).repeatErrors, 1);
  eq('同一步骤并行读同一文件只计一次', repeatStats({
    fileReads: [
      { path: 'A.kt', seq: 1 }, { path: 'A.kt', seq: 1 }, { path: 'A.kt', seq: 1 },
    ],
  }).repeatFiles, 1);
  eq('跨三个步骤读同一文件计 3 次', repeatStats({
    fileReads: [{ path: 'A.kt', seq: 1 }, { path: 'A.kt', seq: 2 }, { path: 'A.kt', seq: 3 }],
  }).repeatFiles, 3);
  eq('同一步骤重复同工具同参只计一次', repeatStats({
    toolCalls: new Map([
      ['a', { name: 'read', arguments: { p: 1 }, seq: 1 }],
      ['b', { name: 'read', arguments: { p: 1 }, seq: 1 }],
    ]),
  }).repeatCalls, 1);
  const assessed = assessRotation([realAsk], {
    state: { shadowedTotal: 400000 },
    windowTokens: 200000,
    used: 1000,
    bands: PB,
    cfg: { roiFloor: 0.30 },
  });
  eq('用户要求换任经评估命中', assessed.hit, true);
  check('评估接入真实遮蔽累计与加分理由', assessed.score >= 4 && assessed.reasons.some((r) => /累计遮蔽/.test(r))
    && assessed.reasons.some((r) => /用户明确要求换任/.test(r)), JSON.stringify(assessed));
  eq('真实用户消息判定', isRealUserMessage(realAsk) && !isRealUserMessage(hostReminder), true);
}

/* ---------------- 段索引 ---------------- */

const segs = deriveSegments(RECORDS);
eq('段数为 2', segs.length, 2);
eq('第一段遮蔽事件数大于 0', segs[0].shadowedEvents > 0, true);
eq('第二段 token 大于 0', segs[1].tokens > 0, true);
eq('段标签非空', !!(segs[0].label && segs[1].label), true);
eq('段查询命中第一段', segmentForSeq(segs, 5).index, 1);
eq('段查询命中第二段', segmentForSeq(segs, 25).index, 2);
eq('段外返回 null', segmentForSeq(segs, 99), null);
eq('重复推导一致', JSON.stringify(deriveSegments(RECORDS)), JSON.stringify(segs));
eq('段汇总计数', segmentStats(segs).count, 2);
eq('两段不判增量比', gainRatio([{ shadowedEvents: 100 }, { shadowedEvents: 50 }]), null);
eq('三段增量比为本次除上次', Math.round(gainRatio([{ shadowedEvents: 100 }, { shadowedEvents: 200 }, { shadowedEvents: 50 }]) * 1000) / 1000, 0.25);
eq('上次遮蔽为零不判增量比', gainRatio([{ shadowedEvents: 100 }, { shadowedEvents: 0 }, { shadowedEvents: 5 }]), null);

/* ---------------- 正则防护 ---------------- */

eq('超长模式被拒', regexIssue('a'.repeat(201)).indexOf('超过 200') !== -1, true);
eq('嵌套量词被拒', regexIssue('(a+)+b').length > 0, true);
eq('合法模式可用', regexIssue('Handover'), '');

/* ---------------- 微快照 ---------------- */

const snap = extractSnapshot(RECORDS, { sid: 'session-selftest', ratio: 0.42 });
check('快照目标取最近一条用户消息', /部署脚本|回滚/.test(snap.goal), snap.goal);
check('快照已确认事实含确认行', snap.facts.some((f) => /已确认/.test(f)), JSON.stringify(snap.facts));
check('快照未决含失败工具', snap.pending.some((p) => /权限不足/.test(p)), JSON.stringify(snap.pending));
check('快照下一步取用户指令', /回滚分支/.test(snap.next), snap.next);
check('快照指针含文件路径', snap.pointers.some((p) => /run\.ps1/.test(p)), JSON.stringify(snap.pointers));
check('快照时刻带时区', /[+-]\d{4}$/.test(snap.moment), snap.moment);
const rendered = renderSnapshot(snap);
for (const h of ['## 1 目标', '## 2 已确认事实', '## 3 未决', '## 4 下一步', '## 5 指针', '## 6 时刻']) {
  check('快照渲染含 ' + h, rendered.indexOf(h) !== -1);
}
eq('快照可重复', JSON.stringify(extractSnapshot(RECORDS, { sid: 'session-selftest', ratio: 0.42 })), JSON.stringify(snap));
const blank = extractSnapshot([], { sid: 'session-empty' });
eq('空日志目标占位', blank.goal, '未核，待确认');
const withEnvelope = RECORDS.concat([{
  type: 'user/message', seq: 900, time: Date.now(),
  data: { content: [{ type: 'text', text: '【peer-link session-x】回一个字：在。' }] },
}]);
const snapEnv = extractSnapshot(withEnvelope, { sid: 'session-env' });
check('快照跳过包装消息', snapEnv.goal.indexOf('peer-link') === -1, snapEnv.goal);
const scoped = extractSnapshot(RECORDS, { sid: 'session-scope', sinceSeq: 999 });
eq('段后无事件时目标占位', scoped.goal, '未核，待确认');
eq('空日志下一步占位', blank.next, '未核，待确认');
eq('空日志指针占位', blank.pointers, ['未核，待确认']);
eq('空日志时刻占位', blank.moment, '未核，待确认');

const sem = await maybeSemanticSnapshot(null, snap, { bypassModel: false });
eq('默认配置旁路零调用', sem.used, false);
eq('默认配置调用计数为零', bypassCount(), 0);
{
  const fakeLlm = { chat: async () => ({ text: '旁路摘要' }) };
  resetBypassCount();
  const on = await maybeSemanticSnapshot({ llm: fakeLlm }, snap, { bypassModel: true, bypassModelMaxChars: 200 }, 'milestone');
  eq('开启后里程碑触发一次', on.used, true);
  eq('旁路摘要限 200 字', on.text, '旁路摘要');
  eq('旁路调用计数为一', bypassCount(), 1);
  const skip = await maybeSemanticSnapshot({ llm: fakeLlm }, snap, { bypassModel: true }, '');
  eq('触发类别不在三类内则跳过', skip.used, false);
  eq('跳过不增加调用计数', bypassCount(), 1);
  const fail = await maybeSemanticSnapshot({ llm: { chat: async () => { throw new Error('boom'); } } }, snap, { bypassModel: true }, 'repeat');
  eq('旁路失败已调用但回退', fail.used, true);
  eq('旁路失败文本为空', fail.text, '');
  const noLlm = await maybeSemanticSnapshot(null, snap, { bypassModel: true }, 'milestone');
  eq('llm 不可用不调用', noLlm.used, false);
  resetBypassCount();
}

/* ---------------- 检索 ---------------- */

const lit = search(RECORDS, { query: '权限不足', mode: 'literal' });
check('字面召回命中失败结果', lit.hits.some((h) => h.seq === 8 && h.isError), JSON.stringify(lit.hits.map((h) => h.seq)));
eq('字面召回带段归属', lit.hits[0].segment.index, 1);
check('命中带前后三行', lit.hits[0].excerpt.lines.length >= 1, String(lit.hits[0].excerpt.lines.length));
const bm = search(RECORDS, { query: '回滚分支', mode: 'bm25' });
check('分词召回命中摘要', bm.hits.length > 0, String(bm.hits.length));
const st = search(RECORDS, { query: '', mode: 'structural', filter: 'type:tool/result, error:true' });
eq('结构过滤只留失败结果', st.hits.length === 1 && st.hits[0].seqs.sort((a, b) => a - b), [8, 9]);
const empty = search(RECORDS, { query: '完全不存在的词组xyz', mode: 'literal' });
eq('空结果没有命中', empty.total, 0);
check('空结果给候选段', !empty.suggestion || empty.suggestion.segments.length >= 0);
check('空结果给建议关键词', empty.suggestion && Array.isArray(empty.suggestion.keywords), JSON.stringify(empty.suggestion));
const bad = search(RECORDS, { query: '(a+)+$', mode: 'regex' });
eq('回溯模式被拒后空结果', bad.total, 0);
const aroundMid = aroundEvents(RECORDS, 5, 3);
eq('around 命中中心事件', aroundMid.found, true);
eq('around 中部前后各三条', aroundMid.events.length, 7);
eq('around 中心标记唯一', aroundMid.events.filter((e) => e.center).length, 1);
const aroundHead = aroundEvents(RECORDS, 1, 3);
eq('around 头部按边界截断', aroundHead.events.length, 4);
eq('around 头部中心为首条', aroundHead.events[0].center, true);
const aroundMissing = aroundEvents(RECORDS, 999, 3);
eq('around 序号不存在不返回事件', [aroundMissing.found, aroundMissing.events.length], [false, 0]);
const aroundNoRadius = aroundEvents(RECORDS, 5, 0);
check('around 半径为零只返回中心事件', aroundNoRadius.events.length === 1 && aroundNoRadius.events[0].center === true, JSON.stringify(aroundNoRadius.events.map((e) => e.seq)));
const cachedCalls = new Map([['call-2', { name: 'write', arguments: {}, seq: 7 }]]);
const aroundCached = aroundEvents(RECORDS, 8, 0, cachedCalls);
check('around 可复用调用映射', aroundCached.events[0].tool === 'write', JSON.stringify(aroundCached.events[0]));

/* ---------------- 检索：全量计数、合并、顺序与查询语法 ---------------- */

const mergedLit = search(RECORDS, { query: '权限不足', mode: 'literal' });
eq('重复命中合并为一组', mergedLit.groups.length, 1);
eq('合并组出现次数', mergedLit.groups[0].count, 2);
eq('合并组序号升序', mergedLit.groups[0].seqs, [8, 9]);
eq('合并组代表取最早', mergedLit.groups[0].seq, 8);
eq('全量命中数为唯一事件数', mergedLit.matched, 2);
eq('返回组数小于命中数', mergedLit.returned, 1);
eq('total 与 matched 同值', mergedLit.total, mergedLit.matched);
eq('分路全量计数', mergedLit.perRoute.literal, 2);

const timeOrder = search(RECORDS, { query: '回滚', mode: 'literal' });
const timeSeqs = timeOrder.hits.map((h) => h.firstSeq);
eq('默认按时间顺序', timeSeqs, timeSeqs.slice().sort((a, b) => a - b));
eq('默认顺序字段', timeOrder.order, 'time');

const ORDER_RECORDS = [
  user(1, '回滚分支 补丁'),
  user(2, '回滚分支与补丁'),
  user(3, '回滚分支 补丁 追加'),
];
const relOrder = search(ORDER_RECORDS, { query: '回滚分支 补丁', mode: 'literal', order: 'relevance' });
eq('相关度顺序按分数降序', relOrder.hits.map((h) => h.seq), [1, 3, 2]);
eq('相关度顺序字段', relOrder.order, 'relevance');
const timeOrder2 = search(ORDER_RECORDS, { query: '回滚分支 补丁', mode: 'literal' });
eq('时间顺序按首次出现', timeOrder2.hits.map((h) => h.seq), [1, 2, 3]);

const cutRes = search(RECORDS, { query: '回滚', mode: 'literal', limit: 1 });
check('截断时全量命中大于返回组数', cutRes.matched > cutRes.returned && cutRes.returned === 1, JSON.stringify([cutRes.matched, cutRes.returned]));

const orHits = search(RECORDS, { query: '权限不足|回滚分支', mode: 'literal' });
const orSeqs = orHits.groups.reduce((a, g) => a.concat(g.seqs), []);
check('竖线表示或', orSeqs.indexOf(8) !== -1 && orSeqs.indexOf(6) !== -1, JSON.stringify(orSeqs));

const negHits = search(RECORDS, { query: '回滚 -部署', mode: 'literal' });
const negSeqs = negHits.groups.reduce((a, g) => a.concat(g.seqs), []);
check('减号排除含排除词的命中', negSeqs.length > 0 && negSeqs.indexOf(10) === -1, JSON.stringify(negSeqs));

const reqHits = search(RECORDS, { query: '回滚 +分支', mode: 'bm25' });
const reqSeqs = reqHits.groups.reduce((a, g) => a.concat(g.seqs), []);
check('加号必含', reqSeqs.length > 0 && reqSeqs.indexOf(20) === -1, JSON.stringify(reqSeqs));

const PHRASE_RECORDS = [
  user(1, '目标：回滚 分支完成'),
  user(2, '目标：回滚分支完成'),
];
const phraseHits = search(PHRASE_RECORDS, { query: '"回滚 分支"', mode: 'literal' });
eq('引号内按短语匹配', phraseHits.groups.map((g) => g.seq), [1]);
const brokenQuery = search(RECORDS, { query: '"未闭合', mode: 'literal' });
eq('语法解析失败不抛异常', brokenQuery.matched, 0);

check('空结果提示结构模式或去排除词', !!(empty.suggestion && /structural/.test(empty.suggestion.hint || '') && /排除词/.test(empty.suggestion.hint || '')), JSON.stringify(empty.suggestion));

/* ---------------- 检索：消息序号、区间读取、过滤硬约束与查询放宽 ---------------- */

const msgSlice = readMessages(RECORDS, { from: 8, to: 10 });
check('消息区间命中三条', msgSlice.ok && msgSlice.count === 3 && msgSlice.messages.map((m) => m.seq).join(',') === '8,9,10', JSON.stringify(msgSlice.messages.map((m) => m.seq)));
eq('消息读取带消息序号', msgSlice.messages[0].msg, 8);
eq('消息序号从 1 起', readMessages(RECORDS, { from: 1 }).messages[0].type, 'user/message');
eq('负值从末尾倒数', readMessages(RECORDS, { from: -1 }).messages[0].seq, 30);
const pagedSlice = readMessages(RECORDS, { from: 8, to: 10, limit: 2 });
eq('区间分页返回条数与更多标记', [pagedSlice.count, pagedSlice.more, pagedSlice.end], [2, true, 9]);
eq('消息序号越界给 range', readMessages(RECORDS, { from: 99 }).reason, 'range');
eq('消息序号为零给 invalid', readMessages(RECORDS, { from: 0 }).reason, 'invalid');
eq('消息区间起止倒置给 order', readMessages(RECORDS, { from: 10, to: 8 }).reason, 'order');
check('消息读取保留全文', readMessages(RECORDS, { from: 8 }).messages[0].text === '写入失败：权限不足', readMessages(RECORDS, { from: 8 }).messages[0].text);
eq('检索返回消息总数', lit.totalMessages, 12);
eq('命中带消息序号', lit.hits[0].msg, 8);
eq('合并组带消息序号数组', lit.groups[0].msgs, [8, 9]);

const userOnly = search(RECORDS, { query: '回滚', mode: 'literal', filter: 'type:user/message' });
check('filter 作为硬约束与 query 同用', userOnly.matched > 0 && userOnly.hits.every((h) => h.type === 'user/message'), JSON.stringify(userOnly.hits.map((h) => [h.seq, h.type])));
const msgRangeFilter = search(RECORDS, { query: '回滚', mode: 'literal', filter: 'msg:6-11' });
check('filter 支持 msg 闭区间', msgRangeFilter.matched > 0 && msgRangeFilter.hits.every((h) => h.msg >= 6 && h.msg <= 11), JSON.stringify(msgRangeFilter.hits.map((h) => h.msg)));
const seqRangeFilter = search(RECORDS, { query: '', mode: 'structural', filter: 'seq:8-9' });
eq('filter 支持 seq 闭区间', seqRangeFilter.matched, 2);
const realUserOnly = search(RECORDS, { query: '', mode: 'structural', filter: 'user:true' });
check('filter 支持真实用户消息', realUserOnly.matched === 4, JSON.stringify(realUserOnly.hits.map((h) => h.seq)));
const turnNull = search(RECORDS, { query: '', mode: 'structural', filter: 'turn:0' });
eq('turn 过滤不把空轮次当作 0', turnNull.matched, 0);
const injectedRecords = [
  user(1, '真实用户输入'),
  ev(2, 'user/message', { content: [{ type: 'text', text: '宿主注入上下文' }], source: { kind: 'runtime-context' } }),
];
const injectedReal = search(injectedRecords, { query: '', mode: 'structural', filter: 'user:true' });
check('user 过滤排除宿主注入消息', injectedReal.matched === 1 && injectedReal.hits[0].seq === 1, JSON.stringify(injectedReal.hits.map((h) => h.seq)));
const rxFiltered = search(RECORDS, { query: '写入失败', mode: 'regex', filter: 'seq:8' });
eq('正则模式同样受 filter 约束', rxFiltered.matched, 1);

const APP_RECORDS = [user(1, '第一条'), user(2, '第二条')];
search(APP_RECORDS, { query: '第一条', mode: 'literal', session_id: 'session-append-selftest' });
APP_RECORDS.push(user(3, '第三条新增内容'));
const appRes = search(APP_RECORDS, { query: '第三条', mode: 'literal', session_id: 'session-append-selftest' });
check('增量追加后消息序号延续', appRes.totalMessages === 3 && appRes.hits[0].msg === 3 && appRes.hits[0].seq === 3, JSON.stringify([appRes.totalMessages, appRes.hits[0] && appRes.hits[0].msg]));
const appRead = readMessages(APP_RECORDS, { from: 3, session_id: 'session-append-selftest' });
check('增量追加后正文读取一致', appRead.ok && appRead.messages[0].text === '第三条新增内容', JSON.stringify(appRead.messages && appRead.messages[0] && appRead.messages[0].text));

const relaxedRes = search(RECORDS, { query: '+回滚 +不存在的词xyz', mode: 'auto' });
check('auto 对必含约束无命中时放宽一次', relaxedRes.relaxed === true && relaxedRes.matched > 0 && /relaxed/.test(relaxedRes.route), JSON.stringify([relaxedRes.relaxed, relaxedRes.route, relaxedRes.matched]));
eq('显式 bm25 不自动放宽', search(RECORDS, { query: '+回滚 +不存在的词xyz', mode: 'bm25' }).matched, 0);
eq('常规命中不标记放宽', mergedLit.relaxed, false);

/* ---------------- 回填合并 ---------------- */

const homeBak = { u: process.env.USERPROFILE, h: process.env.HOME };
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-handover-selftest-'));
process.env.USERPROFILE = tmpHome;
process.env.HOME = tmpHome;

/* ---------------- 单文件缓存：同长度同刻度改写 ---------------- */

const lazyDir = path.join(tmpHome, 'lazy');
fs.mkdirSync(lazyDir, { recursive: true });
const lazyFile = path.join(lazyDir, 's.json');
const lazyTick = new Date(1794700000000);
fs.writeFileSync(lazyFile, '{"v":"aa"}', 'utf8');
fs.utimesSync(lazyFile, lazyTick, lazyTick);
eq('单文件缓存首次读取', readJsonFileLazy(lazyDir, ['s']).data.v, 'aa');
fs.writeFileSync(lazyFile, '{"v":"bb"}', 'utf8');
fs.utimesSync(lazyFile, lazyTick, lazyTick);
eq('同长度同 mtime 改写读到新值', readJsonFileLazy(lazyDir, ['s']).data.v, 'bb');

/* ---------------- 会话内存储：位置、暂存、兼容与保留上限 ---------------- */

const sidStore = 'session-store-selftest';
const sessDir = path.join(tmpHome, '.dsh', 'sessions', 'slug', sidStore);
fs.mkdirSync(sessDir, { recursive: true });
fs.writeFileSync(path.join(sessDir, 'session.v4.jsonl.zstd'), '');
const sweep = writeSessionState(sidStore, { compactions: 2, notified: { 25: 1 } });
check('状态写入会话目录', sweep.path.indexOf(path.join(sidStore, 'dsh-handover', 'state.json')) !== -1, sweep.path);
eq('状态读回计数', readSessionState(sidStore).compactions, 2);
const sweepAgain = writeSessionState(sidStore, { compactions: 2, notified: { 25: 1 } });
eq('状态未变化不重复写盘', sweepAgain.written, false);
const snapPath = writeSnapshot({
  sid: sidStore, goal: '目标', facts: ['事实'], pending: ['未决'], next: '下一步',
  pointers: ['E:/x'], moment: '2026-11-17 10:00 +0800', atMs: 1794700000000,
}).path;
check('快照写入会话目录', snapPath.indexOf(path.join(sidStore, 'dsh-handover')) !== -1, snapPath);
check('旧位置不再写入', !fs.existsSync(path.join(tmpHome, '.dsh', 'storages', 'dsh-handover.snapshots', sidStore)));
check('存储清单落在会话目录', storeInfo(sidStore).dir === storeDirFor(sidStore) && storeInfo(sidStore).staged === false);
fs.rmSync(sessDir, { recursive: true, force: true });
check('删除会话目录后产物无残留', !fs.existsSync(path.join(sessDir, 'dsh-handover')));
check('删除后读回空状态', readSessionState(sidStore).compactions === 0);

// 暂存：会话目录未就绪时写入插件自有目录，就绪后迁入。
const sidStaged = 'session-staged-selftest';
const stagedDir = path.join(tmpHome, '.dsh', 'storages', 'dsh-handover.staging', sidStaged);
const stagedWrite = writeSessionState(sidStaged, { compactions: 1 });
eq('会话目录未就绪时标记暂存', stagedWrite.staged, true);
check('暂存目录内已有状态文件', fs.existsSync(path.join(stagedDir, 'state.json')), stagedWrite.path);
eq('存储清单标记暂存', storeInfo(sidStaged).staged, true);
const stagedSess = path.join(tmpHome, '.dsh', 'sessions', 'slug', sidStaged);
fs.mkdirSync(stagedSess, { recursive: true });
fs.writeFileSync(path.join(stagedSess, 'session.v4.jsonl.zstd'), '');
const promotedWrite = writeSessionState(sidStaged, { compactions: 2 });
eq('会话目录就绪后写入会话目录', promotedWrite.staged, false);
check('暂存状态已迁入会话目录', fs.existsSync(path.join(stagedSess, 'dsh-handover', 'state.json')));
check('暂存目录不再保留状态文件', !fs.existsSync(path.join(stagedDir, 'state.json')));
fs.rmSync(stagedDir, { recursive: true, force: true });
fs.rmSync(stagedSess, { recursive: true, force: true });

// 兼容：旧位置文件复制进会话目录，旧文件保留，每会话只处理一次。
const sidCompat = 'session-compat-selftest';
const compatLegacy = path.join(tmpHome, '.dsh', 'storages', 'dsh-handover.snapshots', sidCompat);
const compatSess = path.join(tmpHome, '.dsh', 'sessions', 'slug', sidCompat);
fs.mkdirSync(compatLegacy, { recursive: true });
fs.writeFileSync(path.join(compatLegacy, 'micro_x.md'), '旧快照');
fs.mkdirSync(compatSess, { recursive: true });
fs.writeFileSync(path.join(compatSess, 'session.v4.jsonl.zstd'), '');
const adopted = adoptLegacyStore(sidCompat);
eq('旧位置产物复制成功', adopted.adopted, ['micro_x.md']);
check('旧位置产物已在会话目录', fs.existsSync(path.join(compatSess, 'dsh-handover', 'micro_x.md')));
check('旧位置文件仍保留', fs.existsSync(path.join(compatLegacy, 'micro_x.md')));
eq('同会话不重复处理', adoptLegacyStore(sidCompat).adopted, []);
fs.rmSync(compatLegacy, { recursive: true, force: true });
fs.rmSync(compatSess, { recursive: true, force: true });

// 微快照保留上限：连续写 10 份只留最近 8 份。
const sidKeep = 'session-snap-keep-selftest';
const keepSess = path.join(tmpHome, '.dsh', 'sessions', 'slug', sidKeep);
fs.mkdirSync(keepSess, { recursive: true });
fs.writeFileSync(path.join(keepSess, 'session.v4.jsonl.zstd'), '');
for (let i = 0; i < 10; i++) {
  writeSnapshot({
    sid: sidKeep, goal: '目标', facts: ['事实'], pending: ['未决'], next: '下一步',
    pointers: ['E:/x'], moment: '2026-11-17 10:00 +0800', atMs: 1794700000000 + i * 1000,
  });
}
eq('微快照只保留最近 8 份', listSnapshots(sidKeep).count, 8);
fs.rmSync(keepSess, { recursive: true, force: true });

// L-3：同一秒写 10 份时按完整时间戳排序，保新删旧（字典序会把 _10 排到 _2 前面）。
const sidSame = 'session-snap-same-second-selftest';
const sameSess = path.join(tmpHome, '.dsh', 'sessions', 'slug', sidSame);
fs.mkdirSync(sameSess, { recursive: true });
fs.writeFileSync(path.join(sameSess, 'session.v4.jsonl.zstd'), '');
for (let i = 0; i < 10; i += 1) {
  writeSnapshot({
    sid: sidSame, goal: '目标', facts: ['事实'], pending: ['未决'], next: '下一步',
    pointers: ['E:/x'], moment: '2026-11-17 10:00 +0800', atMs: 1794700000500,
  });
}
const sameNames = fs.readdirSync(path.join(sameSess, 'dsh-handover')).filter((n) => /^micro_/.test(n));
eq('同秒 10 份只留 8 份', sameNames.length, 8);
check('同秒保新：第 10 份仍在', sameNames.some((n) => /_10\.md$/.test(n)), sameNames.join(','));
check('同秒删旧：第 1 份与第 2 份已删', !sameNames.some((n) => /_500\.md$/.test(n)) && !sameNames.some((n) => /_2\.md$/.test(n)), sameNames.join(','));
eq('同秒最近一份为第 10 份', listSnapshots(sidSame).latest, sameNames.sort().find((n) => /_10\.md$/.test(n)));
fs.rmSync(sameSess, { recursive: true, force: true });

/* ---------------- 锚点合并 ---------------- */

const anchorSid = 'session-anchor-selftest';
const anchorSessDir = path.join(tmpHome, '.dsh', 'sessions', 'slug', anchorSid);
fs.mkdirSync(anchorSessDir, { recursive: true });
fs.writeFileSync(path.join(anchorSessDir, 'session.v4.jsonl.zstd'), '');
const a1 = mergeAnchor(anchorSid, { goal: '做 X', status: '进行中', constraints: ['不要改 A', '必须跑测试'], pending: ['P1'] });
check('锚点首次创建于会话目录', a1.path.indexOf(path.join(anchorSid, 'dsh-handover', 'anchor.md')) !== -1, a1.path);
check('锚点文件存在', readAnchor(anchorSid).exists);
const anchorHeads = ['## 目标', '## 状态', '## 约束', '## 已确认事实', '## 决策', '## 未完成', '## 文件', '## 指针'];
check('锚点固定节齐全', anchorHeads.every((h) => readAnchor(anchorSid).text.indexOf(h) !== -1), readAnchor(anchorSid).text.slice(0, 80));
check('锚点返回 token 数', Number.isFinite(a1.tokens) && a1.tokens > 0, String(a1.tokens));
eq('锚点首次约束', a1.sections.constraints, ['不要改 A', '必须跑测试']);
const a2 = mergeAnchor(anchorSid, { constraints: ['不要改 A', '只能改 B'] });
eq('锚点约束追加去重', a2.sections.constraints, ['不要改 A', '必须跑测试', '只能改 B']);
check('.bak 已生成', fs.existsSync(a1.path + '.bak'));
const a3 = mergeAnchor(anchorSid, { pending: ['P2'] });
eq('pending 有值则替换', a3.sections.pending, ['P2']);
eq('未传 goal 时沿用旧值', a3.sections.goal, '做 X');

const trimSid = 'session-anchor-trim-selftest';
const trimDir = path.join(tmpHome, '.dsh', 'sessions', 'slug', trimSid);
fs.mkdirSync(trimDir, { recursive: true });
fs.writeFileSync(path.join(trimDir, 'session.v4.jsonl.zstd'), '');
const trimConstraints = Array.from({ length: 8 }, (_, i) => '必须保留约束第' + i + '条');
const a4 = mergeAnchor(trimSid, {
  constraints: trimConstraints,
  facts: ['很长的已确认事实'.repeat(40)],
  decisions: ['很长的决策理由'.repeat(40)],
  pending: ['很长的未完成事项'.repeat(40)],
}, { anchorMaxTokens: 60, constraintMax: 8 });
eq('约束不被裁剪', a4.sections.constraints.length, 8);
check('约束仍可在正文找到', readAnchor(trimSid).text.indexOf(trimConstraints[7]) !== -1);
check('事实全部保留', a4.sections.facts.length === 1, JSON.stringify(a4.sections.facts.map((x) => x.length)));
check('未完成全部保留', a4.sections.pending.length === 1);
check('锚点超预算已标记', a4.overBudget === true);

// H-1：约束超上限要计数回执，事实与决策各按 12 条计，重复项不算丢弃。
const dropSid = 'session-anchor-drop-selftest';
const dropDir = path.join(tmpHome, '.dsh', 'sessions', 'slug', dropSid);
fs.mkdirSync(dropDir, { recursive: true });
fs.writeFileSync(path.join(dropDir, 'session.v4.jsonl.zstd'), '');
const nineConstraints = Array.from({ length: 9 }, (_, i) => '硬约束第' + i + '条');
const a5 = mergeAnchor(dropSid, { constraints: nineConstraints }, { constraintMax: 8 });
eq('约束超上限只留 8 条', a5.sections.constraints.length, 8);
eq('约束丢弃计数', a5.dropped.constraints, 1);
eq('事实与决策无丢弃', [a5.dropped.facts, a5.dropped.decisions], [0, 0]);
const a6 = mergeAnchor(dropSid, { constraints: ['硬约束第8条', '硬约束第8条'] }, { constraintMax: 8 });
eq('同一被挡项只计一次', a6.dropped.constraints, 1);

// L-5：备份按代数轮转，连续写 4 次留最近 3 代。
const bakSid = 'session-anchor-bak-selftest';
const bakDir = path.join(tmpHome, '.dsh', 'sessions', 'slug', bakSid);
fs.mkdirSync(bakDir, { recursive: true });
fs.writeFileSync(path.join(bakDir, 'session.v4.jsonl.zstd'), '');
const bakFile = path.join(bakDir, 'dsh-handover', 'anchor.md');
for (let i = 1; i <= 4; i += 1) mergeAnchor(bakSid, { goal: '第' + i + '代目标' });
for (const gen of ['', '.2', '.3']) {
  check('备份第 ' + (gen || '1') + ' 代存在', fs.existsSync(bakFile + '.bak' + gen));
}
check('备份一代为上一版正文', fs.readFileSync(bakFile + '.bak', 'utf8').indexOf('第3代目标') !== -1);
check('备份二代为上两版正文', fs.readFileSync(bakFile + '.bak.2', 'utf8').indexOf('第2代目标') !== -1);
check('备份三代为最早一版正文', fs.readFileSync(bakFile + '.bak.3', 'utf8').indexOf('第1代目标') !== -1);

process.env.USERPROFILE = homeBak.u || '';
process.env.HOME = homeBak.h || '';
fs.rmSync(tmpHome, { recursive: true, force: true });

/* ---------------- 工具输出上限 ---------------- */

const NL2 = String.fromCharCode(10);
const small = ['a', 'b', 'c'].join(NL2);
eq('上限内原样返回', capText(small, { maxLines: 10 }), small);
const big = Array.from({ length: 700 }, (_, i) => 'line-' + (i + 1)).join(NL2);
const cut = capText(big, { maxLines: 600, hint: '续读：给 offset=601。' });
check('超限截断报总行数', cut.indexOf('全文 700 行') !== -1, cut.slice(-60));
check('超限只返回前 600 行', /line-600/.test(cut) && !/line-601/.test(cut));
check('截断提示含续读引导', cut.indexOf('续读') !== -1);
const ranged = capText(big, { maxLines: 600, offset: 601, limit: 50 });
check('定向放行不截断', ranged.indexOf('line-601') !== -1 && ranged.indexOf('line-650') !== -1 && ranged.indexOf('line-651') === -1);
check('范围返回带总行数', ranged.indexOf('共 700 行') !== -1, ranged.slice(-40));
check('交接读取上限 600 行', HANDOVER_MAX_LINES === 600);
const beyond = capText(big, { offset: 900 });
check('起点超出全文给提示', beyond.indexOf('超出全文') !== -1, beyond);

/* ---------------- 身份互转布局 ---------------- */

const idWs = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-handover-id-'));
const idMeta = path.join(idWs, '_Project_Meta');
fs.mkdirSync(path.join(idWs, '_Control_Center', 'records'), { recursive: true });
fs.mkdirSync(idMeta, { recursive: true });
fs.writeFileSync(path.join(idMeta, 'Registry.md'),
  '# 项目清单' + '\n\n## 项目清单\n\n| 项目 | 库根 | 元数据 | 状态 | 交接 | 备注 | 更新 | 类型 |\n|---|---|---|---|---|---|---|---|\n', 'utf8');
const miscDir = path.join(idWs, '_Misc', 'tasks', 'T');
fs.mkdirSync(path.join(miscDir, 'Docs'), { recursive: true });
fs.writeFileSync(path.join(miscDir, 'task.profile.json'), JSON.stringify({ schema: 1, kind: 'general', root: '_Misc/tasks/T' }), 'utf8');
fs.writeFileSync(path.join(miscDir, 'Handover.md'), '# 交接\n', 'utf8');
fs.writeFileSync(path.join(miscDir, 'System.md'), '- 库根：_Misc/tasks/T\n', 'utf8');
fs.writeFileSync(path.join(miscDir, 'Project_Overview.md'), '# 总览\n', 'utf8');
fs.writeFileSync(path.join(miscDir, 'RULES.md'), '# 规则\n', 'utf8');
migrateIdentity({ ws: idWs, prev: { role: 'misc', task: 'T' }, next: { role: 'project', project: 'P' }, mode: 'auto' });
const pMeta = path.join(idMeta, 'P');
const pLib = path.join(idWs, 'Projects', 'P', 'P库');
check('杂项转项目：交接进元数据目录', isFile(path.join(pMeta, 'Handover.md')));
check('杂项转项目：体系进元数据目录', isFile(path.join(pMeta, 'System.md')));
check('杂项转项目：总览进元数据目录', isFile(path.join(pMeta, 'Project_Overview.md')));
check('杂项转项目：库内容进库目录', isFile(path.join(pLib, 'RULES.md')));
check('杂项转项目：库根不留交接', !isFile(path.join(pLib, 'Handover.md')));
check('杂项转项目：库根不留档案', !isFile(path.join(pLib, 'task.profile.json')));
const pProf = JSON.parse(fs.readFileSync(path.join(pMeta, 'project.profile.json'), 'utf8'));
check('杂项转项目：档案根改为项目根', pProf.root === 'Projects/P', JSON.stringify(pProf));
const pSys = fs.readFileSync(path.join(pMeta, 'System.md'), 'utf8');
check('杂项转项目：体系正文不机械改写', pSys.indexOf('_Misc/tasks/T') !== -1, pSys);
migrateIdentity({ ws: idWs, prev: { role: 'project', project: 'P' }, next: { role: 'misc', task: 'T2' }, mode: 'auto' });
const t2 = path.join(idWs, '_Misc', 'tasks', 'T2');
check('项目转杂项：交接进任务目录', isFile(path.join(t2, 'Handover.md')));
check('项目转杂项：库内容随迁', isFile(path.join(t2, 'RULES.md')));
check('项目转杂项：拆掉库包装层', !isDir(path.join(t2, 'P库')));
check('项目转杂项：体系进任务目录', isFile(path.join(t2, 'System.md')));
const t2Prof = JSON.parse(fs.readFileSync(path.join(t2, 'task.profile.json'), 'utf8'));
check('项目转杂项：档案根改为任务根', t2Prof.root === '_Misc/tasks/T2', JSON.stringify(t2Prof));
migrateIdentity({ ws: idWs, prev: { role: 'misc', task: 'T2' }, next: { role: 'project', project: 'P2' }, mode: 'auto' });
const p2Lib = path.join(idWs, 'Projects', 'P2', 'P2库');
check('来回转换：库内容只套一层', isFile(path.join(p2Lib, 'RULES.md')) && !isDir(path.join(p2Lib, 'P2库')));
check('来回转换：档案回元数据目录', isFile(path.join(idMeta, 'P2', 'Handover.md')));

// 目标目录只剩备份（*.bak）时不算被占用：跳过备份的往返转换后仍能迁回。
fs.mkdirSync(path.join(idWs, '_Misc', 'tasks', 'T3'), { recursive: true });
fs.writeFileSync(path.join(idWs, '_Misc', 'tasks', 'T3', 'System.md.bak'), 'old', 'utf8');
let bakErr = '';
try {
  migrateIdentity({ ws: idWs, prev: { role: 'project', project: 'P2' }, next: { role: 'misc', task: 'T3' }, mode: 'auto' });
} catch (e) { bakErr = String(e && e.message ? e.message : e); }
check('目标仅有 .bak 时允许迁入', !bakErr, bakErr);
check('仅有 .bak 的目标迁入后交接到位', isFile(path.join(idWs, '_Misc', 'tasks', 'T3', 'Handover.md')));
check('目标里的 .bak 原样保留', isFile(path.join(idWs, '_Misc', 'tasks', 'T3', 'System.md.bak')));
fs.rmSync(idWs, { recursive: true, force: true });

/* ---------------- 身份互转：前置检查失败不动文件 ---------------- */

{
  // 名册里已有目标类别键时，互转必须在移动前失败：源目录、目标目录、登记表与快照都不动。
  const cfWs = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-handover-id-conflict-'));
  const cfSrc = path.join(cfWs, '_Misc', 'tasks', 'TC');
  fs.mkdirSync(path.join(cfWs, '_Control_Center', 'records'), { recursive: true });
  fs.mkdirSync(cfSrc, { recursive: true });
  fs.writeFileSync(path.join(cfSrc, 'Handover.md'), '# 交接\n', 'utf8');
  const cfOffice = path.join(cfWs, '_Control_Center', 'records', 'Office.json');
  const cfOfficeText = JSON.stringify({
    version: 1,
    lineages: {
      TC: { kind: 'misc', task: 'TC', current: null, history: [] },
      P9: { kind: 'project', project: 'P9', current: null, history: [] },
    },
  }, null, 2);
  fs.writeFileSync(cfOffice, cfOfficeText, 'utf8');
  let cfMsg = '';
  try {
    migrateIdentity({ ws: cfWs, prev: { role: 'misc', task: 'TC' }, next: { role: 'project', project: 'P9' }, mode: 'auto' });
  } catch (e) { cfMsg = String(e && e.message ? e.message : e); }
  check('目标名册键已存在时互转报错', /名册里已有/.test(cfMsg), cfMsg);
  check('互转失败源目录仍在', isDir(cfSrc) && isFile(path.join(cfSrc, 'Handover.md')));
  check('互转失败不建目标目录', !isDir(path.join(cfWs, 'Projects', 'P9')));
  check('互转失败不改登记表', fs.readFileSync(cfOffice, 'utf8') === cfOfficeText);
  check('互转失败不留快照', !isDir(path.join(cfWs, '_Archives')));
  fs.rmSync(cfWs, { recursive: true, force: true });
}

/* ---------------- 注册行为：转普通清注册、重注册整份替换 ---------------- */

{
  const regWs = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-handover-reg-'));
  fs.mkdirSync(path.join(regWs, '_Control_Center', 'records'), { recursive: true });
  const regMeta = path.join(regWs, '_Project_Meta');
  fs.mkdirSync(regMeta, { recursive: true });
  const regFile = path.join(regMeta, 'Registry.md');
  const regText0 = [
    '# 注册表',
    '',
    '## 项目清单',
    '',
    '| 项目名 | 项目路径 | 当前版本 | 状态 | 依赖项目 | 在役会话 | 最近更新 | 形态 |',
    '|---|---|---|---|---|---|---|---|',
    '| Demo | `Projects/Demo/` | — | 进行中 | 无 |  | 2026-01-01 | general |',
    '',
    '## 未登记但存在的任务（杂项，供查阅，不是项目）',
    '',
    '| 任务短名 | 目录 | 在役会话 | 说明 |',
    '|---|---|---|---|',
    '| Stray | `_Misc/tasks/Stray/` |  | 同上 |',
    '| Zeta | `_Misc/tasks/Zeta/` |  | 同上 |',
    '',
  ].join(NL2);
  fs.writeFileSync(regFile, regText0, 'utf8');
  const regCfg = { workspaceRoot: regWs, rolesPath: path.join(regWs, 'roles.json'), roleGating: 'off' };
  const regAssembly = createRoleAssembly({
    ctx: { agents: { get: () => null, list: () => [] } },
    cfg: regCfg,
    env: { log: () => {} },
    perStep: false,
    registered: new Set(),
    initErrors: [],
    walkUpToWorkspace: () => regWs,
  });
  // 取某行某一格（0 为表首，项目表 6 为在役会话，杂项表 3 为在役会话）。
  const cellOf = (text, name, idx) => {
    const line = text.split(NL2).find((x) => x.indexOf('| ' + name + ' |') === 0);
    return line ? String(line.split('|')[idx] || '').trim() : '<无此行>';
  };

  const SID_A = 'session-reg-plain';
  await regAssembly.applyRole({ sessionId: SID_A, role: 'project', project: 'Demo', wake: false });
  {
    const dupTest = await regAssembly.applyRole({ sessionId: SID_A, role: 'project', project: 'Demo', wake: false });
    check('同身份设置返回未变更', dupTest.ok === true && dupTest.unchanged === true && dupTest.delivered === false, JSON.stringify(dupTest));
  }
  check('注册：项目行写入在役会话', cellOf(fs.readFileSync(regFile, 'utf8'), 'Demo', 6).indexOf(SID_A) !== -1);
  // 模拟残留：角色表被手工改过后，同一会话另有世系指向它。
  {
    const st = loadOffice(regWs);
    st.lineages.Stray = {
      kind: 'misc', task: 'Stray', workspace: '',
      current: { name: 'Stray1', sessionId: SID_A, since: '2026-01-01 00:00 +0800', note: '' }, history: [],
    };
    saveOffice(regWs, st);
  }
  await regAssembly.applyRole({ sessionId: SID_A, role: 'plain', wake: false });
  const st2 = loadOffice(regWs);
  check('转普通：项目世系已清', !st2.lineages.Demo, JSON.stringify(Object.keys(st2.lineages)));
  check('转普通：残留世系一并清', !st2.lineages.Stray);
  const regText1 = fs.readFileSync(regFile, 'utf8');
  check('转普通：登记表无该 sessionId', regText1.indexOf(SID_A) === -1);
  check('转普通：项目行在役会话格清空', cellOf(regText1, 'Demo', 6) === '');
  check('转普通：表格行数不变', regText1.split(NL2).length === regText0.split(NL2).length);

  const SID_B = 'session-reg-move';
  registerHolder(regWs, { kind: 'project', project: 'Demo', name: 'Demo2', sessionId: SID_B });
  registerHolder(regWs, { kind: 'misc', task: 'Zeta', name: 'Zeta1', sessionId: SID_B });
  const st3 = loadOffice(regWs);
  const holds = Object.keys(st3.lineages)
    .filter((k) => st3.lineages[k].current && String(st3.lineages[k].current.sessionId) === SID_B);
  eq('重注册：同一 sessionId 只出现一次', holds, ['Zeta']);
  const regEnv = {
    cfg: regCfg,
    resolveWs: () => regWs,
    selfId: () => SID_B,
    roleOf: () => ({ role: 'global', project: '', task: '', source: 'selftest' }),
  };
  const byOld = await pmSessionsTool(regEnv).execute({ action: 'office-read', query: 'Demo2' }, null);
  check('重注册：旧名查询不再命中', /没有名为/.test(byOld.text), byOld.text);
  const byNew = await pmSessionsTool(regEnv).execute({ action: 'office-read', query: 'Zeta1' }, null);
  check('重注册：新名可查', byNew.text.indexOf('Zeta1') !== -1 && byNew.text.indexOf(SID_B) !== -1, byNew.text);
  check('重注册：旧类别行在役会话格清空', cellOf(fs.readFileSync(regFile, 'utf8'), 'Demo', 6) === '');

  removeHolder(regWs, { kind: 'misc', task: 'Zeta', sessionId: SID_B });
  check('注销登记：在役会话格清空', cellOf(fs.readFileSync(regFile, 'utf8'), 'Zeta', 3) === '');
  check('注销登记：世系已删', !loadOffice(regWs).lineages.Zeta);
  fs.rmSync(regWs, { recursive: true, force: true });
}

/* ---------------- 工具只读冒烟 ---------------- */

function autoWs() {
  let cur = process.cwd();
  for (let i = 0; i < 8 && cur; i++) {
    if (isDir(path.join(cur, "_Control_Center"))) return cur;
    const up = path.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return process.cwd();
}

const ws = argOf("--ws", autoWs());
const selfId = argOf("--session", "");
const only = argOf("--tool", "all");

const cfg = resolveConfig({ workspaceRoot: ws });
const env = {
  cfg,
  cacheDir: () => projCacheDir(),
  resolveWs: () => cfg.workspaceRoot,
  selfId: () => (selfId || null),
  selfCwd: () => null,
  selfPressure(id) {
    if (!id) return { used: null, win: null };
    const target = id.indexOf('session-') === 0 ? id : 'session-' + id;
    for (const f of readJsonDir(projCacheDir())) {
      const stem = f.name.replace('.json', '');
      if (stem === target || stem === id) return readPressure(f.data);
    }
    return { used: null, win: null };
  },
  compactionCount() {
    const st = compactionStateOf(selfId || null, null);
    return { used: st.used, note: '' };
  },
  lockState() { return compactionStateOf(selfId || null, null).lock; },
  compactionState() { return compactionStateOf(selfId || null, null); },
};

const envSucceed = Object.assign({}, env, {
  selfId: () => 'session-selftest-succeed',
  roleOf: () => ({ role: 'project', project: 'Demo', task: '', source: 'selftest' }),
  handoverFor: () => ({ path: path.join(ws, '_Project_Meta', 'Demo', 'Handover.md'), reason: '' }),
});

const exec = null;

/* ---------------- 1.0.2 动作级用例 ---------------- */

const envGlobal = Object.assign({}, env, {
  roleOf: () => ({ role: 'global', project: '', task: '', source: 'selftest' }),
});
const envProject = Object.assign({}, env, {
  selfId: () => 'session-selftest-project',
  roleOf: () => ({ role: 'project', project: 'Demo', task: '', source: 'selftest' }),
});

async function throwsWith(name, fn, re) {
  try {
    await fn();
    check(name, false, '未抛错');
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    check(name, !re || re.test(msg), msg);
  }
}

const stateStub = () => ({ schedulerReady: () => false, schedulerError: () => 'selftest' });

eq('入口总数为 6', ALL_TOOL_NAMES.length, 6);
check('工具面不含 ho_recall', ALL_TOOL_NAMES.indexOf('ho_recall') === -1, JSON.stringify(ALL_TOOL_NAMES));
eq('全局可见全部入口', toolsetFor('global').allow.slice().sort(), ALL_TOOL_NAMES.slice().sort());
eq('全局无被拒入口', toolsetFor('global').deny.length, 0);
const OLD_NAMES = ['ho_gate', 'ho_checkpoint', 'ho_charter', 'ho_changelog', 'ho_backup', 'ho_profile', 'ho_office', 'ho_succeed'];
for (const role of ['global', 'project', 'misc']) {
  check(role + ' 不可见旧入口', OLD_NAMES.every((n) => toolsetFor(role).allow.indexOf(n) === -1));
}
check('项目不可见 ho_workspace', toolsetFor('project').allow.indexOf('ho_workspace') === -1);
check('杂项不可见 ho_workspace', toolsetFor('misc').allow.indexOf('ho_workspace') === -1);
check('项目可见 ho_sessions', toolsetFor('project').allow.indexOf('ho_sessions') !== -1);

/* ---------------- 身份布局：两轴分离与迁移可选 ---------------- */

// 布局缺省等于类别：旧角色表不必补字段，读出来仍是原落点。
eq('布局缺省跟随类别', layoutOf({ role: 'misc', task: 'T' }).kind, 'misc');
check('布局缺省时两轴相同', layoutOf({ role: 'project', project: 'P' }).differs === false);

{
  const lw = path.join(os.tmpdir(), 'dsh-handover-axis-nowhere');
  // 类别为项目、布局为杂项：六处解析点全部落在旧布局上。
  const twoA = { role: 'project', project: 'P', task: '', layout: 'misc', layoutName: 'T' };
  check('两轴：交接落旧布局', handoverPathFor(lw, twoA).path === path.join(lw, '_Misc', 'tasks', 'T', 'Handover.md'), handoverPathFor(lw, twoA).path);
  check('两轴：快照落旧布局', snapshotDirFor(lw, twoA) === path.join(lw, '_Temp', '_Misc', 'T', 'Snapshots'), snapshotDirFor(lw, twoA));
  check('两轴：归档落旧布局', archiveDirFor(lw, twoA) === path.join(lw, '_Misc', 'tasks', 'T', '_archive'), archiveDirFor(lw, twoA));
  check('两轴：体系注册落旧布局', registryRelPath(twoA) === path.join('_Misc', 'tasks', 'T', 'System.md'), registryRelPath(twoA));
  check('两轴：计划落旧布局', planRelPath(lw, twoA) === path.join('_Misc', 'tasks', 'T', 'PLAN.md'), planRelPath(lw, twoA));
  check('两轴：骨架落旧布局', profilePathFor(lw, twoA) === path.join(lw, '_Misc', 'tasks', 'T', 'task.profile.json'), profilePathFor(lw, twoA));

  // 反向：类别为杂项、布局为项目。
  const twoB = { role: 'misc', task: 'T2', layout: 'project', layoutName: 'P2' };
  check('两轴反向：交接落项目布局', handoverPathFor(lw, twoB).path === path.join(lw, '_Project_Meta', 'P2', 'Handover.md'), handoverPathFor(lw, twoB).path);
  check('两轴反向：快照落项目布局', snapshotDirFor(lw, twoB) === path.join(lw, '_Temp', 'P2', 'Snapshots'), snapshotDirFor(lw, twoB));
  check('两轴反向：归档落项目布局', archiveDirFor(lw, twoB) === path.join(lw, '_Archives', 'P2', 'Handover'), archiveDirFor(lw, twoB));
  check('两轴反向：体系注册落项目布局', registryRelPath(twoB) === path.join('_Project_Meta', 'P2', 'System.md'), registryRelPath(twoB));
  check('两轴反向：计划落项目库', planRelPath(lw, twoB) === path.join('Projects', 'P2', 'PLAN.md'), planRelPath(lw, twoB));
  check('两轴反向：骨架落项目布局', profilePathFor(lw, twoB) === path.join(lw, '_Project_Meta', 'P2', 'project.profile.json'), profilePathFor(lw, twoB));
}

{
  const axWs = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-handover-axis-'));
  fs.mkdirSync(path.join(axWs, '_Control_Center', 'records'), { recursive: true });
  fs.mkdirSync(path.join(axWs, '_Project_Meta'), { recursive: true });
  fs.writeFileSync(path.join(axWs, '_Project_Meta', 'Registry.md'),
    '# 项目清单' + NL2 + NL2 + '## 项目清单' + NL2 + NL2 + '| 项目 | 库根 | 元数据 | 状态 | 交接 | 备注 | 更新 | 类型 |' + NL2 + '|---|---|---|---|---|---|---|---|' + NL2, 'utf8');
  const axCfg = { workspaceRoot: axWs, rolesPath: path.join(axWs, 'roles.json'), roleGating: 'off' };
  const axAssembly = createRoleAssembly({
    ctx: { agents: { get: () => null, list: () => [] } },
    cfg: axCfg,
    env: { log: () => {} },
    perStep: false,
    registered: new Set(),
    initErrors: [],
    walkUpToWorkspace: () => axWs,
  });
  const mkTask = (name) => {
    const dir = path.join(axWs, '_Misc', 'tasks', name);
    fs.mkdirSync(path.join(dir, 'Docs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'Handover.md'), '# 交接' + NL2, 'utf8');
    fs.writeFileSync(path.join(dir, 'System.md'), '# 体系注册（杂项任务「' + name + '」）' + NL2 + NL2 + '- 目录 _Misc/tasks/' + name + NL2, 'utf8');
    fs.writeFileSync(path.join(dir, 'Project_Overview.md'), '# 总览' + NL2, 'utf8');
    fs.writeFileSync(path.join(dir, 'RULES.md'), '# 规则' + NL2, 'utf8');
    fs.writeFileSync(path.join(dir, 'System.md.bak'), '# 旧体系' + NL2, 'utf8');
    return dir;
  };

  // 一、ask 与 keep：同名互转不搬文件，选不迁移则原地注册。
  const S_A = 'session-axis-keep';
  const dirA = mkTask('SA');
  await axAssembly.applyRole({ sessionId: S_A, role: 'misc', task: 'SA', wake: false });
  const askA = await axAssembly.applyRole({ sessionId: S_A, role: 'project', project: 'SA', wake: false });
  check('ask：返回待确认', askA.ok === true && askA.pending === true, JSON.stringify({ ok: askA.ok, p: askA.pending, e: askA.error }));
  check('ask：文件零移动', isFile(path.join(dirA, 'Handover.md')) && !isFile(path.join(axWs, '_Project_Meta', 'SA', 'Handover.md')));
  check('ask：不建新布局目录', !isDir(path.join(axWs, 'Projects', 'SA')));
  const entA = readRoles(axCfg).sessions[S_A];
  check('ask：角色表 role 为新、layout 为旧', entA.role === 'project' && entA.layout === 'misc' && entA.layoutName === 'SA', JSON.stringify(entA));
  check('ask：pending 可读', !!entA.pending && entA.pending.kind === 'migration' && entA.pending.from.task === 'SA', JSON.stringify(entA.pending));
  check('ask：解析出的角色带布局', resolveRole({ cfg: axCfg, sessionId: S_A }).layout === 'misc');
  check('ask：交接仍在旧布局', handoverPathFor(axWs, resolveRole({ cfg: axCfg, sessionId: S_A })).path === path.join(dirA, 'Handover.md'));

  const keepA = axAssembly.chooseMigration({ sessionId: S_A, apply: false });
  check('keep：清掉 pending', keepA.ok === true && keepA.migrated === false, JSON.stringify(keepA));
  check('keep：文件仍在原位', isFile(path.join(dirA, 'Handover.md')) && !isDir(path.join(axWs, 'Projects', 'SA')));
  const entA2 = readRoles(axCfg).sessions[S_A];
  check('keep：pending 消失', !entA2.pending, JSON.stringify(entA2));
  check('keep：布局仍为旧', entA2.layout === 'misc');
  check('keep：注册仍在旧布局', registryRelPath(resolveRole({ cfg: axCfg, sessionId: S_A })) === path.join('_Misc', 'tasks', 'SA', 'System.md'));
  check('keep：重复了结被拒', axAssembly.chooseMigration({ sessionId: S_A, apply: true }).ok === false);
  check('越权：无关会话了结被拒', axAssembly.chooseMigration({ sessionId: 'session-axis-nobody', apply: true }).ok === false);

  // 二、migrate：清单与磁盘逐项一致，.bak 跳过并列出，残余不静默。
  const S_B = 'session-axis-migrate';
  const dirB = mkTask('SB');
  await axAssembly.applyRole({ sessionId: S_B, role: 'misc', task: 'SB', wake: false });
  const askB = await axAssembly.applyRole({ sessionId: S_B, role: 'project', project: 'SB', wake: false });
  check('ask：第二例同样不搬', askB.pending === true && isFile(path.join(dirB, 'Handover.md')));
  const migB = axAssembly.chooseMigration({ sessionId: S_B, apply: true });
  check('migrate：返回清单', migB.ok === true && migB.migrated === true && migB.changes.length > 0, JSON.stringify({ ok: migB.ok, e: migB.error }));
  const moves = (migB.changes || []).filter((c) => c.op === 'move');
  check('migrate：清单与磁盘一致', moves.length > 0 && moves.every((c) => fs.existsSync(c.to) && !fs.existsSync(c.from)), '共 ' + moves.length + ' 项');
  check('migrate：交接进元数据目录', isFile(path.join(axWs, '_Project_Meta', 'SB', 'Handover.md')));
  check('migrate：体系正文不改写', fs.readFileSync(path.join(axWs, '_Project_Meta', 'SB', 'System.md'), 'utf8').indexOf('_Misc/tasks/SB') !== -1);
  check('migrate：清单点明待改写文件', (migB.manual || []).some((f) => /System\.md$/.test(f)), JSON.stringify(migB.manual));
  check('migrate：.bak 跳过并列入清单', (migB.changes || []).some((c) => c.op === 'skip' && /\.bak/.test(c.from)));
  check('migrate：残留已列出', (migB.changes || []).some((c) => c.op === 'residue'), JSON.stringify((migB.changes || []).filter((c) => c.op === 'residue')));
  const entB = readRoles(axCfg).sessions[S_B];
  check('migrate：布局回到项目', entB.layout === 'project' && !entB.pending, JSON.stringify(entB));
  check('migrate：临时目录建在新布局', isDir(path.join(axWs, '_Temp', 'SB', 'Snapshots')));

  // 三、换名同样先问后迁：不直接搬，确认后才落到新名目录。
  const S_C = 'session-axis-rename';
  mkTask('SC');
  await axAssembly.applyRole({ sessionId: S_C, role: 'misc', task: 'SC', wake: false });
  const renC = await axAssembly.applyRole({ sessionId: S_C, role: 'project', project: 'PC', wake: false });
  check('改名：先问后迁，不直接搬', renC.ok === true && renC.pending === true && renC.migrated === '', JSON.stringify({ p: renC.pending, m: renC.migrated, e: renC.error }));
  check('改名：未确认前文件仍在旧名目录', isFile(path.join(axWs, '_Misc', 'tasks', 'SC', 'Handover.md')));
  const renC2 = axAssembly.chooseMigration({ sessionId: S_C, apply: true });
  check('改名：确认迁移后落到新名目录', renC2.ok === true && renC2.migrated === true && isFile(path.join(axWs, '_Project_Meta', 'PC', 'Handover.md')), JSON.stringify({ ok: renC2.ok, e: renC2.error }));
  check('改名：迁移后布局回到项目且无待确认', (() => { const e = readRoles(axCfg).sessions[S_C]; return e.layout === 'project' && !e.pending; })());

  // 四、显式 auto 与 direct：行为与 1.0.2 一致。
  const S_D = 'session-axis-auto';
  mkTask('SD');
  await axAssembly.applyRole({ sessionId: S_D, role: 'misc', task: 'SD', wake: false });
  const autoD = await axAssembly.applyRole({ sessionId: S_D, role: 'project', project: 'SD', migrate: 'auto', wake: false });
  check('显式 auto：立刻迁移且不留待确认', autoD.migrated === 'auto' && autoD.pending === false && isFile(path.join(axWs, '_Project_Meta', 'SD', 'Handover.md')), JSON.stringify({ m: autoD.migrated, p: autoD.pending }));

  const S_E = 'session-axis-direct';
  mkTask('SE');
  await axAssembly.applyRole({ sessionId: S_E, role: 'misc', task: 'SE', wake: false });
  const dirE = await axAssembly.applyRole({ sessionId: S_E, role: 'project', project: 'SE', migrate: 'direct', wake: false });
  check('显式 direct：旧体系进备份', dirE.migrated === 'direct' && !isFile(path.join(axWs, '_Misc', 'tasks', 'SE', 'Handover.md')), JSON.stringify({ m: dirE.migrated }));
  check('显式 direct：新位置为空目录', isDir(path.join(axWs, '_Project_Meta', 'SE')) && !isFile(path.join(axWs, '_Project_Meta', 'SE', 'Handover.md')));

  // HD-001：目标已就位时直接改名，不生成 pending，旧目录不重建。
  const S_HD = 'session-axis-hd001';
  const hdOld = mkTask('HD1');
  await axAssembly.applyRole({ sessionId: S_HD, role: 'misc', task: 'HD1', wake: false });
  fs.rmSync(hdOld, { recursive: true, force: true });
  const hdNew = path.join(axWs, '_Misc', 'tasks', 'HD2');
  fs.mkdirSync(hdNew, { recursive: true });
  fs.writeFileSync(path.join(hdNew, 'Handover.md'), '# 已在新位' + NL2, 'utf8');
  const hdRen = await axAssembly.applyRole({ sessionId: S_HD, role: 'misc', task: 'HD2', wake: false });
  const entHD = readRoles(axCfg).sessions[S_HD];
  check('HD-001：目标目录已非空时直接改名', hdRen.ok === true && hdRen.pending === false && !entHD.pending
    && entHD.layout === 'misc' && entHD.layoutName === 'HD2',
    JSON.stringify({ p: hdRen.pending, e: entHD.pending, n: entHD.layoutName }));
  check('HD-001：交接与体系注册解析到新目录',
    handoverPathFor(axWs, resolveRole({ cfg: axCfg, sessionId: S_HD })).path === path.join(hdNew, 'Handover.md')
    && registryRelPath(resolveRole({ cfg: axCfg, sessionId: S_HD })) === path.join('_Misc', 'tasks', 'HD2', 'System.md'));
  check('HD-001：旧目录不被重建', !isDir(hdOld));

  // 四之二、两步设定：确认设置只存档，唤醒补投原文；同类别改名走迁移。
  const ntCfg = { workspaceRoot: axWs, rolesPath: path.join(axWs, 'roles-notice.json'), roleGating: 'off' };
  const ntSent = [];
  const ntAssembly = createRoleAssembly({
    ctx: { agents: { get: () => null, list: () => [] } },
    cfg: ntCfg,
    env: {
      log: () => {},
      controller: () => ({
        prompt: async (req) => { ntSent.push(req.content[0].text); return { accepted: true }; },
      }),
    },
    perStep: false,
    registered: new Set(),
    initErrors: [],
    walkUpToWorkspace: () => axWs,
  });
  const S_N = 'session-axis-notice';
  const firstSet = await ntAssembly.applyRole({ sessionId: S_N, role: 'misc', task: 'NT', wake: false });
  const entN = readRoles(ntCfg).sessions[S_N];
  check('两步设定：确认设置不投递', firstSet.ok === true && firstSet.delivered === false && ntSent.length === 0, JSON.stringify({ ok: firstSet.ok, d: firstSet.delivered }));
  check('两步设定：首轮原文存入角色表', !!(entN.notice && typeof entN.notice.msg === 'string') && entN.notice.msg.indexOf('初步文件体系') !== -1, JSON.stringify(entN.notice));
  const woke = await ntAssembly.applyRole({ sessionId: S_N, role: 'misc', task: 'NT', wake: true });
  check('两步设定：唤醒补投原文', woke.delivered === true && ntSent.length === 1 && ntSent[0] === (entN.notice && entN.notice.msg), JSON.stringify({ d: woke.delivered, n: ntSent.length }));
  check('两步设定：唤醒后清掉存档', !readRoles(ntCfg).sessions[S_N].notice, JSON.stringify(readRoles(ntCfg).sessions[S_N]));
  await ntAssembly.applyRole({ sessionId: S_N, role: 'misc', task: 'NT', wake: true });
  check('再次唤醒：只投短句不含流程', ntSent.length === 2 && ntSent[1].indexOf('初步文件体系') === -1 && ntSent[1].indexOf('未变') !== -1, ntSent[1] || '');
  const S_N2 = 'session-axis-notice2';
  await ntAssembly.applyRole({ sessionId: S_N2, role: 'misc', task: 'NTQ', wake: false });
  const { takePendingNotice } = await import('./lib/role.mjs');
  const taken = takePendingNotice(ntCfg, S_N2);
  check('首轮指令：未唤醒时步骤边界可取出存档', taken.indexOf('初步文件体系') !== -1, taken.slice(0, 100));
  check('首轮指令：取出后清除存档', takePendingNotice(ntCfg, S_N2) === '');
  const ntDir = path.join(axWs, '_Misc', 'tasks', 'NT');
  fs.writeFileSync(path.join(ntDir, 'Marker.md'), '# 标记' + NL2, 'utf8');
  const renN = await ntAssembly.applyRole({ sessionId: S_N, role: 'misc', task: 'NT2', wake: false });
  check('同类别改名：先问后迁', renN.ok === true && renN.pending === true, JSON.stringify({ ok: renN.ok, p: renN.pending, e: renN.error }));
  check('同类别改名：旧目录文件未动', isFile(path.join(ntDir, 'Marker.md')) && !isFile(path.join(axWs, '_Misc', 'tasks', 'NT2', 'Marker.md')));
  const renN2 = ntAssembly.chooseMigration({ sessionId: S_N, apply: true });
  check('同类别改名：迁移后落到新名目录', renN2.ok === true && renN2.migrated === true && isFile(path.join(axWs, '_Misc', 'tasks', 'NT2', 'Marker.md')), JSON.stringify({ ok: renN2.ok, m: renN2.migrated, e: renN2.error }));
  check('同类别改名：布局按新名解析', readRoles(ntCfg).sessions[S_N].layout === 'misc' && handoverPathFor(axWs, resolveRole({ cfg: ntCfg, sessionId: S_N })).path === path.join(axWs, '_Misc', 'tasks', 'NT2', 'Handover.md'), JSON.stringify(readRoles(ntCfg).sessions[S_N]));

  // 五、工具面：项目会话可了结；代他人调用被拒。
  const axToolEnv = {
    cfg: axCfg,
    resolveWs: () => axWs,
    selfId: () => S_A,
    roleOf: () => ({ role: 'project', project: 'SA', task: '', layout: 'misc', layoutName: 'SA', source: 'selftest' }),
    chooseMigration: (input) => ({ ok: true, migrated: input.apply === true, changes: [], layout: 'misc', layoutName: 'SA', summary: '桩' }),
  };
  const axTool = pmSessionsTool(axToolEnv);
  const tOk = await axTool.execute({ action: 'migration-choice', migrate: false }, null);
  check('工具：项目会话可了结迁移', /不迁移/.test(String(tOk.text)), String(tOk.text));
  await throwsWith('工具：代他人调用被拒', () => axTool.execute({ action: 'migration-choice', session_id: 'session-axis-other', migrate: true }, null), /不能代他人/);

  fs.rmSync(axWs, { recursive: true, force: true });
}

/* ---------------- 全局任务独立：撤行与再同步 ---------------- */

{
  const gtWs = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-handover-gtask-'));
  fs.mkdirSync(path.join(gtWs, '_Control_Center', 'records'), { recursive: true });
  const tdir = path.join(gtWs, '_Control_Center', 'tasks', 'GT');
  fs.mkdirSync(tdir, { recursive: true });
  fs.writeFileSync(path.join(tdir, 'Handover.md'), '# 交接（全局任务）' + NL2, 'utf8');
  fs.writeFileSync(path.join(tdir, 'System.md'), '# 体系注册（全局任务「GT」）' + NL2, 'utf8');
  syncGlobalRefs(gtWs);
  const sysFile = path.join(gtWs, '_Control_Center', 'records', 'systems.md');
  check('独立前：总注册有该行', fs.readFileSync(sysFile, 'utf8').indexOf('GT') !== -1);

  const d1 = detachGlobalTask(gtWs, 'GT');
  check('独立：已撤行', d1.marked === true && fs.readFileSync(sysFile, 'utf8').indexOf('GT') === -1, JSON.stringify(d1));
  syncGlobalRefs(gtWs);
  syncGlobalRefs(gtWs);
  check('独立：重复同步不再登记', fs.readFileSync(sysFile, 'utf8').indexOf('GT') === -1);
  check('独立：文件仍在原处', isFile(path.join(tdir, 'Handover.md')));

  migrateIdentity({ ws: gtWs, prev: { role: 'global-task', task: 'GT' }, next: { role: 'misc', task: 'GT' }, mode: 'auto' });
  check('独立后迁移：文件到杂项', isFile(path.join(gtWs, '_Misc', 'tasks', 'GT', 'Handover.md')));
  check('独立后迁移：标记不带过去', !isFile(path.join(gtWs, '_Misc', 'tasks', 'GT', '.detached.json')));
  check('独立后迁移：旧目录已空', !isDir(tdir));
  syncGlobalRefs(gtWs);
  check('独立后迁移：总注册按新布局登记', fs.readFileSync(sysFile, 'utf8').indexOf('_Misc') !== -1);
  fs.rmSync(gtWs, { recursive: true, force: true });
}

/* ---------------- 全局任务独立：from_task 的 ask 与 auto ---------------- */

{
  const homeBak2 = { u: process.env.USERPROFILE, h: process.env.HOME };
  const tmpHome2 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-handover-ft-'));
  const ftWs = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-handover-ftws-'));
  fs.mkdirSync(path.join(tmpHome2, '.dsh', 'storages'), { recursive: true });
  fs.writeFileSync(path.join(tmpHome2, '.dsh', 'storages', 'workspace.json'),
    JSON.stringify({ tables: { workspaces: { ws1: { id: 'ws1', title: 'W', path: ftWs } } } }), 'utf8');
  process.env.USERPROFILE = tmpHome2;
  process.env.HOME = tmpHome2;
  const ftCfg = { workspaceRoot: ftWs, rolesPath: path.join(ftWs, 'roles.json'), reuseCheck: false };
  fs.mkdirSync(path.join(ftWs, '_Control_Center', 'records'), { recursive: true });
  const mkGt = (name) => {
    const d = path.join(ftWs, '_Control_Center', 'tasks', name);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'Handover.md'), '# 交接（全局任务）' + NL2, 'utf8');
    fs.writeFileSync(path.join(d, 'System.md'), '# 体系注册（全局任务「' + name + '」）' + NL2, 'utf8');
    return d;
  };
  let seq = 0;
  const ftEnv = {
    cfg: ftCfg,
    resolveWs: () => ftWs,
    selfId: () => 'session-ft-global',
    roleOf: () => ({ role: 'global', project: '', task: '' }),
    controller: () => ({
      create: async () => ({ sessionId: 'session-ft-new-' + (++seq) }),
      rename: async () => {},
      prompt: async () => ({ accepted: true }),
    }),
    writeRole: (sid, patch) => writeRole(ftCfg, sid, patch),
    roleEntryOf: (sid) => readRoles(ftCfg).sessions[sid] || null,
    applyScopedLive: () => {},
    registry: () => ({ list: () => [{ id: 'ws1', title: 'W', path: ftWs }] }),
    selfPressure: () => ({ used: null, win: null }),
    log: () => {},
  };
  const sysFile = path.join(ftWs, '_Control_Center', 'records', 'systems.md');

  // 缺省 ask：只建会话与登记，任务库原地不动，总注册撤行。
  const gtA = mkGt('FTA');
  syncGlobalRefs(ftWs);
  check('from_task 前：总注册有该行', fs.readFileSync(sysFile, 'utf8').indexOf('FTA') !== -1);
  const outA = await sessionNew(ftEnv, { confirm: true, role: 'misc', task: 'FTA', from_task: 'FTA', title: 'FTA 独立', workspace: 'ws1' }, null, null);
  check('from_task ask：提示迁移待确认', /迁移待新会话首轮确认/.test(outA), outA.slice(0, 200));
  const entFtA = readRoles(ftCfg).sessions['session-ft-new-1'] || {};
  check('from_task ask：角色为 misc、布局为全局任务', entFtA.role === 'misc' && entFtA.layout === 'global-task' && entFtA.layoutName === 'FTA', JSON.stringify(entFtA));
  check('from_task ask：pending 可读', !!entFtA.pending && entFtA.pending.from.role === 'global-task', JSON.stringify(entFtA.pending));
  check('from_task ask：任务库原地不动', isFile(path.join(gtA, 'Handover.md')) && !isDir(path.join(ftWs, '_Misc', 'tasks', 'FTA')));
  check('from_task ask：总注册已撤行', fs.readFileSync(sysFile, 'utf8').indexOf('FTA') === -1);
  check('from_task ask：交接按布局解析', handoverPathFor(ftWs, { role: 'misc', task: 'FTA', layout: 'global-task', layoutName: 'FTA' }).path === path.join(gtA, 'Handover.md'));

  // 显式 auto：照旧整体迁移。
  mkGt('FTB');
  syncGlobalRefs(ftWs);
  const outB = await sessionNew(ftEnv, { confirm: true, role: 'misc', task: 'FTB', from_task: 'FTB', title: 'FTB 独立', workspace: 'ws1', migrate: 'auto' }, null, null);
  check('from_task auto：已迁移', /全局任务已独立/.test(outB) && outB.indexOf('迁移待新会话') === -1, outB.slice(0, 200));
  check('from_task auto：文件到杂项', isFile(path.join(ftWs, '_Misc', 'tasks', 'FTB', 'Handover.md')));
  check('from_task auto：无待确认', !(readRoles(ftCfg).sessions['session-ft-new-2'] || {}).pending);

  process.env.USERPROFILE = homeBak2.u || '';
  process.env.HOME = homeBak2.h || '';
  fs.rmSync(tmpHome2, { recursive: true, force: true });
  fs.rmSync(ftWs, { recursive: true, force: true });
}

/* ---------------- 绝对路径扫描：报数与上限 ---------------- */

{
  const scWs = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-handover-scan-'));
  eq('空库扫描返回 0', scanAbsolutePaths(scWs).files, 0);
  fs.mkdirSync(path.join(scWs, '_Misc', 'tasks', 'T'), { recursive: true });
  fs.writeFileSync(path.join(scWs, '_Misc', 'tasks', 'T', 'A.md'),
    '# A' + NL2 + NL2 + '路径 E:\\ws\\proj\\_Misc\\tasks\\T' + NL2 + '另一处 E:/ws/proj/x' + NL2 + '相对 _Misc/tasks/T' + NL2, 'utf8');
  fs.writeFileSync(path.join(scWs, '_Misc', 'tasks', 'T', 'B.mjs'), "const p = 'C:/tmp/a';" + NL2 + "const q = 'c/d';" + NL2, 'utf8');
  const sc = scanAbsolutePaths(scWs);
  eq('扫描：命中文件数', sc.files, 2);
  eq('扫描：命中行数', sc.lines, 3);
  check('扫描：样例带文件与行号', sc.samples.length > 0 && sc.samples[0].line >= 1, JSON.stringify(sc.samples[0]));
  check('扫描：报数句可读', /2 个文件、3 行/.test(scanReportText(sc)), scanReportText(sc));
  fs.rmSync(scWs, { recursive: true, force: true });
}

{
  // 多根合并：库根与元数据目录各命中一处，数值相加、样例按上限合并。
  const mrWs = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-handover-scan-roots-'));
  fs.mkdirSync(path.join(mrWs, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(mrWs, 'meta'), { recursive: true });
  fs.writeFileSync(path.join(mrWs, 'lib', 'A.md'), 'E:\\ws\\proj\\x' + NL2, 'utf8');
  fs.writeFileSync(path.join(mrWs, 'meta', 'B.md'), 'D:/data/y' + NL2 + 'D:/data/z' + NL2, 'utf8');
  const mr = scanRoots([path.join(mrWs, 'lib'), path.join(mrWs, 'meta')]);
  eq('多根扫描：文件数相加', mr.files, 2);
  eq('多根扫描：行数相加', mr.lines, 3);
  eq('多根扫描：样例合并', mr.samples.length, 3);
  check('多根扫描：报数句', /2 个文件、3 行/.test(scanReportText(mr)), scanReportText(mr));
  eq('多根扫描：不存在的根跳过', scanRoots([path.join(mrWs, 'nope')]).files, 0);
  fs.rmSync(mrWs, { recursive: true, force: true });
}

await throwsWith('status 拒绝未知 view', () => pmStatusTool(envGlobal, stateStub()).execute({ view: 'nope' }, exec), /view/);
await throwsWith('handover 拒绝未知 action', () => pmHandoverTool(envGlobal).execute({ action: 'nope' }, exec), /不在允许范围/);
await throwsWith('handover rotate 缺 text', () => pmHandoverTool(envGlobal).execute({ action: 'rotate' }, exec), /缺少 `text`/);
await throwsWith('docmap 拒绝未知 action', () => pmDocmapTool(envGlobal).execute({ action: 'nope' }, exec), /不在允许范围/);
await throwsWith('docmap plan-write 缺 text', () => pmDocmapTool(envGlobal).execute({ action: 'plan-write' }, exec), /缺少 `text`/);
await throwsWith('docmap changelog-append 缺 summary', () => pmDocmapTool(envGlobal).execute({ action: 'changelog-append' }, exec), /缺少 `summary`/);
await throwsWith('docmap registry-write 项目缺 entries', () => pmDocmapTool(envProject).execute({ action: 'registry-write' }, exec), /缺少 `entries`/);
await throwsWith('workspace 拒绝未知 action', () => pmWorkspaceTool(envGlobal).execute({ action: 'nope' }, exec), /不在允许范围/);
await throwsWith('workspace create 缺 path', () => pmWorkspaceTool(envGlobal).execute({ action: 'create' }, exec), /缺少 `path`/);
await throwsWith('workspace backup-restore 缺 pack', () => pmWorkspaceTool(envGlobal).execute({ action: 'backup-restore' }, exec), /缺少 `pack`/);
await throwsWith('项目会话越权 list', () => pmSessionsTool(envProject).execute({ action: 'list' }, exec), /只对全局会话开放/);
await throwsWith('项目会话越权 role', () => pmSessionsTool(envProject).execute({ action: 'role', session_id: 'x', role: 'project' }, exec), /只对全局会话开放/);
await throwsWith('项目会话越权 office-register', () => pmSessionsTool(envProject).execute({ action: 'office-register', name: 'Demo' }, exec), /只对全局会话开放/);
await throwsWith('office-register 缺 name', () => pmSessionsTool(envGlobal).execute({ action: 'office-register' }, exec), /缺少 `name`/);
await throwsWith('task-init 缺 task', () => pmSessionsTool(envGlobal).execute({ action: 'task-init' }, exec), /缺少 `task`/);

/* ---------------- compact 胶囊必填与来源 ---------------- */

eq('胶囊正文上限 4000', CAPSULE_MAX_CHARS, 4000);
eq('胶囊渲染参考上限 4600', CAPSULE_RENDER_MAX_CHARS, 4600);
{
  const calls = { n: 0, last: null, source: 'assistant' };
  const compactEnv = {
    cfg: { capsuleMaxChars: 4600, anchorMaxTokens: 1500 },
    assistantCompact: async (execArg, opts) => {
      calls.n += 1;
      calls.last = opts;
      const body = opts.capsule;
      return {
        ok: true,
        status: 'ok',
        tokensBefore: 100000,
        tokensAfter: 45000,
        roi: 0.55,
        anchorPath: 'E:/a.md',
        anchorTokens: 10,
        anchorOverBudget: false,
        capsuleChars: body.length + 80,
        capsuleBodyChars: body.length,
        capsuleSource: calls.source,
        remaining: 3,
        mode: opts.mode,
      };
    },
  };
  const compactTool = pmHandoverTool(compactEnv);
  const missing = await compactTool.execute({ action: 'compact' }, exec);
  check('compact 缺 capsule 拒绝且未压缩', calls.n === 0 && /安全断点/.test(missing.text)
    && /capsule/.test(missing.text), missing.text);
  const blank = await compactTool.execute({ action: 'compact', capsule: '   ' }, exec);
  check('compact 空 capsule 拒绝且未压缩', calls.n === 0 && /安全断点/.test(blank.text), blank.text);
  const over = await compactTool.execute({ action: 'compact', capsule: '字'.repeat(CAPSULE_MAX_CHARS + 1) }, exec);
  check('compact 超 4000 字拒绝且未压缩', calls.n === 0
    && over.text.indexOf('胶囊正文 ' + (CAPSULE_MAX_CHARS + 1) + ' 字') !== -1
    && over.text.indexOf('超过正文上限 4000 字（硬拒绝，不截断）') !== -1 && /精简/.test(over.text), over.text);
  const edge = await compactTool.execute({ action: 'compact', capsule: '字'.repeat(CAPSULE_MAX_CHARS) }, exec);
  check('compact 正文 4000 字放行', calls.n === 1 && calls.last && calls.last.capsule.length === CAPSULE_MAX_CHARS, String(calls.n));
  const okResult = await compactTool.execute({ action: 'compact', capsule: '目标：补齐部署脚本' }, exec);
  check('compact 透传 capsule', calls.n === 2 && calls.last && calls.last.capsule === '目标：补齐部署脚本',
    JSON.stringify(calls.last));
  check('compact 回告助手自述来源', /胶囊来源：助手自述（9 字）/.test(okResult.text), okResult.text);
  calls.source = 'mechanism';
  const mechResult = await compactTool.execute({ action: 'compact', capsule: '目标：机制' }, exec);
  check('compact 回告机制兜底来源', /胶囊来源：机制兜底/.test(mechResult.text), mechResult.text);
}
{
  let compactCalls = 0;
  const gateEnv = {
    cfg: { capsuleMaxChars: 4600, anchorMaxTokens: 1500 },
    assistantCompact: async () => { compactCalls += 1; return { ok: true }; },
  };
  const gateTool = pmHandoverTool(gateEnv);
  const neg = await gateTool.execute({ action: 'compact', capsule: '目标：x', keepTurns: -1 }, exec);
  check('compact 拒绝负 keepTurns 且不压缩', compactCalls === 0 && /keepTurns/.test(neg.text)
    && /非负整数/.test(neg.text), neg.text);
  const frac = await gateTool.execute({ action: 'compact', capsule: '目标：x', keepTurns: 1.5 }, exec);
  check('compact 拒绝小数 keepTurns 且不压缩', compactCalls === 0 && /非负整数/.test(frac.text), frac.text);
  let passed = null;
  const passEnv = {
    cfg: { capsuleMaxChars: 4600, anchorMaxTokens: 1500 },
    assistantCompact: async (e, opts) => {
      passed = opts;
      return {
        ok: true, tokensBefore: 100000, tokensAfter: null, roi: null, anchorPath: 'E:/a.md',
        capsuleSource: 'assistant', capsuleBodyChars: opts.capsule.length, remaining: 3, mode: opts.mode,
        keepTurnsRequested: opts.keepTurns, keepTurnsKept: 2, keepTurnsDropped: 1,
        keepTurnsTruncated: false, keepTurnsChars: 90,
      };
    },
  };
  const res = await pmHandoverTool(passEnv).execute({ action: 'compact', capsule: '目标：x', keepTurns: 2 }, exec);
  check('compact 透传 keepTurns', passed && passed.keepTurns === 2, JSON.stringify(passed));
  check('compact 回告保留原文', /已注入最近 2 轮（90 字）/.test(res.text)
    && /超上限丢弃 1 轮/.test(res.text), res.text);
}
{
  // 压缩后读数未知：回执写「待下一轮校准」，不填数字，并提示不要拿回执当水位。
  const compactEnv = {
    cfg: { capsuleMaxChars: 4600, anchorMaxTokens: 1500 },
    assistantCompact: async (execArg, opts) => ({
      ok: true,
      status: 'ok',
      tokensBefore: 318789,
      tokensAfter: null,
      roi: null,
      anchorPath: 'E:/a.md',
      anchorTokens: 10,
      anchorOverBudget: false,
      capsuleChars: 80,
      capsuleBodyChars: opts.capsule.length,
      capsuleSource: 'assistant',
      remaining: 3,
      mode: opts.mode,
    }),
  };
  const r = await pmHandoverTool(compactEnv).execute({ action: 'compact', capsule: '目标：待校准' }, exec);
  check('回执压缩后未知写待下一轮校准', /压缩前 318789 token，压缩后 待下一轮校准/.test(r.text)
    && r.text.indexOf('缩减 未核') !== -1, r.text);
  check('回执提示不要拿回执当水位', r.text.indexOf('不要拿本次回执当水位') !== -1, r.text);
}
{
  // 渲染后 4601 字只报告：正文未超正文上限，渲染长度超参考线时不拒绝、不裁剪。
  const compactEnv = {
    cfg: { capsuleMaxChars: 4600, anchorMaxTokens: 1500 },
    assistantCompact: async (execArg, opts) => ({
      ok: true,
      status: 'ok',
      tokensBefore: 100000,
      tokensAfter: 45000,
      roi: 0.55,
      anchorPath: 'E:/a.md',
      anchorTokens: 10,
      anchorOverBudget: false,
      capsuleChars: CAPSULE_RENDER_MAX_CHARS + 1,
      capsuleBodyChars: opts.capsule.length,
      capsuleSource: 'assistant',
      capsuleOverBudget: true,
      remaining: 3,
      mode: opts.mode,
    }),
  };
  const r = await pmHandoverTool(compactEnv).execute({ action: 'compact', capsule: '目标：边界' }, exec);
  check('compact 助手胶囊超 4600 字如实回告不裁剪',
    r.text.indexOf('4601 字') !== -1 && r.text.indexOf('超渲染上限 4600') !== -1
    && /助手胶囊不裁剪，正文原样注入/.test(r.text), r.text);
}
{
  // M-1：机制兜底被裁剪时，回执要报原长、省略条数，并写明约束全保留。
  const compactEnv = {
    cfg: { capsuleMaxChars: 4600, anchorMaxTokens: 1500 },
    assistantCompact: async (execArg, opts) => ({
      ok: true,
      status: 'ok',
      tokensBefore: 100000,
      tokensAfter: 45000,
      roi: 0.55,
      anchorPath: 'E:/a.md',
      anchorTokens: 10,
      anchorOverBudget: false,
      capsuleChars: 4550,
      capsuleRawChars: 7200,
      capsuleTrimmed: true,
      capsuleOmitted: 6,
      capsuleSource: 'mechanism',
      capsuleOverBudget: true,
      remaining: 3,
      mode: opts.mode,
    }),
  };
  const r = await pmHandoverTool(compactEnv).execute({ action: 'compact', capsule: '目标：机制' }, exec);
  check('compact 机制胶囊裁剪后回执',
    r.text.indexOf('胶囊原长 7200 字') !== -1 && r.text.indexOf('已按优先级裁剪并省略 6 条摘录句，约束全部保留') !== -1,
    r.text);
  check('compact 裁剪回执不再说正文未裁', r.text.indexOf('正文未裁') === -1, r.text);
}

/* ---------------- 换任 rotate：留痕、归档与承接项 ---------------- */

const rotWs = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-handover-rotate-'));
const rotPath = path.join(rotWs, '_Project_Meta', 'Demo', 'Handover.md');
fs.mkdirSync(path.dirname(rotPath), { recursive: true });
const rotSteps = [];
const rotEnv = {
  cfg,
  resolveWs: () => rotWs,
  roleOf: () => ({ role: 'project', project: 'Demo', task: '' }),
  handoverFor: () => ({ path: rotPath, kind: 'project', role: 'project', project: 'Demo' }),
  noteHandoverStep: (e, kind, data) => rotSteps.push({ kind, data }),
};
const rotTool = pmHandoverTool(rotEnv);
const rotOld = [
  '# 交接文档', '',
  '## 1 正在做的事', '推进中', '',
  '## 2 下一步', '- 补齐回滚分支', '- 复跑自测', '',
  '## 3 待用户决定', '- 是否保留旧接口', '',
  '## 5 风险与禁区', '- 不得改动配置', '',
  '## 6 关键路径', '- D:/ws/deploy', '',
].join(NL2);
const rotFirst = await rotTool.execute({ action: 'rotate', text: rotOld.replace('推进中', '首次') }, null);
check('rotate 原交接不存在时直接新建', /原交接不存在，直接新建/.test(rotFirst.text), rotFirst.text);
check('rotate 返回新交接路径与字节', rotFirst.text.indexOf(rotPath) !== -1 && /（\d+ B）/.test(rotFirst.text), rotFirst.text);
check('rotate 首次无承接项', /承接项：无/.test(rotFirst.text), rotFirst.text);
check('rotate 首次不记归档', rotSteps.every((s) => s.kind !== 'archive'), JSON.stringify(rotSteps.map((s) => s.kind)));
eq('rotate 首次仍记 rotate 留痕', rotSteps.filter((s) => s.kind === 'rotate').length, 1);

rotSteps.length = 0;
const rotSecond = await rotTool.execute({ action: 'rotate', text: rotOld.replace('推进中', '第二次') }, null);
eq('rotate 留痕顺序', rotSteps.map((s) => s.kind), ['read', 'archive', 'new', 'rotate']);
const rotArchive = rotSteps.find((s) => s.kind === 'archive');
check('rotate 归档 sha256 与副本一致', !!rotArchive && fileSha256(rotArchive.data.dest) === rotArchive.data.sha256, rotArchive && rotArchive.data.dest);
check('rotate 返回归档路径与字节', /归档 `/.test(rotSecond.text) && rotSecond.text.indexOf(rotArchive.data.dest) !== -1, rotSecond.text);
check('rotate 体检通过', /体检 通过/.test(rotSecond.text), rotSecond.text);
check('rotate 返回承接项', /承接项 1：补齐回滚分支/.test(rotSecond.text) && /承接项需自行并入新正文/.test(rotSecond.text), rotSecond.text);

const rotMany = ['## 2 下一步'].concat(Array.from({ length: 10 }, (_, i) => '- 事项' + (i + 1))).join(NL2);
eq('承接项提取上限为 8', carryItemsOf(rotMany, 8).length, 8);
await rotTool.execute({ action: 'rotate', text: rotMany }, null);
const rotCapped = await rotTool.execute({ action: 'rotate', text: rotMany }, null);
eq('rotate 返回承接项最多 6 条', rotCapped.text.split(NL2).filter((l) => /^承接项 \d+：/.test(l)).length, 6);

/* ---------------- 换任硬闸：rotate 留痕判据 ---------------- */

const gateBase = {
  flow: { rotatedAt: 3000, newAt: 4000, archivePath: 'E:/arch/a.md', archiveSha256: 'abc' },
  archiveSha256: 'abc',
  archiveMtimeMs: 3500,
  handoverMtimeMs: 4000,
  lint: { verdict: '通过', reasons: [] },
  lock: 'clean',
  compactionPending: false,
  openToolCalls: 0,
};
const gateWith = (patch) => judgeRotateGate(Object.assign({}, gateBase, patch, {
  flow: Object.assign({}, gateBase.flow, patch.flow || {}),
}));
check('硬闸：留痕齐全通过', gateWith({}).ok === true, JSON.stringify(gateWith({}).lines));
check('硬闸：缺 rotate 拒绝', gateWith({ flow: { rotatedAt: 0 } }).ok === false);
check('硬闸：归档 sha256 不一致拒绝', gateWith({ archiveSha256: 'def' }).ok === false);
check('硬闸：newAt 早于归档拒绝', gateWith({ flow: { newAt: 3000 }, handoverMtimeMs: 3000, archiveMtimeMs: 3500 }).ok === false);
check('硬闸：结构不合格拒绝', gateWith({ lint: { verdict: '不合格', reasons: ['缺一节'] } }).ok === false);
check('硬闸：压缩锁未闭合拒绝', gateWith({ lock: 'open' }).ok === false);
check('硬闸：未闭合工具调用超限拒绝', gateWith({ openToolCalls: 2 }).ok === false);
{
  // M-3：读数缺失仍放行（不误拦主动换任），但必须带告警并写进闸门行。
  const missing = gateWith({ openToolCalls: undefined });
  check('硬闸：读数缺失仍放行', missing.ok === true, JSON.stringify(missing.lines));
  check('硬闸：读数缺失带告警字段', missing.warn.indexOf('切换时未取到未闭合调用数') !== -1, JSON.stringify(missing.warn));
  check('硬闸：读数缺失行写明按放行', /读数缺失，按放行/.test(missing.lines.join(String.fromCharCode(10))), missing.lines.join(String.fromCharCode(10)));
  const known = gateWith({ openToolCalls: 0 });
  check('硬闸：读数正常无告警', known.warn.length === 0 && /（0 个）/.test(known.lines.join(String.fromCharCode(10))), JSON.stringify(known.warn));
}

/* ---------------- 召回视图：关键词、结构过滤、around 与空结果 ---------------- */

const recallExec = { agent: { session: { header: { id: 'session-recall-selftest' }, events: RECORDS } } };
const recallStatus = pmStatusTool(Object.assign({}, env, {
  selfId: () => 'session-recall-selftest',
  roleOf: () => ({ role: 'project', project: 'Demo', task: '' }),
}), stateStub());
const litView = await recallStatus.execute({ view: 'recall', query: '权限不足', mode: 'literal' }, recallExec);
check('召回视图：字面命中失败结果', /seq 8/.test(litView.text) && /失败/.test(litView.text), litView.text.slice(0, 160));
const mergedView = await recallStatus.execute({ view: 'recall', query: '权限不足', mode: 'literal' }, recallExec);
check('召回视图：全量命中与合并组', /全量命中 2 条/.test(mergedView.text) && /合并 1 组/.test(mergedView.text) && /出现 2 次/.test(mergedView.text), mergedView.text.slice(0, 200));
check('召回视图：组内序号与指针', /同组 seq：8、9/.test(mergedView.text) && /around=<seq>/.test(mergedView.text), mergedView.text.slice(0, 240));
const relView = await recallStatus.execute({ view: 'recall', query: '回滚', mode: 'literal', order: 'relevance' }, recallExec);
check('召回视图：顺序字段', /顺序 time/.test(litView.text) && /顺序 relevance/.test(relView.text), relView.text.slice(0, 200));
const structView = await recallStatus.execute({ view: 'recall', mode: 'structural', filter: 'type:tool/result, error:true' }, recallExec);
check('召回视图：结构过滤', /seq 8/.test(structView.text) && /8、9/.test(structView.text) && /出现 2 次/.test(structView.text), structView.text.slice(0, 200));
const emptyView = await recallStatus.execute({ view: 'recall', query: '完全不存在的词组xyz', mode: 'literal' }, recallExec);
check('召回视图：空结果引导', /没有命中/.test(emptyView.text) && /ho_status\(view="recall"/.test(emptyView.text), emptyView.text.slice(0, 200));
await throwsWith('召回视图：query 与 around 冲突', () => recallStatus.execute({ view: 'recall', query: '权限', around: 8 }, recallExec), /互斥/);
const aroundView = await recallStatus.execute({ view: 'recall', around: 8 }, recallExec);
check('召回视图：around 展开前后事件', /邻近事件/.test(aroundView.text) && /seq 5/.test(aroundView.text) && /seq 10/.test(aroundView.text), aroundView.text.slice(0, 200));
check('召回视图：邻域标注消息序号', /消息 #8/.test(aroundView.text), aroundView.text.slice(0, 240));
const msgView = await recallStatus.execute({ view: 'recall', msg: 8 }, recallExec);
check('召回视图：定向读第 n 条消息', /消息 #8/.test(msgView.text) && /seq 8/.test(msgView.text) && /写入失败：权限不足/.test(msgView.text), msgView.text.slice(0, 240));
const msgRangeView = await recallStatus.execute({ view: 'recall', msg: 6, msg_end: 8 }, recallExec);
check('召回视图：读取 n 到 n+k 区间', /消息 #6–#8/.test(msgRangeView.text) && /消息 #6/.test(msgRangeView.text) && /消息 #8/.test(msgRangeView.text) && /seq 7/.test(msgRangeView.text), msgRangeView.text.slice(0, 260));
const msgLastView = await recallStatus.execute({ view: 'recall', msg: -1 }, recallExec);
check('召回视图：负值从末尾倒数', /消息 #12/.test(msgLastView.text) && /seq 30/.test(msgLastView.text) && /回滚分支已完成/.test(msgLastView.text), msgLastView.text.slice(0, 200));
const msgOutView = await recallStatus.execute({ view: 'recall', msg: 99 }, recallExec);
check('召回视图：消息越界给出范围提示', /超出范围/.test(msgOutView.text) && /共 12 条/.test(msgOutView.text), msgOutView.text.slice(0, 200));
const msgOrderView = await recallStatus.execute({ view: 'recall', msg: 10, msg_end: 8 }, recallExec);
check('召回视图：区间倒置给出提示', /起止倒置/.test(msgOrderView.text), msgOrderView.text.slice(0, 200));
const msgPageView = await recallStatus.execute({ view: 'recall', msg: 1, msg_end: 5, limit: 2 }, recallExec);
check('召回视图：区间分页给出续读', /本页 2 条/.test(msgPageView.text) && /msg=3, msg_end=5/.test(msgPageView.text), msgPageView.text.slice(0, 260));
await throwsWith('召回视图：msg 与 query 互斥', () => recallStatus.execute({ view: 'recall', msg: 1, query: '回滚' }, recallExec), /互斥/);
await throwsWith('召回视图：msg 与 around 互斥', () => recallStatus.execute({ view: 'recall', msg: 1, around: 8 }, recallExec), /互斥/);
await throwsWith('召回视图：char_offset 不能用于区间', () => recallStatus.execute({ view: 'recall', msg: 6, msg_end: 8, char_offset: 1 }, recallExec), /单条/);
await throwsWith('召回视图：char_offset 必须配 msg', () => recallStatus.execute({ view: 'recall', char_offset: 1 }, recallExec), /缺少.*msg/);
const radiusZero = await recallStatus.execute({ view: 'recall', around: 8, radius: 0 }, recallExec);
check('召回视图：radius=0 只返回中心事件', /半径 0/.test(radiusZero.text) && /seq 8/.test(radiusZero.text) && !/seq 5/.test(radiusZero.text), radiusZero.text.slice(0, 200));
await throwsWith('召回视图：radius 超上限被拒', () => recallStatus.execute({ view: 'recall', around: 8, radius: 99 }, recallExec), /radius/);
{
  const exclRecords = [
    user(1, '这里讨论目标词。'),
    ev(2, 'assistant/message', {
      message: {
        role: 'assistant',
        content: [{ type: 'tool-call', id: 'c-excl', name: 'ho_status', arguments: '{"view":"recall","query":"+目标词 +不存在词"}' }],
      },
    }),
  ];
  const exclExec = { agent: { session: { header: { id: 'session-recall-selftest-excl' }, events: exclRecords } } };
  const exclStatus = pmStatusTool(Object.assign({}, env, {
    selfId: () => 'session-recall-selftest-excl',
    roleOf: () => ({ role: 'project', project: 'Demo', task: '' }),
  }), stateStub());
  const exclView = await exclStatus.execute({ view: 'recall', query: '+目标词 +不存在词', mode: 'auto' }, exclExec);
  check('当前工具调用不挡 auto 放宽', /已放宽/.test(exclView.text) && /消息 #1/.test(exclView.text) && !/seq 2/.test(exclView.text), exclView.text.slice(0, 320));
}
{
  const longText = '甲'.repeat(22000) + '乙';
  const LONG_RECORDS = [user(1, longText), user(2, '短消息')];
  const longExec = { agent: { session: { header: { id: 'session-recall-selftest-long' }, events: LONG_RECORDS } } };
  const longStatus = pmStatusTool(Object.assign({}, env, {
    selfId: () => 'session-recall-selftest-long',
    roleOf: () => ({ role: 'project', project: 'Demo', task: '' }),
  }), stateStub());
  const longSlice = readMessages(LONG_RECORDS, { from: 1 });
  check('定向读取绕过检索截断保留全文', longSlice.messages[0].text.length === 22001, String(longSlice.messages[0].text.length));
  const longView = await longStatus.execute({ view: 'recall', msg: 1 }, longExec);
  check('召回视图：超长正文首屏给出续读偏移', /正文第 1–6000 字符/.test(longView.text) && /char_offset=6000/.test(longView.text), longView.text.slice(-260));
  const longMid = await longStatus.execute({ view: 'recall', msg: 1, char_offset: 6000 }, longExec);
  check('召回视图：char_offset 中段续读', /正文第 6001–12000 字符/.test(longMid.text) && /char_offset=12000/.test(longMid.text), longMid.text.slice(-200));
  const longNext = await longStatus.execute({ view: 'recall', msg: 1, char_offset: 18000 }, longExec);
  check('召回视图：char_offset 续读正文末尾', /已到末尾/.test(longNext.text) && /乙/.test(longNext.text), longNext.text.slice(-200));
  const longRange = await longStatus.execute({ view: 'recall', msg: 1, msg_end: 2 }, longExec);
  check('召回视图：区间读取超长条目提示单读', /已截断：全文 22001 字符/.test(longRange.text) && /短消息/.test(longRange.text), longRange.text.slice(0, 240));
}

/* ---------------- 建会话：角色可核验 + 中止 ---------------- */

const roleStore = new Map();
let roleWrites = 0;
let roleSeq = 0;
function createEnv(opts) {
  const o = opts || {};
  return {
    controller: () => ({
      create: async () => ({ sessionId: 'sid-role-' + (++roleSeq) }),
      rename: async () => {},
    }),
    writeRole: (sid, patch) => {
      roleWrites += 1;
      if (o.throwOnWrite === true) throw new Error('磁盘只读');
      if (o.dropWrite !== true) roleStore.set(sid, Object.assign({}, patch));
    },
    roleEntryOf: (sid) => roleStore.get(sid) || null,
    applyScopedLive: () => {},
  };
}

roleWrites = 0;
const madeOk = await newSessionIn(createEnv(), { cwd: 'C:/x', role: 'global' });
check('建会话后角色可核验', madeOk.sessionId !== '' && !madeOk.error, madeOk.error || '无 sessionId');
check('角色表立即有条目', (roleStore.get(madeOk.sessionId) || {}).role === 'global');

roleWrites = 0;
const madeDrop = await newSessionIn(createEnv({ dropWrite: true }), { cwd: 'C:/x', role: 'project', project: 'Demo' });
check('角色写不进时补写一次并显式报错', roleWrites === 2 && /角色登记失败/.test(madeDrop.error || ''), '写次 ' + roleWrites + ' / ' + (madeDrop.error || '无错误'));
check('角色登记失败仍保留已建会话', String(madeDrop.sessionId).indexOf('sid-role-') === 0);

const madeThrow = await newSessionIn(createEnv({ throwOnWrite: true }), { cwd: 'C:/x', role: 'misc', task: 't' });
check('角色写入抛错时带原因', /角色登记失败：磁盘只读/.test(madeThrow.error || ''), madeThrow.error || '无错误');

check('中止文案统一', /^已中止：/.test(ABORTED_TEXT));
const t0 = Date.now();
const whyAbort = await abortableDelay(5000, AbortSignal.abort());
check('中止等待立即返回', whyAbort === 'aborted' && Date.now() - t0 < 2000, whyAbort + ' / ' + (Date.now() - t0) + 'ms');
const peerAbort = await pmPeerTool(envGlobal).execute({ action: 'wait', session_id: 'sid-x', timeout_ms: 120000 }, { signal: AbortSignal.abort() });
check('peer wait 中止即返回', /已中止/.test(peerAbort.text), peerAbort.text);

/* ---------------- 中止必须发生在等待途中也生效 ---------------- */

const midCtl = new AbortController();
const midT0 = Date.now();
const midTimer = setTimeout(() => midCtl.abort(), 120);
const whyMid = await abortableDelay(5000, midCtl.signal);
clearTimeout(midTimer);
const midElapsed = Date.now() - midT0;
check('等待中途中止 2 秒内返回', whyMid === 'aborted' && midElapsed < 2000, whyMid + ' / ' + midElapsed + 'ms');

/* ---------------- 中止不导致重复投递 ---------------- */

let prompts = 0;
const sendExec = { agent: { session: { header: { id: 'session-send-probe' } } } };
const sendEnv = (onPrompt) => Object.assign({}, env, {
  controller: () => ({ prompt: onPrompt }),
});

const sendPre = new AbortController();
sendPre.abort();
const preSend = await pmPeerTool(sendEnv(async () => { prompts += 1; return { accepted: true }; }))
  .execute({ action: 'send', session_id: 'sid-target', message: 'hi' }, Object.assign({}, sendExec, { signal: sendPre.signal }));
check('投递前中止不发送', /已中止/.test(preSend.text) && prompts === 0, 'prompts=' + prompts);

prompts = 0;
const sendMid = new AbortController();
const midSend = await pmPeerTool(sendEnv(async () => {
  prompts += 1;
  sendMid.abort();
  throw new Error('transport closed');
})).execute({ action: 'send', session_id: 'sid-target', message: 'hi' }, Object.assign({}, sendExec, { signal: sendMid.signal }));
check('投递途中中止只投一次且不重试', /已中止/.test(midSend.text) && prompts === 1, prompts + ' 次 / ' + midSend.text);

/* ---------------- 归档会话投递前拦下 ---------------- */
{
  const archEnv = Object.assign({}, env, {
    controller: () => ({ prompt: async () => { throw new Error('不该走到投递'); } }),
    registry: () => ({ archivedSessionIds: ['session-archived'] }),
  });
  let thrown = '';
  try {
    await pmPeerTool(archEnv).execute({ action: 'send', session_id: 'session-archived', message: 'hi' }, sendExec);
  } catch (e) { thrown = String(e && e.message ? e.message : e); }
  check('投递前拦下已归档会话', /已归档/.test(thrown) && /unarchive/.test(thrown), thrown || '(未抛出)');
  let past = 0;
  const liveEnv = Object.assign({}, env, {
    controller: () => ({ prompt: async () => { past += 1; return { accepted: true }; } }),
    registry: () => ({ archivedSessionIds: ['session-other'] }),
  });
  const live = await pmPeerTool(liveEnv).execute({ action: 'send', session_id: 'session-target', message: 'hi' }, sendExec);
  check('未归档会话照常投递', past === 1 && /accepted=true/.test(live.text), live.text);
}

/* ---------------- 早退留痕：每原因一条、去重生效 ---------------- */

const skipLines = [];
let skipNow = 1000;
const noteSkip = createSkipLogger({
  now: () => skipNow,
  write: (line) => skipLines.push(line),
  pct: (v) => String(Math.round(v * 100)),
});
check('留痕首条写入', noteSkip('sid-a', 'no-role', 0.13) === true && skipLines.length === 1);
check('留痕同 sid+reason 去重', noteSkip('sid-a', 'no-role', 0.5) === false && skipLines.length === 1);
check('留痕换原因另写一条', noteSkip('sid-a', 'plain', 0.13) === true && skipLines.length === 2);
check('留痕带 sid 与比例', skipLines[0] === '自触发跳过 sid=sid-a reason=no-role ratio=13', skipLines[0]);
skipNow += 300001;
check('留痕 5 分钟后重新写', noteSkip('sid-a', 'no-role', 0.2) === true && skipLines.length === 3);

/* ---------------- 留痕与可中止等待：静态核对 ---------------- */

for (const reason of ['no-sid', 'subagent', 'no-role', 'plain', 'inline-inflight', 'no-pressure', 'not-triggered', 'open-tool-calls']) {
  check('自触发留痕 reason=' + reason, autoBlock.indexOf("noteTriggerSkip(sid, '" + reason + "'") !== -1);
}
check('压缩次数上限留痕已移除', autoBlock.indexOf("noteTriggerSkip(sid, 'compaction-limit'") === -1);
const skipSrc = fs.readFileSync(new URL('./lib/skip-log.mjs', import.meta.url), 'utf8');
check('自触发留痕带 sid/ratio', skipSrc.indexOf("'自触发跳过 sid='") !== -1 && skipSrc.indexOf("' ratio='") !== -1);
check('自触发留痕按 sid+reason 去重', skipSrc.indexOf('ttlMs') !== -1 && skipSrc.indexOf('300000') !== -1);
check('插件入口接统一留痕器', autoBlock.indexOf('createSkipLogger') !== -1);

const peerSrc = fs.readFileSync(new URL('./tools/peer.mjs', import.meta.url), 'utf8');
check('peer 阻塞等待可中止', peerSrc.indexOf('abortableDelay') !== -1 && peerSrc.indexOf('signalOf(exec)') !== -1 && peerSrc.indexOf('ABORTED_TEXT') !== -1);
const compactToolSrc = fs.readFileSync(new URL('./tools/compact.mjs', import.meta.url), 'utf8');
check('助手压缩入口走统一闸门', compactToolSrc.indexOf('env.assistantCompact') !== -1);
const gateSrc = fs.readFileSync(new URL('./lib/compact-gate.mjs', import.meta.url), 'utf8');
check('助手压缩闸门已删旧两项', gateSrc.indexOf('提示注入') === -1 && gateSrc.indexOf('交接更新时间') === -1);
check('助手压缩闸门含锚点与工具闭合', gateSrc.indexOf('锚点可写') !== -1 && gateSrc.indexOf('压缩计数') === -1
  && gateSrc.indexOf('未闭合工具调用') !== -1);
const moverSrc = fs.readFileSync(new URL('./lib/mover.mjs', import.meta.url), 'utf8');
check('批处理启动器先切 UTF-8 代码页', moverSrc.indexOf("'chcp 65001 >nul'") !== -1);

/* ---------------- 修复覆盖：结构断言与最小行为断言 ---------------- */

const statusSrc = fs.readFileSync(new URL('./tools/ho_status.mjs', import.meta.url), 'utf8');
const roleSrc = fs.readFileSync(new URL('./lib/role-assembly.mjs', import.meta.url), 'utf8');
const checkpointSrc = fs.readFileSync(new URL('./lib/checkpoint.mjs', import.meta.url), 'utf8');
const successionSrc = fs.readFileSync(new URL('./lib/succession.mjs', import.meta.url), 'utf8');

// D-115 / D-116 / D-125：已删除的配置、参数与状态。
eq('D-115 快照最小间隔配置已移除', dflt.snapshotMinGapMs, undefined);
check('D-116 boundary 参数已移除', pmHandoverTool(envGlobal).parameters.properties.boundary === undefined);
check('D-125 skipTierOnce 已移除', statusSrc.indexOf('skipTierOnce') === -1);

// D-104 / D-133：在任命名按历史最大号 +1，类别尾号不计入代数。
eq('D-104 无在任时全局命名为 全局1', nextName({ lineages: {} }, '全局'), '全局1');
eq('D-104 已有全局时最大号 +1',
  nextName({ lineages: { 全局: { current: { name: '全局3' }, history: [{ name: '全局2' }] } } }, '全局'), '全局4');
eq('D-133 类别尾号不计入代数',
  nextName({ lineages: { Demo2: { current: { name: 'Demo2' }, history: [] } } }, 'Demo2'), 'Demo3');

// D-109：初始化错误去重且有上限。
const ie = createInitErrors(50);
ie.push('同一条');
ie.push('同一条');
eq('D-109 初始化错误去重', ie.length, 1);
for (let i = 0; i < 60; i += 1) ie.push('错误 ' + i);
eq('D-109 初始化错误上限 50', ie.length, 50);

// D-126：跳过日志触顶后按插入序淘汰未过期键。
{
  const note = createSkipLogger({ ttlMs: 1000, maxKeys: 2, now: () => 0, write: () => {} });
  note('a', 'x', 0.1);
  note('b', 'x', 0.1);
  note('c', 'x', 0.1);
  eq('D-126 仍在窗口内的键仍被去重', note('c', 'x', 0.1), false);
  eq('D-126 未过期键按插入序淘汰', note('a', 'x', 0.1), true);
}

// D-111：严格模式下短号解析不到返回空串。
eq('D-111 严格短号解析不到返回空串', resolveShortSid({ cacheDir: () => '' }, 'abc123', { strict: true }), '');
eq('D-111 非严格模式保留原样', resolveShortSid({ cacheDir: () => '' }, 'abc123'), 'abc123');

// 设置页角色互转：ask/auto/direct 必须原样透传。把 ask 折成 auto 会在未确认时搬移文件。
{
  const seen = [];
  const api = createApi({
    log: () => {},
    applyRole: async (o) => {
      seen.push(o.migrate);
      return { ok: true, role: o.role, live: false, delivered: false };
    },
  }, { name: 'selftest', version: '0' });
  const box = { session_id: 'session-api', role: 'project', project: 'P' };
  await api.call('role', Object.assign({}, box));
  await api.call('role', Object.assign({}, box, { migrate: 'ask' }));
  await api.call('role', Object.assign({}, box, { migrate: 'auto' }));
  await api.call('role', Object.assign({}, box, { migrate: 'direct' }));
  eq('设置页角色互转：缺省为 ask', seen[0], 'ask');
  eq('设置页角色互转：ask 原样透传', seen[1], 'ask');
  eq('设置页角色互转：auto 原样透传', seen[2], 'auto');
  eq('设置页角色互转：direct 原样透传', seen[3], 'direct');
}

// D-124：摘要静默期可配置。
eq('D-124 摘要静默期默认 2 分钟', dflt.summaryQuietMs, 120000);
eq('D-124 摘要静默期可覆盖', resolveConfig({ summaryQuietMs: 1000 }).summaryQuietMs, 1000);

// D-162：日志解码返回带状态结果。
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-handover-decode-'));
  const plain = path.join(dir, 'log.txt');
  fs.writeFileSync(plain, '{"type":"user/message","seq":1}' + String.fromCharCode(10), 'utf8');
  eq('D-162 明文日志解码状态为 ok', decodeLogResult(plain).status, 'ok');
  eq('D-162 读不到时状态为 unreadable', decodeLogResult(path.join(dir, 'nope.txt')).status, 'unreadable');
}

// D-165：规则文件读不到时同步检查不抛错。
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-handover-sync-'));
  fs.mkdirSync(path.join(dir, '_Control_Center'), { recursive: true });
  let okSync = true;
  try { syncCheck(dir); } catch { okSync = false; }
  check('D-165 规则缺失时同步检查不抛错', okSync);
}

// D-154：全局总注册只更新任务行，人工备注原样保留。
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-handover-refs-'));
  const file = path.join(dir, '_Control_Center', 'records', 'systems.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = ['# 体系注册（全局）', '', '人工备注：保留本行', '', '| 任务 | 类别 | 体系文件 |', '|---|---|---|', '| 手工 | 说明 | 备注保留 |', ''].join(String.fromCharCode(10));
  fs.writeFileSync(file, text, 'utf8');
  const r = syncGlobalRefs(dir);
  check('D-154 注册同步保留人工备注', r.body.indexOf('人工备注') !== -1 && r.body.indexOf('备注保留') !== -1, r.body);
}

// D-143：体检枚举全部任务目录，缺 System.md 也计入。
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-handover-regcheck-'));
  fs.mkdirSync(path.join(dir, '_Control_Center', 'tasks', 'NoReg'), { recursive: true });
  const r = checkRegistries(dir);
  check('D-143 未创建 System.md 的任务也计入',
    r.rows.some((row) => row.exists === false) && r.unset === 1, JSON.stringify(r));
}

// D-153：校验错误真正写入 errors。
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-handover-prof-'));
  const file = path.join(dir, '_Project_Meta', 'Demo', 'project.profile.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{ 坏 JSON', 'utf8');
  const v = validateProfile(dir, { role: 'project', project: 'Demo' });
  check('D-153 解析失败写入 errors', v.errors.length === 1 && /解析失败/.test(v.errors[0]), JSON.stringify(v.errors));
}

// 对齐检查：分组、判定、渲染上限与「无全局在任不建会话」。
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-handover-align-'));
  fs.mkdirSync(path.join(dir, '_Control_Center', 'records'), { recursive: true });
  fs.mkdirSync(path.join(dir, '_Control_Center', 'rules'), { recursive: true });
  fs.mkdirSync(path.join(dir, '_Project_Meta', 'Demo'), { recursive: true });
  const r = alignReport(dir, { cfg: {} });
  check('align 未接入工作区时标未接入', alignReport(path.join(dir, 'nowhere'), { cfg: {} }).connected === false);
  check('align 报出骨架未注册', r.profiles.some((p) => p.name === 'Demo' && !p.exists), JSON.stringify(r.profiles));
  check('align 报出体系注册缺文件', r.registries.rows.some((x) => !x.exists), JSON.stringify(r.registries.rows));
  check('align 报出在任登记缺条目', r.office.unregistered.some((u) => u.name === 'Demo'), JSON.stringify(r.office.unregistered));
  check('align 报出副本整份缺失', r.copies.some((c) => c.exists === false), JSON.stringify(r.copies.slice(0, 3)));
  check('align 判定有缺项', alignHasGap(r) === true);
  const text = renderAlign(r, { version: '9.9.9' });
  check('align 文本含判定行', /判定：/.test(text) && /9\.9\.9/.test(text), text.slice(0, 80));
  check('align 文本不超过 40 行', text.split(String.fromCharCode(10)).length <= 40, String(text.split(String.fromCharCode(10)).length));
  const rc = alignReport(dir, { cfg: { softRatio: 0.5, directPeer: 'off' } });
  check('align 报出配置改动', rc.config.some((c) => c.key === 'softRatio') && rc.config.some((c) => c.key === 'directPeer'), JSON.stringify(rc.config));

  // 机制规则随插件分发、不落工作区：已存在的同名文件要作为遗留副本报出来，供对齐检查处置。
  fs.writeFileSync(path.join(dir, '_Control_Center', 'rules', 'Team_Collab_Rules.md'), '# 团队协作规则\n', 'utf8');
  const rl = alignReport(dir, { cfg: {} });
  check('align 报出遗留机制规则副本', rl.legacy.some((x) => x.name === 'Team_Collab_Rules.md'), JSON.stringify(rl.legacy));
  check('align 遗留副本计入缺项', alignHasGap(rl) === true);
  check('align 文本列出遗留副本', /遗留机制规则副本/.test(renderAlign(rl, { version: '9.9.9' })));

  const officeFile = path.join(dir, '_Control_Center', 'records', 'Office.json');
  const envBase = { log: () => {}, cfg: { workspaceRoot: dir } };
  const noGlobal = await createApi(envBase, { name: 'selftest', version: '0' }).call('align.wake', {});
  check('align.wake 无全局在任时报错', noGlobal.ok === false && /没有全局在任会话/.test(noGlobal.error.message), JSON.stringify(noGlobal));
  check('align.wake 无全局在任时不建会话', noGlobal.error.message.indexOf('不会替你新建会话') !== -1);

  fs.writeFileSync(officeFile, JSON.stringify({ version: 1, lineages: { '全局': { kind: 'global', project: '', task: '', current: { name: '全局X', sessionId: 'session-align', since: '2026-01-01 00:00 +0800', note: '' }, history: [] } } }), 'utf8');
  const sent = [];
  const envWith = {
    log: () => {},
    cfg: { workspaceRoot: dir },
    controller: () => ({
      prompt: async (req) => { sent.push(req); return { accepted: true }; },
    }),
  };
  const woke = await createApi(envWith, { name: 'selftest', version: '9.9.9' }).call('align.wake', {});
  check('align.wake 投递成功', woke.ok === true && woke.value.sessionId === 'session-align' && woke.value.accepted === true, JSON.stringify(woke));
  check('align.wake 唤醒词含内置文件绝对路径', sent.length === 1 && sent[0].content[0].text.indexOf(alignDocPath()) !== -1, sent.length ? sent[0].content[0].text.slice(0, 120) : '未投递');
  check('align.wake 唤醒词写明先问再写', sent.length === 1 && /未获我的选择前不要写任何文件/.test(sent[0].content[0].text));
}

// 平台口径：登记名与 _Misc 段判定按平台折叠大小写（Linux 区分），部署后补登全局在任。
{
  const store = { lineages: { Demo: { kind: 'project', project: 'Demo', current: { name: 'Demo1', sessionId: 's1' }, history: [] } } };
  const fold = process.platform === 'win32' || process.platform === 'darwin';
  const hit = resolveOffice(store, 'demo');
  check('登记名匹配按平台折叠大小写', fold ? hit.ok === true : hit.ok === false, JSON.stringify(hit));
  check('登记名精确匹配照常可用', resolveOffice(store, 'Demo').ok === true);
  check('_Misc 段按整段判定',
    hasPathSegment('/tmp/ws/_Misc/tasks/x', '_Misc') === true && hasPathSegment('/home/u/misc-project', '_Misc') === false,
    String(hasPathSegment('/tmp/ws/_Misc/tasks/x', '_Misc')) + '/' + String(hasPathSegment('/home/u/misc-project', '_Misc')));
  const apiSrc = fs.readFileSync(new URL('./lib/api.mjs', import.meta.url), 'utf8');
  check('一键部署后补登全局在任', /registerGlobalIfAbsent\(env, scaffold\.root/.test(apiSrc), apiSrc.slice(0, 40));
}

// D-160 / D-161 / D-168：状态输出上限与类型化会话 id 校验。
eq('D-160 状态输出上限 300 行', STATUS_MAX_LINES, 300);
check('D-160 gate 与 recall 共用上限', /STATUS_MAX_LINES/.test(statusSrc));
check('D-161 tokens 视图校验跨会话', /跨会话体检仅对全局会话开放/.test(statusSrc));
check('D-168 会话 id 比较前补前缀', /normSid/.test(statusSrc) && /indexOf\('session-'\) === 0/.test(statusSrc));

// D-166 / D-148 / D-107 / D-149：短号口径、客户端 note、授权回退与字节双判。
check('D-166 短号取末 8 位',
  /slice\(-8\)/.test(fs.readFileSync(new URL('./lib/brief.mjs', import.meta.url), 'utf8')));
check('D-148 客户端读 r.note',
  /r\.note/.test(fs.readFileSync(new URL('./client.js', import.meta.url), 'utf8')));
check('D-107 HTTP 回退含 consent 动作',
  /consent\.grant/.test(fs.readFileSync(new URL('./lib/webroute.mjs', import.meta.url), 'utf8')));
{
  const src = fs.readFileSync(new URL('./lib/extra-prompt.mjs', import.meta.url), 'utf8');
  check('D-149 字符与字节双判', /Buffer\.byteLength/.test(src) && /56 \* 1024/.test(src));
}

// D-103 / D-108 / D-110 / D-129：装配的结构不变式。
check('D-103 角色写入与提示段共用工作区解析',
  /唯一的工作区解析入口/.test(roleSrc) && /workspaceForSid/.test(roleSrc));
check('D-108 roleGating=off 文案写「除子会话外」', /除子会话外/.test(roleSrc));
check('D-129 全局名不采信标题', /全局名不采信会话标题/.test(roleSrc));
check('D-110 无 tools.guard 时留痕并降级',
  /无 tools\.guard/.test(fs.readFileSync(new URL('./lib/tool-registry.mjs', import.meta.url), 'utf8')));
check('D-105 装配只认角色注册文件', /registeredOnly: true/.test(roleSrc));
{
  let wsRejected = false;
  try { registerHolder('', { kind: 'project', project: 'X', name: 'a', sessionId: 's' }); } catch { wsRejected = true; }
  check('D-112 无工作区根拒绝登记', wsRejected);
}

// D-122 / D-136 / D-137 / D-138 / D-140 / D-146：文件名、硬闸与写盘口径。
check('D-122 微快照文件名带毫秒',
  /micro_\\d\{8\}_\\d\{6\}/.test(checkpointSrc) && /_\\d\{3\}/.test(checkpointSrc));
check('D-136 硬闸注释按 9 项', /共 9 项/.test(successionSrc));
check('D-137 换任登记原子写', /writeFileAtomic/.test(successionSrc));
{
  const src = fs.readFileSync(new URL('./tools/ho_workspace.mjs', import.meta.url), 'utf8');
  check('D-132 派发失败不再报成功',
    src.indexOf('if (!r.ok)') !== -1 && src.indexOf('已派出后台切换助手') > src.indexOf('if (!r.ok)'));
}
{
  const src = fs.readFileSync(new URL('./lib/compact-gate.mjs', import.meta.url), 'utf8');
  check('D-138 闸门不再按次数指向换任入口',
    src.indexOf('授权压缩') === -1 && src.indexOf('压缩计数') === -1 && src.indexOf('maxCompactions') === -1);
}
check('D-140 写前快照分支已删',
  /不再另做写前快照/.test(fs.readFileSync(new URL('./lib/handover-io.mjs', import.meta.url), 'utf8')));
{
  const src = fs.readFileSync(new URL('./lib/sevenzip.mjs', import.meta.url), 'utf8');
  check('D-146 探测使用配置路径', /if \(configured\) cands\.push\(configured\)/.test(src) && /probed\.has\(key\)/.test(src));
}

// D-141 / D-155 / D-156 / D-157：动作名、统一解码、协作 TTL 与不可达终结。
check('D-141 docmap 动作名为 registry-* 与 plan-*',
  /registry-write/.test(fs.readFileSync(new URL('./tools/ho_docmap.mjs', import.meta.url), 'utf8')));
check('D-155 协作不自带解码器', /decodeLog/.test(peerSrc) && peerSrc.indexOf('inflateRawSync') === -1);
check('D-156 协作注册 12 小时 TTL', /COLLAB_TTL_MS = 12 \* 60 \* 60 \* 1000/.test(peerSrc));
check('D-157 不可达成员立即终结', /不可达（已解除其协作限制）/.test(peerSrc));

/* ---------------- 全局换任通知：基线、换代与空缺 ---------------- */
const RG = (seen, cur) => judgeRotation(seen, cur);
eq('换任：首次只记基线', RG(null, { name: '全局1', sessionId: 's1' }).action, 'baseline');
eq('换任：未换代不提示', RG({ sessionId: 's1' }, { name: '全局1', sessionId: 's1' }).action, 'none');
eq('换任：换代提示一次', RG({ sessionId: 's1' }, { name: '全局2', sessionId: 's2' }).action, 'notice');
eq('换任：现任空缺不判定', RG({ sessionId: 's1' }, null).action, 'none');
eq('换任：提示后基线换成新任', RG({ sessionId: 's1' }, { name: '全局2', sessionId: 's2' }).next.sessionId, 's2');
const RSINCE = '2026-11-21 02:57 +0800';
const T_OLD = Date.parse('2026-11-20T00:00:00+08:00');
const T_NEW = Date.parse('2026-11-21T10:00:00+08:00');
eq('换任：休眠会话唤醒即提示',
  judgeRotation(null, { name: '全局20', sessionId: 's20', since: RSINCE }, T_OLD).action, 'notice');
eq('换任：新会话只记基线',
  judgeRotation(null, { name: '全局20', sessionId: 's20', since: RSINCE }, T_NEW).action, 'baseline');
eq('换任：接任时刻不可解析时只记基线',
  judgeRotation(null, { name: '全局20', sessionId: 's20' }, T_OLD).action, 'baseline');
eq('换任：起始时刻取 header 与状态的较早者', sessionStartOf(T_OLD, T_NEW), T_OLD);
eq('换任：状态更早时取状态', sessionStartOf(T_NEW, T_OLD), T_OLD);
eq('换任：两者都缺失为 0', sessionStartOf(undefined, 0), 0);
eq('换任：插件从未落状态的旧会话唤醒即提示',
  judgeRotation(null, { name: '全局20', sessionId: 's20', since: RSINCE }, sessionStartOf(T_OLD, T_NEW)).action, 'notice');
check('换任通知含新任名字与 id',
  rotationNoticeText({ name: '全局2', sessionId: 's2', since: '2026-11-21 04:00 +0800' }).indexOf('全局2') !== -1
  && rotationNoticeText({ name: '全局2', sessionId: 's2' }).indexOf('s2') !== -1);

/* ---------------- 投递唤醒：resume 先于 prompt，失败不阻断 ---------------- */
{
  const calls = [];
  const fake = {
    resume: async (id) => { calls.push('resume:' + id); },
    prompt: async (req) => { calls.push('prompt:' + req.sessionId); return { accepted: true }; },
  };
  await sendPrompt(fake, 's9', 'hi', 'queue');
  check('投递前先唤醒冷会话', calls.length === 2 && calls[0] === 'resume:s9' && calls[1] === 'prompt:s9', calls.join(','));

  const noResume = [];
  await sendPrompt({ prompt: async () => { noResume.push('prompt'); return { accepted: true }; } }, 's9', 'hi', 'queue');
  check('控制器无 resume 时照常投递', noResume.length === 1);

  const badResume = [];
  await sendPrompt({
    resume: async () => { throw new Error('already resumed'); },
    prompt: async () => { badResume.push('prompt'); return { accepted: true }; },
  }, 's9', 'hi', 'queue');
  check('resume 失败不阻断投递', badResume.length === 1);
}

const cases = [
  { t: pmStatusTool(env, { schedulerReady: () => false, schedulerError: () => 'selftest' }), a: { view: "brief" }, flag: "status" },
  { t: pmStatusTool(env, { schedulerReady: () => false, schedulerError: () => 'selftest' }), a: { view: "phase" }, flag: "status" },
  { t: pmStatusTool(env, { schedulerReady: () => false, schedulerError: () => 'selftest' }), a: { view: "pressure", simulateRatio: 0.9 }, flag: "status" },
  { t: pmStatusTool(env, { schedulerReady: () => false, schedulerError: () => 'selftest' }), a: { view: "diag" }, flag: "status" },
  { t: pmStatusTool(envGlobal, stateStub()), a: { view: "gate", scope: "all" }, flag: "gate" },
  { t: pmStatusTool(envGlobal, stateStub()), a: { view: "align" }, flag: "gate" },
  { t: pmSessionsTool(envGlobal), a: { action: "list" }, flag: "sessions" },
  { t: pmDocmapTool(envGlobal), a: { action: "rules-read", doc: "charter", section: "8.1.1.4", maxLines: 30 }, flag: "docmap" },
  { t: pmSessionsTool(envGlobal), a: { action: "office-read", query: "全局" }, flag: "office" },
  { t: pmSessionsTool(envSucceed), a: { action: "succeed" }, flag: "succeed", want: /未授权|没有授权/ },
];

for (const c of cases) {
  if (only !== "all" && only !== c.flag) continue;
  const bar = "==== " + c.t.name + " " + JSON.stringify(c.a) + " ====";
  console.log(bar);
  try {
    const out = await c.t.execute(c.a, exec);
    console.log(out.text);
    if (c.want) check(c.t.name + ' 输出符合预期', c.want.test(String(out && out.text)), c.want);
  } catch (e) {
    check(c.t.name + ' 不抛错', false, e && e.message ? e.message : String(e));
    console.log("FAILED: " + (e && e.message ? e.message : String(e)));
  }
  console.log("");
}

/* ---------------- 落位与首轮流程 ---------------- */
{
  const { workspaceTargetFor, findWorkspaceRow } = await import('./lib/place.mjs');
  const miscT = workspaceTargetFor('E:\\W', { role: 'misc' });
  check('落位：杂项指向 _Misc', !!miscT && /_Misc$/.test(miscT.path) && miscT.title === '_Misc', JSON.stringify(miscT));
  const projT = workspaceTargetFor('E:\\W', { role: 'project', project: '演示' });
  check('落位：项目指向 项目库', !!projT && projT.path.replace(/\\/g, '/').endsWith('Projects/演示/演示库') && projT.title === '演示库', JSON.stringify(projT));
  check('落位：普通角色不落位', workspaceTargetFor('E:\\W', { role: 'plain' }) === null);
  const row = findWorkspaceRow([{ id: 'w1', path: 'E:\\W\\_Misc' }], 'E:/W/_Misc/');
  check('落位：按路径匹配已注册工作区', !!row && row.id === 'w1', JSON.stringify(row));
  const { firstRoundMessageFor } = await import('./lib/manual.mjs');
  const flow = firstRoundMessageFor({ role: 'misc', task: 'X' }, { previousRole: 'plain' });
  check('首轮流程含方案与两种去向',
    flow.indexOf('初步文件体系') !== -1 && flow.indexOf('直接建立') !== -1 && flow.indexOf('继续讨论') !== -1, flow.slice(0, 200));
  // 宿主对 cwd 不符的会话只给英文原话；落位层要翻成可处置的中文。
  const { placeSession } = await import('./lib/place.mjs');
  const fakeEnv = {
    registry: () => ({
      list: () => [{ id: 'w1', title: '_Misc', path: 'E:\\W\\_Misc' }],
      get: () => ({ attachSession: async () => { throw new Error("cannot attach session 's' to workspace 'E:\\W\\_Misc': its cwd resolves to 'E:\\W\\_Bench'"); } }),
    }),
  };
  let placeMsg = '';
  try { await placeSession(fakeEnv, 's', { role: 'misc' }, 'E:\\W'); } catch (e) { placeMsg = String((e && e.message) || e); }
  check('落位：cwd 不符时给中文处置',
    placeMsg.indexOf('不允许改会话工作目录') !== -1 && placeMsg.indexOf('E:\\W\\_Bench') !== -1, placeMsg);
  const { placeNotice } = await import('./lib/place.mjs');
  const stay = placeNotice(miscT, null, '会话工作目录是「E:\\W\\_Bench」，不在「_Misc」里；DSH 不允许改会话工作目录，所以移不进去。处置：在该工作区新建会话，或让本会话留在原位。');
  check('落位：目录不符时回报留在原处并指向换任',
    stay.indexOf('留在原目录') !== -1 && stay.indexOf('换任时接任者会直接建在「_Misc」') !== -1, stay);
  check('落位：移入成功时回报工作区与新建标记',
    placeNotice(miscT, { title: '_Misc', created: true }, '') === '工作区：已移入「_Misc」（本次新建）。',
    placeNotice(miscT, { title: '_Misc', created: true }, ''));
}

/* ---------------- 内置归档器：长名按字节判断 ---------------- */
{
  const { packDirTarGz, listTarGz, extractTarGz } = await import('./lib/archive.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-handover-tar-'));
  try {
    const srcDir = path.join(root, 'src');
    // 字符数 < 100、UTF-8 字节数 > 100：旧实现按字符数判断，漏建 GNU 长名条目后被截断。
    const cnName = '对齐检查_中文长名_' + '跨平台验证'.repeat(12) + '.md';
    const asciiName = 'a'.repeat(130) + '.txt';
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, cnName), '中文内容');
    fs.writeFileSync(path.join(srcDir, asciiName), 'ascii');
    const out = path.join(root, 'pack.tar.gz');
    packDirTarGz(srcDir, out);
    const names = listTarGz(out).map((x) => x.rel);
    check('归档：中文长名按字节进长名条目', names.indexOf(cnName) !== -1, '字节 ' + Buffer.byteLength(cnName));
    check('归档：ASCII 长名进长名条目', names.indexOf(asciiName) !== -1);
    const dest = path.join(root, 'dest');
    extractTarGz(out, dest);
    check('归档：中文长名恢复后文件名与内容一致',
      fs.existsSync(path.join(dest, cnName)) && fs.readFileSync(path.join(dest, cnName), 'utf8') === '中文内容');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/* ---------------- 迁移与删除的跨平台回归 ---------------- */
{
  const { probeMove, rmTree } = await import('./lib/mover.mjs');
  const moverSrc = fs.readFileSync(new URL('./lib/mover.mjs', import.meta.url), 'utf8');
  check('迁移：模板路径用 fileURLToPath 还原（不用 URL.pathname 的百分号编码）',
    moverSrc.indexOf('fileURLToPath(import.meta.url)') !== -1 && moverSrc.indexOf('new URL(import.meta.url).pathname') === -1);
  check('迁移：删除重试按平台给目录权限位（POSIX 保留执行位）',
    moverSrc.indexOf('isDir ? 0o755 : 0o666') !== -1);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-handover-mover-'));
  try {
    // POSIX 只读目录：0555 的目录要先补权限位才删得掉子项；Windows 上按只读属性处理。
    const tree = path.join(root, 'tree');
    const ro = path.join(tree, '只读目录');
    fs.mkdirSync(ro, { recursive: true });
    fs.writeFileSync(path.join(ro, 'x.txt'), 'x');
    try {
      fs.chmodSync(path.join(ro, 'x.txt'), 0o444);
      fs.chmodSync(ro, 0o555);
    } catch { /* Windows 无 POSIX 位，忽略 */ }
    const del = await rmTree(tree);
    check('迁移：含只读目录的树可删净', del.ok === true && !fs.existsSync(tree), JSON.stringify({ ok: del.ok, exists: fs.existsSync(tree) }));
  } finally {
    try { fs.chmodSync(path.join(root, 'tree', '只读目录'), 0o755); } catch { /* 已删除 */ }
    fs.rmSync(root, { recursive: true, force: true });
  }
  if (process.platform !== 'win32') {
    const root2 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-handover-mover-link-'));
    try {
      const real = path.join(root2, '真实根');
      const link = path.join(root2, '链接根');
      fs.mkdirSync(path.join(real, '_Control_Center'), { recursive: true });
      fs.symlinkSync(real, link, 'dir');
      const p = await probeMove({ src: link, to: path.join(root2, '目标父目录') });
      check('迁移：当前根是目录符号链接时按真实位置预检',
        p.srcIsLink === true && p.copyFrom === fs.realpathSync(real) && p.ok === true, JSON.stringify({ ok: p.ok, srcIsLink: p.srcIsLink, copyFrom: p.copyFrom }));
    } finally {
      fs.rmSync(root2, { recursive: true, force: true });
    }
  }
}

/* ---------------- 第二轮跨平台优化回归 ---------------- */
{
  const { pathsInText } = await import('./lib/text.mjs');
  const hit = pathsInText('拷贝到 D:/ws/报告.md 与 /home/u/说明.txt 后核对');
  check('自由文本：正斜杠盘符路径完整提取', hit.indexOf('D:/ws/报告.md') !== -1, JSON.stringify(hit));
  check('自由文本：POSIX 绝对路径可提取', hit.indexOf('/home/u/说明.txt') !== -1, JSON.stringify(hit));
  const { repeatStats } = await import('./lib/events.mjs');
  const rs = repeatStats({ failures: [], fileReads: [{ path: '/A/x.md' }, { path: '/a/x.md' }, { path: '/A/x.md' }] });
  const wantRepeat = (process.platform === 'win32' || process.platform === 'darwin') ? 3 : 2;
  check('同文件统计按平台折叠大小写', rs.repeatFiles === wantRepeat, '实得 ' + rs.repeatFiles);
  const { projectOf } = await import('./lib/sessions.mjs');
  const proj = projectOf({ record: { identity: { cwd: path.join('/ws', 'Projects', 'Demo', 'Demo库') } } });
  check('按 cwd 的 Projects 段识别项目会话', proj.real === true && proj.project === 'Demo', JSON.stringify(proj));
  const lower = projectOf({ record: { identity: { cwd: '/ws/projects/Demo/Demo库' } } });
  if (process.platform === 'win32' || process.platform === 'darwin') {
    check('Windows 与 macOS 上小写 projects 段也认项目', lower.real === true, JSON.stringify(lower));
  } else {
    check('Linux 上小写 projects 段不误判为项目', lower.real === false, JSON.stringify(lower));
  }
  const { resolveWorkspaceFor } = await import('./lib/session-ops.mjs');
  const envWs = { resolveWs: () => '/ws', registry: () => ({ list: () => [
    { id: 'w-proj', title: '演示库', path: '/ws/Projects/演示/演示库' },
    { id: 'w-proj2', title: '演示2库', path: '/ws/Projects/演示2/演示2库' },
    { id: 'w-glob', title: '全局', path: '/ws' },
  ] }) };
  check('项目会话按路径段匹配工作区', resolveWorkspaceFor(envWs, null, 'project', '演示', '', {}) === 'w-proj');
  let boundary = '';
  try { resolveWorkspaceFor(envWs, null, 'project', '演示X', '', {}); } catch (e) { boundary = String((e && e.message) || e); }
  check('项目名整段匹配，不做前缀误配', /尚无对应工作区/.test(boundary), boundary.slice(0, 120));
  const { scanAbsolutePaths } = await import('./lib/path-scan.mjs');
  const scanRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-handover-scan-'));
  try {
    fs.writeFileSync(path.join(scanRoot, 'note.md'), '数据在 /srv/app/data 下' + String.fromCharCode(10), 'utf8');
    const scan = scanAbsolutePaths(scanRoot, { samples: 5 });
    check('绝对路径扫描覆盖常见 Linux 根', (scan.samples || []).some((s) => JSON.stringify(s).indexOf('/srv/app/data') !== -1), JSON.stringify(scan.samples));
  } finally {
    fs.rmSync(scanRoot, { recursive: true, force: true });
  }
}

console.log('');
if (fails.length) {
  console.log('SELFTEST FAIL ' + fails.length + '/' + total + ' 项：');
  for (const f of fails) console.log('  - ' + f);
  process.exitCode = 1;
} else {
  console.log('SELFTEST OK（' + total + ' 项用例全过）');
}
