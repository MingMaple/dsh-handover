/**
 * 压缩后胶囊：一条纯文本，取代旧的交接起点。
 * 助手胶囊由助手自述正文；机制兜底只保留锚点，含目标、约束与状态 3 项
 * 与最近 6 轮会话记录里按关键词抽出的句子，抽不到写「（无）」。
 * 约束逐条保留原文，探针判为缺失的条目额外标注。
 * 助手胶囊不裁剪（超限由 compact 入口拒绝）；机制兜底胶囊传 limit 时按固定优先级裁剪：
 * 先砍摘录句，再截目标／状态文本，约束一条不丢；约束本身已超限则允许超出并写明。
 */
import { visibleTextOf } from './events.mjs';

const NL = String.fromCharCode(10);
const MISSING_MARK = '（以本行原文为准）';

/** 助手胶囊正文上限；超出由 compact 入口硬拒绝，不截断。 */
export const CAPSULE_MAX_CHARS = 4000;

/**
 * 渲染后上限：助手胶囊只报告不裁；机制兜底胶囊传 limit 时按优先级裁剪到该长度以内。
 */
export const CAPSULE_RENDER_MAX_CHARS = 4600;

/** 约束条数上限缺省值：与 config.mjs 的 constraintMax 默认值保持一致。 */
export const CAPSULE_CONSTRAINT_MAX = 8;

/** 机制兜底抽取关键词：命中任一即保留该句。 */
export const CAPSULE_KEYWORDS = ['下一步', '待办', '未完成', '待确认', '待修', '错误', '失败', '异常', '路径'];

/** 抽取窗口：最近 6 轮；句数与单句长度上限只防胶囊失控，不做截断回执。 */
const EXCERPT_TURNS = 6;
const EXCERPT_MAX = 10;
const EXCERPT_CLIP = 160;
const EXCERPT_TEXT_MAX = 20000;

/** 助手自述与机制兜底各配一个抬头标签。 */
const CAPSULE_LABELS = {
  assistant: '[压缩完成·助手胶囊]',
  mechanism: '[压缩完成·机制兜底]',
};

function kText(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '未核';
  return Math.round(value / 1000) + 'K';
}

function pct(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '未核';
  const n = Math.round(value * 1000) / 10;
  return (Number.isInteger(n) ? String(n) : n.toFixed(1)) + '%';
}

function listOf(value) {
  return Array.isArray(value) ? value.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()) : [];
}

function ratioOf(before, after) {
  if (typeof before !== 'number' || typeof after !== 'number' || before <= 0) return null;
  return (before - after) / before;
}

function labelOf(input) {
  if (typeof input.label === 'string' && input.label.trim()) return input.label.trim();
  return input.source === 'assistant' ? CAPSULE_LABELS.assistant : CAPSULE_LABELS.mechanism;
}

function headLine(input) {
  // 压缩后读数可能滞后一轮（D-171）：拿不到可信值就写「待下一轮校准」，不填数。
  // 该抬头是压缩后上下文的固定首行，样式按写作规范控制：一句连排，不用竖线分格。
  const afterKnown = typeof input.after === 'number' && Number.isFinite(input.after);
  const ratio = afterKnown ? ratioOf(input.before, input.after) : null;
  const parts = [
    '压缩前 ' + kText(input.before) + '，压缩后 ' + (afterKnown ? kText(input.after) : '待下一轮校准'),
    '本次遮蔽 ' + (typeof input.shadow === 'number' && Number.isFinite(input.shadow) ? kText(input.shadow) : '未核'),
    '缩减 ' + (ratio !== null ? pct(ratio) : '未核'),
    '第 ' + (Number.isFinite(input.count) ? input.count : '?') + '/'
      + (Number.isFinite(input.max) ? input.max : '?') + ' 次',
  ];
  return labelOf(input) + ' ' + parts.join('，') + '。';
}

function constraintsLine(constraints, missing) {
  if (!constraints.length) return '约束（逐条原文）：（无）';
  const miss = new Set(Array.isArray(missing) ? missing : []);
  const rows = constraints.map((text, i) => (i + 1) + ') ' + text + (miss.has(text) ? MISSING_MARK : ''));
  return '约束（逐条原文）：' + NL + rows.join(NL);
}

