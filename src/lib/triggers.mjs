/**
 * 压缩判据：全部为纯函数，输入固定、输出固定，便于表格驱动单测。
 *
 * 分档以 token 计量：soft（整理线）只提示、advise（建议线）再次提示、hard（强制线）由插件兜底压缩。
 * 判定压缩的权力归助手。插件不代替助手判断何时压缩，只在到线时提示。
 * 换任评估把压缩收益、累计遮蔽、压缩节奏、重复与里程碑/用户要求合并为一个分数。
 */
import { bandsFor } from './pressure.mjs';

/** 换任评估分数门槛与各判据分值。满分 12，命中线 3。 */
const ROTATION = {
  threshold: 3,
  roiLow: 1,
  roiSevere: 2,
  roiStreak: 3,
  shadow2x: 1,
  shadow4x: 2,
  cadenceLow: 1,
  cadenceHigh: 2,
  repeatOne: 1,
  repeatMulti: 2,
  milestone: 2,
  userRequest: 3,
};
const ROI_FLOOR = 0.30;
const SHADOW_FACTOR = 2;
const SHADOW_STRONG_FACTOR = 4;
const CADENCE_RATIO = 0.5;
const CADENCE_FAST_RATIO = 0.25;
const REPEAT_COUNT = 3;
const REPEAT_FILE_COUNT = 5;
const REPEAT_CALL_COUNT = 5;

function num(value, dflt) {
  return typeof value === 'number' && Number.isFinite(value) ? value : dflt;
}

function kText(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '未核';
  return Math.round(value / 1000) + 'K';
}

function pctText(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '未核';
  const n = Math.round(value * 1000) / 10;
  return (Number.isInteger(n) ? String(n) : n.toFixed(1)) + '%';
}

/**
 * 换任评估：五项判据按分值相加，达到门槛即命中。
 * 压缩收益连续 2 次低于下限可直接命中；其余单项默认不单独命中；用户明确要求可直接命中。
 * 水位低于整理线时只记录不提示（用户要求与里程碑除外）。
 * @param {{windowTokens?:number, roi?:number|null, roiHistory?:number[], lowRoiStreak?:number,
 *   cumulativeShadowedTokens?:number, shadowedHistory?:number[], roiFloor?:number,
 *   repeatErrors?:number, repeatFiles?:number, repeatCalls?:number,
 *   milestone?:boolean, userRequest?:boolean, used?:number, bands?:object, threshold?:number}} input
 */
