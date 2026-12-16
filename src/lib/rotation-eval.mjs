/**
 * 换任评估的数据装配：从日志与状态收集五项判据，调用纯函数 judgeRotationScore。
 * 「本轮」指最近一次压缩之后的事件；没有压缩时取最近 150 条事件。
 */
import { collectSignals, repeatStats } from './events.mjs';
import { deriveSegments, segmentStats } from './segments.mjs';
import { judgeRotationScore } from './triggers.mjs';

const ASK_RE = /^(?:请|现在|马上|立即|立刻|直接|帮我)?\s*(?:办理)?\s*(?:换任|重置上下文|重置会话|新开会话|新开一个会话|重开一个会话|交接给下一任|交给下一任)(?:吧)?[。.!！]?$/;

/**
 * 用户是否明确要求换任。只认整条消息就是换任指令的短句；讨论、长文与疑问句都不算。
 * @param {Array<object>} userMessages collectSignals 返回的真实用户消息
 * @returns {boolean}
 */
export function rotationRequestOf(userMessages) {
  const list = Array.isArray(userMessages) ? userMessages : [];
  return list.some((m) => {
    const text = String(m && m.text ? m.text : '').trim();
    return ASK_RE.test(text);
  });
}

/**
 * @param {Array<object>} records 会话日志事件
 * @param {{state?:object, windowTokens?:number, used?:number, bands?:object, cfg?:object, sinceSeq?:number}} [opts]
 * @returns {object} judgeRotationScore 的结果，另带 sinceSeq 与重复计数
 */
export function assessRotation(records, opts) {
  const o = opts || {};
  const recs = Array.isArray(records) ? records : [];
  const state = o.state && typeof o.state === 'object' ? o.state : {};
  const segments = deriveSegments(recs);
  const stats = segmentStats(segments);
  const sinceSeq = typeof o.sinceSeq === 'number'
    ? o.sinceSeq
    : (segments.length ? segments[segments.length - 1].summarySeq
      : (recs.length > 150 ? recs[recs.length - 150].seq : -1));
  const signals = collectSignals(recs, { sinceSeq });
  const repeat = repeatStats(signals);
  const stateTotal = typeof state.shadowedTotal === 'number' && Number.isFinite(state.shadowedTotal)
    ? state.shadowedTotal : null;
  const shadowedHistory = Array.isArray(state.shadowedHistory) && state.shadowedHistory.length
    ? state.shadowedHistory
    : segments.map((s) => Number(s.tokens) || 0);
  const roiHistory = Array.isArray(state.roiHistory) ? state.roiHistory : [];
  const stateRoi = typeof state.roi === 'number' && Number.isFinite(state.roi) ? state.roi : null;
  const roi = stateRoi !== null ? stateRoi : (roiHistory.length ? roiHistory[roiHistory.length - 1] : null);
  const streak = typeof state.lowRoiStreak === 'number' && Number.isFinite(state.lowRoiStreak)
    ? state.lowRoiStreak : undefined;
  const milestone = signals.milestones.length > 0;
  const userRequest = rotationRequestOf(signals.userMessages);
  const result = judgeRotationScore({
    windowTokens: o.windowTokens,
    roi,
    roiHistory,
    lowRoiStreak: streak,
    cumulativeShadowedTokens: stateTotal !== null ? stateTotal : stats.tokens,
    shadowedHistory,
    repeatErrors: repeat.repeatErrors,
    repeatFiles: repeat.repeatFiles,
    repeatCalls: repeat.repeatCalls,
    milestone,
    userRequest,
    used: o.used,
    bands: o.bands,
    roiFloor: o.cfg && typeof o.cfg.roiFloor === 'number' ? o.cfg.roiFloor : undefined,
  });
  return Object.assign(result, { sinceSeq, repeat, milestoneCount: signals.milestones.length });
}