function recallLine(path) {
  return '锚点 ' + path + '。需要历史原文时用 ho_status(view="recall", query="…")。';
}

/** 按换行与句末标点切句；空白句丢弃。 */
function sentencesOf(text) {
  return String(text || '').split(/[\n。；;！!？?]+/).map((s) => s.trim()).filter(Boolean);
}

function hitKeyword(sentence) {
  for (const k of CAPSULE_KEYWORDS) if (sentence.indexOf(k) !== -1) return true;
  return false;
}

/**
 * 从会话记录抽关键词句：按 data.turn 分组，取最近 6 轮。
 * 无 data.turn 的记录沿用上一条已知轮号；整份记录都没有轮号时按一组处理。
 * 只读可见文本，跳过插件自身注入的消息。
 * 必须在压缩发生前读取会话日志，避免读到已被置换的正文。
 * @param {Array<object>} records 会话日志事件
 * @param {{turns?:number, max?:number}} [opts]
 * @returns {string[]} 去重后的句子，按时间顺序
 */
export function extractKeywordSentences(records, opts) {
  const o = opts || {};
  const turns = Number.isFinite(o.turns) && o.turns > 0 ? Math.floor(o.turns) : EXCERPT_TURNS;
  const max = Number.isFinite(o.max) && o.max > 0 ? Math.floor(o.max) : EXCERPT_MAX;
  const byTurn = new Map();
  let current = null;
  for (const r of Array.isArray(records) ? records : []) {
    if (!r || typeof r.type !== 'string') continue;
    const d = r.data && typeof r.data === 'object' ? r.data : {};
    if (typeof d.turn === 'number' && Number.isFinite(d.turn)) current = d.turn;
    if (r.type !== 'user/message' && r.type !== 'assistant/message' && r.type !== 'tool/result') continue;
    const src = d.source;
    if (src && src.kind === 'dsh-handover') continue;
    let text = '';
    try { text = visibleTextOf(r); } catch { text = ''; }
    if (!text) continue;
    if (text.length > EXCERPT_TEXT_MAX) text = text.slice(-EXCERPT_TEXT_MAX);
    const key = typeof d.turn === 'number' && Number.isFinite(d.turn)
      ? d.turn
      : (current === null ? 0 : current);
    if (!byTurn.has(key)) byTurn.set(key, []);
    byTurn.get(key).push(text);
  }
  const keys = Array.from(byTurn.keys()).sort((a, b) => a - b);
  const use = keys.length > turns ? keys.slice(-turns) : keys;
  const out = [];
  const seen = new Set();
  for (const key of use) {
    for (const text of byTurn.get(key)) {
      for (const s of sentencesOf(text)) {
        if (!hitKeyword(s)) continue;
        const t = s.length > EXCERPT_CLIP ? s.slice(0, EXCERPT_CLIP - 1) + '…' : s;
        if (seen.has(t)) continue;
        seen.add(t);
        out.push(t);
        if (out.length >= max) return out;
      }
    }
  }
  return out;
}

/** 约束上限：取 cfg.constraintMax，缺省 8。 */
function constraintCapOf(cfg) {
  const max = Number(cfg && cfg.constraintMax);
  return Number.isFinite(max) && max > 0 ? Math.floor(max) : CAPSULE_CONSTRAINT_MAX;
}

/** 锚点丢弃回执尾行：只报约束，事实与决策的丢弃只走日志。 */
function droppedTailLine(dropped, constraintCap) {
  const n = dropped && Number.isFinite(dropped.constraints) && dropped.constraints > 0
    ? Math.floor(dropped.constraints) : 0;
  if (!n) return '';
  return '已丢弃 ' + n + ' 条约束（上限 ' + constraintCap + ' 条，原文不保留）';
}

/** 裁剪说明行：N 条摘录句被砍；截了目标文本时与目标同句说明。 */
function omitNotice(omitted, total, withGoal) {
  return '（已省略 ' + omitted + ' 条摘录句' + (withGoal ? '与部分目标文本' : '')
    + '，约束 ' + total + ' 条全保留）';
}

/** 约束本身已超渲染上限时的尾行：允许超出，绝不丢约束。 */
function overflowNotice(total) {
  return '（约束 ' + total + ' 条全保留，已超渲染上限）';
}