export function judgeRotationScore(input) {
  const i = input || {};
  const reasons = [];
  const conditions = {};
  const floor = num(i.roiFloor, ROI_FLOOR) > 0 ? num(i.roiFloor, ROI_FLOOR) : ROI_FLOOR;

  // 判据一：压缩收益。连续 2 次低于下限，或单次低于下限的一半，分别落到强/中档。
  const hist = Array.isArray(i.roiHistory) ? i.roiHistory.filter((v) => num(v, null) !== null) : [];
  const roi = num(i.roi, hist.length ? hist[hist.length - 1] : null);
  let streak = num(i.lowRoiStreak, null);
  if (streak === null) {
    streak = 0;
    for (let k = hist.length - 1; k >= 0; k -= 1) {
      if (hist[k] < floor) streak += 1;
      else break;
    }
  }
  let roiPoints = 0;
  if (roi !== null && roi < floor) {
    if (streak >= 2) {
      roiPoints = ROTATION.roiStreak;
      reasons.push('压缩收益连续 ' + streak + ' 次低于 ' + pctText(floor) + '（最近 ' + pctText(roi) + '）');
    } else if (roi < floor * 0.5) {
      roiPoints = ROTATION.roiSevere;
      reasons.push('压缩收益 ' + pctText(roi) + '，低于下限的一半');
    } else {
      roiPoints = ROTATION.roiLow;
      reasons.push('压缩收益 ' + pctText(roi) + ' 低于 ' + pctText(floor));
    }
  }
  conditions.roi = roiPoints;

  // 判据二：累计遮蔽。2 倍、4 倍窗口两档；单独不触发。
  const win = num(i.windowTokens, 0);
  const shadow = num(i.cumulativeShadowedTokens, 0);
  const shadowRatio = win > 0 && shadow > 0 ? shadow / win : null;
  let shadowPoints = 0;
  if (shadowRatio !== null) {
    if (shadowRatio >= SHADOW_STRONG_FACTOR) {
      shadowPoints = ROTATION.shadow4x;
      reasons.push('累计遮蔽 ' + shadowRatio.toFixed(1) + ' 倍窗口');
    } else if (shadowRatio >= SHADOW_FACTOR) {
      shadowPoints = ROTATION.shadow2x;
      reasons.push('累计遮蔽 ' + shadowRatio.toFixed(1) + ' 倍窗口');
    }
  }
  conditions.shadow = shadowPoints;

  // 判据三：压缩节奏。本次遮蔽 token 与上次的比，至少 3 次压缩后才判。
  const shadowHist = Array.isArray(i.shadowedHistory)
    ? i.shadowedHistory.map((v) => num(v, null)).filter((v) => v !== null && v > 0)
    : [];
  let cadencePoints = 0;
  if (shadowHist.length >= 3) {
    const cur = shadowHist[shadowHist.length - 1];
    const prev = shadowHist[shadowHist.length - 2];
    const prev2 = shadowHist[shadowHist.length - 3];
    const ratio = prev > 0 ? cur / prev : null;
    const prevRatio = prev2 > 0 ? prev / prev2 : null;
    if (ratio !== null && ratio < CADENCE_RATIO) {
      if (ratio < CADENCE_FAST_RATIO || (prevRatio !== null && prevRatio < CADENCE_RATIO)) {
        cadencePoints = ROTATION.cadenceHigh;
        reasons.push('压缩增量比连续走低（最近 ' + ratio.toFixed(2) + '）');
      } else {
        cadencePoints = ROTATION.cadenceLow;
        reasons.push('压缩增量比 ' + ratio.toFixed(2) + ' 低于 ' + CADENCE_RATIO);
      }
    }
  }
  conditions.cadence = cadencePoints;

  // 判据四：重复与循环。门槛 3 次，避免把正常重试与重读算进来。
  const errs = num(i.repeatErrors, 0);
  const files = num(i.repeatFiles, 0);
  const calls = num(i.repeatCalls, 0);
  const kinds = [];
  if (errs >= REPEAT_COUNT) kinds.push('同一错误 ' + errs + ' 次');
  if (files >= REPEAT_FILE_COUNT) kinds.push('同一文件读取 ' + files + ' 次');
  if (calls >= REPEAT_CALL_COUNT) kinds.push('同工具同参数 ' + calls + ' 次');
  const repeatPoints = kinds.length ? (kinds.length >= 2 ? ROTATION.repeatMulti : ROTATION.repeatOne) : 0;
  if (kinds.length) reasons.push(kinds.join('；'));
  conditions.repeat = repeatPoints;

  // 判据五：里程碑或用户要求。用户要求可直接命中，里程碑作加分项。
  const milestone = i.milestone === true;
  const userRequest = i.userRequest === true;
  let eventPoints = 0;
  if (userRequest) {
    eventPoints = ROTATION.userRequest;
    reasons.push('用户明确要求换任');
  } else if (milestone) {
    eventPoints = ROTATION.milestone;
    reasons.push('已到里程碑');
  }
  conditions.milestone = milestone;
  conditions.userRequest = userRequest;
  conditions.milestonePoints = eventPoints;

  const score = roiPoints + shadowPoints + cadencePoints + repeatPoints + eventPoints;
  const threshold = num(i.threshold, ROTATION.threshold);
  const hit = score >= threshold;
  // 水位低于整理线时，条件只记录不提示；否则低水位会话会反复向用户索要授权。
  const used = num(i.used, null);
  const bands = i.bands || null;
  const low = used !== null && bands && used < bands.soft;
  if (hit && low && !userRequest && !milestone) {
    return {
      hit: false,
      muted: true,
      score,
      threshold,
      reasons: ['水位 ' + kText(used) + ' 低于整理线 ' + kText(bands.soft) + '：条件只记录，不提示', ...reasons],
      conditions,
    };
  }
  return { hit, muted: false, score, threshold, reasons, conditions };
}

/**
 * 强制线判定：按分档的 hard 值比较。
 * @param {{used:number|null, bands?:object}} input
 */
export function judgeHardCap(input) {
  const i = input || {};
  const bands = i.bands || null;
  const hard = bands ? bands.hard : 0;
  const used = num(i.used, null);
  if (used === null || !bands) return { hit: false, hard };
  return { hit: used >= hard, hard };
}

/**
 * 档位判定：只看水位处于哪一分档，不处理闸门与去重。
 * @param {{used:number|null, win?:number, bands?:object, cfg?:object}} input
 * @returns {{action:'idle'|'notifySoft'|'notifyAdvise'|'force', line:number, reason:string}}
 */