/**
 * 渲染胶囊。
 * 传入 source="assistant"（或 label）且 body 非空时，渲染助手自述胶囊：抬头、正文原样、召回提示。
 * 其余情况渲染机制兜底：只拼抬头、目标/状态、约束逐条原文与关键词摘录，
 * 摘录由调用方在压缩前从会话日志抽出；抽不到写「（无）」。
 * 机制兜底传 limit 时按优先级裁剪：约束逐条原文最先保留，其次目标／状态，摘录句从末尾先砍。
 * @param {{label?:string, source?:'assistant'|'mechanism', body?:string,
 *   anchor?:object, anchorPath?:string, excerpts?:string[], before?:number, after?:number, shadow?:number,
 *   count?:number, max?:number, missing?:string[], cfg?:object, limit?:number,
 *   dropped?:{constraints?:number, facts?:number, decisions?:number}}} input
 * @param {{rawChars?:number, trimmed?:boolean, omitted?:number}} [meta]
 *   可选：填入裁剪回执（裁剪前长度、是否裁剪、省略摘录句数）。
 * @returns {string}
 */
export function renderCapsule(input, meta) {
  const i = input || {};
  const out = meta && typeof meta === 'object' ? meta : null;
  const path = i.anchorPath || '（未解析）';
  const body = typeof i.body === 'string' ? i.body.trim() : '';
  const assistant = !!body && (i.source === 'assistant' || /助手胶囊/.test(labelOf(i)));
  if (assistant) {
    const text = [headLine(i), body, recallLine(path)].join(NL);
    if (out) { out.rawChars = text.length; out.trimmed = false; out.omitted = 0; }
    return text;
  }

  const anchor = i.anchor || {};
  const constraints = listOf(anchor.constraints);
  const excerpts = listOf(i.excerpts);
  const goal = typeof anchor.goal === 'string' && anchor.goal.trim() ? anchor.goal.trim() : '未核';
  const status = typeof anchor.status === 'string' ? anchor.status.trim() : '';
  const total = constraints.length;
  const head = headLine(i);
  const cons = constraintsLine(constraints, i.missing);
  const goalBody = status ? goal + '。状态：' + status : goal;
  const tail = droppedTailLine(i.dropped, constraintCapOf(i.cfg));

  const build = (goalText, exs, notice) => {
    const parts = [
      head,
      '目标：' + goalText,
      cons,
      '近期关键字摘录：' + (exs.length ? NL + exs.join(NL) : '（无）'),
    ];
    if (notice) parts.push(notice);
    if (tail) parts.push(tail);
    return parts.join(NL);
  };

  const full = build(goalBody, excerpts, '');
  const limit = Number.isFinite(i.limit) && i.limit > 0 ? Math.floor(i.limit) : 0;
  let text = full;
  let trimmed = false;
  let omitted = 0;

  if (limit && full.length > limit) {
    trimmed = true;
    // 第一优先级之外先砍摘录：从末尾逐句砍，说明行本身也计入 limit。
    let fitted = '';
    for (let k = 1; k <= excerpts.length; k += 1) {
      const candidate = build(goalBody, excerpts.slice(0, excerpts.length - k), omitNotice(k, total, false));
      if (candidate.length <= limit) { fitted = candidate; omitted = k; break; }
    }
    if (fitted) {
      text = fitted;
    } else {
      // 摘录砍光仍超限：截目标／状态文本，加「…」，说明行合并成一句。
      omitted = excerpts.length;
      const notice = omitNotice(omitted, total, true);
      const avail = limit - build('', [], notice).length;
      if (avail > 0) {
        let lo = 0;
        let hi = goalBody.length;
        while (lo < hi) {
          const mid = Math.ceil((lo + hi) / 2);
          if (build(goalBody.slice(0, mid) + '…', [], notice).length <= limit) lo = mid;
          else hi = mid - 1;
        }
        const cut = build(goalBody.slice(0, lo) + '…', [], notice);
        if (cut.length <= limit) text = cut;
      }
      if (text === full) {
        // 约束本身已超限：保留全部约束、允许超出，不得为凑长度丢约束。
        text = build(goalBody, [], overflowNotice(total));
      }
    }
  }

  if (out) { out.rawChars = full.length; out.trimmed = trimmed; out.omitted = trimmed ? omitted : 0; }
  return text;
}