export function judgeTier(input) {
  const i = input || {};
  const win = num(i.win, null);
  const bands = i.bands || (win !== null ? bandsFor(i.cfg || {}, win) : null);
  const used = num(i.used, null);
  if (!bands || used === null) {
    return { action: 'idle', line: bands ? bands.soft : 0, reason: '水位或窗口读不到：不判定' };
  }
  if (used >= bands.hard) return { action: 'force', line: bands.hard, reason: '水位 ' + kText(used) + ' 已到强制线 ' + kText(bands.hard) };
  if (used >= bands.advise) return { action: 'notifyAdvise', line: bands.advise, reason: '水位 ' + kText(used) + ' 已到建议线 ' + kText(bands.advise) };
  if (used >= bands.soft) return { action: 'notifySoft', line: bands.soft, reason: '水位 ' + kText(used) + ' 已到整理线 ' + kText(bands.soft) };
  return { action: 'idle', line: bands.soft, reason: '水位 ' + kText(used) + ' 未到整理线 ' + kText(bands.soft) };
}

/**
 * 步骤边界判定：闸门顺序为不在轮次内、压缩锁未闭合、冷却中、水位未知；再过档位与去重。
 * inTurn 必须为 true：空闲会话没有步骤边界，不参与判定。
 * @param {{used:number|null, win?:number, bands?:object, cfg?:object, lockState?:string,
 *   cooldownLeftMs?:number, inTurn?:boolean, notifiedSoft?:boolean, notifiedAdvise?:boolean}} input
 */
export function judgeTrigger(input) {
  const i = input || {};
  const tier = judgeTier(i);
  if (i.inTurn !== true) return { action: 'idle', line: tier.line, reason: '会话不在轮次内：空闲会话不判定' };
  if (i.lockState === 'open') {
    return { action: 'idle', line: tier.line, reason: '压缩锁未闭合：先处理压缩锁' };
  }
  if (num(i.cooldownLeftMs, 0) > 0) {
    return { action: 'idle', line: tier.line, reason: '冷却中，剩余 ' + Math.ceil(num(i.cooldownLeftMs, 0) / 1000) + ' 秒' };
  }
  if (tier.action === 'idle' && tier.reason.indexOf('读不到') !== -1) {
    return { action: 'idle', line: tier.line, reason: '水位读不到：不判定，等下一个步骤边界' };
  }
  if (tier.action === 'notifySoft' && i.notifiedSoft === true) {
    return { action: 'idle', line: tier.line, reason: '整理线已提示过，压缩成功后重置' };
  }
  if (tier.action === 'notifyAdvise' && i.notifiedAdvise === true) {
    return { action: 'idle', line: tier.line, reason: '建议线已提示过，压缩成功后重置' };
  }
  return tier;
}

/**
 * 阶段决策：纯函数，供 ho_status 与单测共用。
 * 快照只在压缩前写微快照，不存在事件级快照触发，故无 snapshot 分支。
 * @param {{used:number|null, win?:number, bands?:object, cfg?:object, lockState?:string,
 *   rotation?:{hit:boolean,reasons:string[]}}} input
 * @returns {{action:string, reason:string}}
 *   action 属于 continue | notify | force | blocked | unknown
 */
export function decidePhase(input) {
  const i = input || {};
  const cfg = i.cfg || {};
  if (i.lockState === 'open') {
    return { action: 'blocked', reason: '检测到未闭合的压缩锁（compaction/start 无配对 end）：先处理压缩锁，再判压缩' };
  }
  const used = num(i.used, null);
  if (used === null) return { action: 'unknown', reason: '水位读不到：需人工判断，不得盲目压缩' };
  const bands = i.bands || (num(i.win, null) !== null ? bandsFor(cfg, i.win) : null);
  if (!bands) return { action: 'unknown', reason: '窗口读不到：无法换算分档线，需人工判断' };
  const hard = judgeHardCap({ used, bands });
  if (hard.hit) {
    return { action: 'force', reason: '已到强制线 ' + kText(hard.hard) + '：插件立即强制压缩，任务中途亦同' };
  }
  const tier = judgeTier({ used, win: i.win, bands, cfg });
  if (tier.action === 'notifyAdvise' || tier.action === 'notifySoft') {
    return { action: 'notify', reason: tier.reason + '：提示助手先做到合适断点、按标准写胶囊，再调用压缩，插件不压缩' };
  }
  const extra = i.rotation && i.rotation.hit === true ? '；换任评估命中：' + (i.rotation.reasons || []).join('；') : '';
  return { action: 'continue', reason: '未到整理线 ' + kText(tier.line) + '；提前压缩仅在助手判断为安全断点、写完胶囊后调用 ho_handover(action="compact", capsule=…)' + extra };
}
