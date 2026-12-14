/**
 * 轮内压缩：在 agent/pre-step 步骤边界同步调用宿主压缩引擎的 compactRegion。
 * compactNow 只在空闲时可用，不能用于轮内。
 * compactRegion 的 owner=current-turn，与宿主自身的步骤边界压缩走同一路径。
 * 因此压缩后本步骤继续，不新开轮次。
 */

export const INLINE_UNAVAILABLE = 'INLINE_UNAVAILABLE';
export const INLINE_NO_METER = 'INLINE_NO_METER';
const INLINE_TIMEOUT = 'INLINE_TIMEOUT';

class InlineCompactionError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = 'InlineCompactionError';
    this.code = code;
    if (cause) this.cause = cause;
  }
}

/**
 * 取 agentPresets 服务。预设隔离域里的服务只能经它转交。
 * 宿主 0.2.2-rc.3 起，标准预设把 compaction 放进 `cordis:group` 隔离组，
 * 组外的普通 Context 查找（含 agent.ctx）只命中 Host realm，取不到该服务。
 */
export function presetsOf(ctx, agent) {
  const owners = [];
  try { if (agent && agent.ctx) owners.push(agent.ctx); } catch { /* ignore */ }
  if (ctx) owners.push(ctx);
  for (const owner of owners) {
    try { if (owner.agentPresets) return owner.agentPresets; } catch { /* ignore */ }
    try {
      const v = typeof owner.get === 'function' ? owner.get('agentPresets') : null;
      if (v) return v;
    } catch { /* ignore */ }
  }
  return null;
}

/**
 * 服务解析：预设隔离域 → agent 作用域 → profile 作用域。
 * 作用域可能是属性直取，也可能是 get() 取，任一取法都可能抛错，因此逐个吞掉错误并按序降级。
 * @returns {{value:any, source:'preset'|'agent'|'root'}|null} 全部落空返回 null
 */
export function resolveService(ctx, agent, name) {
  try {
    const presets = presetsOf(ctx, agent);
    if (presets && agent && typeof presets.serviceFor === 'function') {
      const v = presets.serviceFor(agent, name);
      if (v) return { value: v, source: 'preset' };
    }
  } catch { /* ignore */ }
  try {
    const c = agent && agent.ctx;
    if (c) {
      let v = null;
      try { v = c[name]; } catch { /* ignore */ }
      if (!v) { try { v = typeof c.get === 'function' ? c.get(name) : null; } catch { /* ignore */ } }
      if (v) return { value: v, source: 'agent' };
    }
  } catch { /* ignore */ }
  try {
    const v = ctx && ctx[name];
    if (v) return { value: v, source: 'root' };
  } catch { /* ignore */ }
  try {
    const v = ctx && typeof ctx.get === 'function' ? ctx.get(name) : null;
    return v ? { value: v, source: 'root' } : null;
  } catch { return null; }
}

export function serviceOf(ctx, agent, name) {
  const hit = resolveService(ctx, agent, name);
  return hit ? hit.value : null;
}

/** 压缩服务当前从哪个作用域解析到，供 ho_status(view="diag") 定位。 */
export function compactionSourceOf(ctx, agent) {
  const hit = resolveService(ctx, agent, 'compaction');
  return hit ? hit.source : null;
}

export function compactionOf(ctx, agent) {
  return serviceOf(ctx, agent, 'compaction');
}

function tokenMeterOf(ctx, agent) {
  return serviceOf(ctx, agent, 'tokenMeter');
}

/** 一条表面事件让未闭合的工具调用计数如何变化。 */
function eventDelta(event) {
  if (!event || typeof event.type !== 'string') return 0;
  if (event.type === 'assistant/message') {
    const content = event.data && event.data.message ? event.data.message.content : null;
    if (!Array.isArray(content)) return 0;
    let n = 0;
    for (const block of content) if (block && block.type === 'tool-call') n += 1;
    return n;
  }
  if (event.type === 'tool/result') return -1;
  return 0;
}

/** 表面序列 seq 之前的切点是否不跨未闭合的工具调用。 */
function balancedBefore(session, seq) {
  const nodes = session && session.surface ? session.surface.nodes || [] : [];
  const target = nodes.indexOf(seq);
  if (target === -1) return false;
  let pending = 0;
  for (let i = 0; i < target; i++) {
    let event = null;
    try { event = session.eventAt(nodes[i]); } catch { event = null; }
    if (!event || event.seq !== nodes[i]) return false;
    pending += eventDelta(event);
    if (pending < 0) return false;
  }
  return pending === 0;
}

/** 校验测量节点与表面节点一一对应；通过时返回表面、token 与起始下标。 */
function surfaceLayout(session, measurement) {
  if (!session || !session.surface || !measurement || !Array.isArray(measurement.nodes)) return null;
  const priced = measurement.nodes;
  const surface = session.surface.nodes || [];
  if (priced.length === 0 || priced.length !== surface.length) return null;
  for (let i = 0; i < surface.length; i++) {
    if (!priced[i] || priced[i].seq !== surface[i]) return null;
  }
  const head = eventOf(session, surface[0]);
  const firstIdx = head && head.type === 'system/message' ? 1 : 0;
  return { surface, priced, firstIdx, tokens: priced.map((node) => Number(node.tokens) || 0) };
}

/**
 * 全量压缩范围：起点为系统头之后第一个节点，终点为当前步之前一个节点。
 * 切点固定取表面最后一个节点，不向前搜索：助手线压缩发生在工具调用内部，
 * 此时最后一个节点就是当前步的 assistant 消息。该节点必须是含 tool-call 的
 * assistant/message，否则返回 null，不做猜测。
 * 当前步的工具调用位于割点之后，不跨割点，满足宿主的配对平衡要求。
 * 不做保留条数下限、遮蔽比目标与 token 下限。
 * 返回 { start, end, keptTokens, shadowTokens }；结构不符合预期返回 null。
 */
export function selectFullRange(session, measurement) {
  const layout = surfaceLayout(session, measurement);
  if (!layout) return null;
  const { surface, firstIdx, tokens } = layout;
  const cut = surface.length - 1;
  if (cut <= firstIdx + 1) return null;
  const step = eventOf(session, surface[cut]);
  if (!step || step.type !== 'assistant/message') return null;
  const content = step.data && step.data.message ? step.data.message.content : null;
  if (!Array.isArray(content) || !content.some((block) => block && block.type === 'tool-call')) return null;

  // 后缀和：suffix[i] 为第 i 条起到末尾的 token 合计。
  const suffix = new Array(surface.length + 1);
  suffix[surface.length] = 0;
  for (let i = surface.length - 1; i >= 0; i -= 1) suffix[i] = suffix[i + 1] + tokens[i];
  return {
    start: surface[firstIdx],
    end: surface[cut - 1],
    keptTokens: suffix[cut],
    shadowTokens: suffix[firstIdx] - suffix[cut],
  };
}

/**
 * 选择压缩范围：跳过表面第一个系统消息，切点必须平衡。
 * plan.full 为 true 时先取全量范围；全量范围不成立（表面结构不符合预期）
 * 时回退到保留尾部策略，避免压缩能力丢失。
 * 保留量的取值规则：在下列各项中取最大值。
 * 第一项为 used×(1−shadowTarget)。
 * 其余为最近 keepMinMessages 条消息的 token 和，以及 minKeepTokens。
 * 保留量不超过 used 的 60%，以免压缩后仍超出阈值。
 * 在理想切点 ±15% 内优先选用户消息起点，其次轮末，再次任意平衡位置。
 * 切点平衡指不跨未闭合的工具调用；跨过去会丢掉与调用配对的结果。
 * 返回 { start, end, keptTokens, shadowTokens }；选不出返回 null。
 */
export function selectCompactionRange(session, measurement, plan) {
  const layout = surfaceLayout(session, measurement);
  if (!layout) return null;
  const { surface, firstIdx, tokens } = layout;
  if (firstIdx >= surface.length - 1) return null;

  const p = plan || {};
  if (p.full === true) {
    const full = selectFullRange(session, measurement);
    if (full) return full;
    // 全量范围不成立时继续走尾部策略，由下方逻辑决定是否可压。
  }

  const sum = tokens.reduce((a, b) => a + b, 0);
  const used = Number.isFinite(measurement.totalTokens) && measurement.totalTokens > 0
    ? measurement.totalTokens : sum;
  if (!(used > 0)) return null;

  const shadowTarget = Number.isFinite(p.shadowTarget) && p.shadowTarget >= 0 && p.shadowTarget < 1
    ? p.shadowTarget : 0.55;
  const keepMinMessages = Number.isFinite(p.keepMinMessages) && p.keepMinMessages > 0
    ? Math.floor(p.keepMinMessages) : 20;
  const minKeepTokens = Number.isFinite(p.minKeepTokens) && p.minKeepTokens > 0 ? p.minKeepTokens : 8000;

  let lastNTokens = 0;
  for (let i = surface.length - 1; i >= 0 && i >= surface.length - keepMinMessages; i -= 1) lastNTokens += tokens[i];
  const keep = Math.min(used * 0.6, Math.max(used * (1 - shadowTarget), lastNTokens, minKeepTokens));
  if (!(keep > 0)) return null;

  // 后缀和：suffix[i] 为第 i 条起到末尾的 token 合计。
  // 预先算好后，任一候选切点的保留量都能常数时间取得，不必逐个切点重新累加。
  const suffix = new Array(surface.length + 1);
  suffix[surface.length] = 0;
  for (let i = surface.length - 1; i >= 0; i -= 1) suffix[i] = suffix[i + 1] + tokens[i];

  let ideal = -1;
  for (let i = firstIdx + 1; i < surface.length; i += 1) {
    if (suffix[i] >= keep) { ideal = i; break; }
  }
  if (ideal === -1) return null;

  const tolerance = keep * 0.15;
  let low = ideal;
  while (low > firstIdx + 1 && suffix[low - 1] <= keep + tolerance) low -= 1;
  let high = ideal;
  while (high < surface.length - 1 && suffix[high + 1] >= keep - tolerance) high += 1;

  let best = null;
  for (let i = low; i <= high; i += 1) {
    if (Math.abs(suffix[i] - keep) > tolerance) continue;
    if (!balancedBefore(session, surface[i])) continue;
    const priority = cutPriority(eventOf(session, surface[i]));
    const distance = Math.abs(suffix[i] - keep);
    if (!best || priority < best.priority || (priority === best.priority && distance < best.distance)) {
      best = { index: i, priority, distance };
    }
  }
  if (!best) return null;

  const cut = best.index;
  return {
    start: surface[firstIdx],
    end: surface[cut - 1],
    keptTokens: suffix[cut],
    shadowTokens: suffix[firstIdx] - suffix[cut],
  };
}

/** 切点优先级：用户消息起点最优，轮末次之，其余第三。 */
function cutPriority(event) {
  if (event && event.type === 'user/message') return 0;
  if (event && event.type === 'turn/end') return 1;
  return 2;
}

/* ---------------- 压缩后原文窗口：最近 N 轮 user 与 assistant 文本 ---------------- */

const NL = String.fromCharCode(10);
const KEEP_TURNS_NOTE = '（只作脉络参考，结论以胶囊与交接为准）';

/**
 * 注入的上下文消息不算对话轮，也不进原文窗口。
 * 只有 source.kind === 'user' 是真实用户输入（含 peer 转投的消息）；插件自身与宿主注入的
 * runtime-context、skill-catalog、agent-instructions、time-context、compact-checkpoint 等都跳过。
 * 没有 source 的旧日志按对话文本处理。
 */
function isInjectedContext(event) {
  if (!event || event.type !== 'user/message') return false;
  const d = event && event.data && typeof event.data === 'object' ? event.data : {};
  const src = d.source || (d.message && d.message.source);
  if (!src) return false;
  if (typeof src === 'string') return src !== 'user';
  if (typeof src.kind !== 'string' || !src.kind) return false;
  return src.kind !== 'user';
}

/**
 * 取一条消息事件的文本块；只认 type === 'text'，剔除推理块与工具调用。
 * user/message 只读文本块；assistant/message 只读 message.content 里的文本块。
 */
function messageTextBlocks(event) {
  if (!event || typeof event.type !== 'string') return [];
  const d = event.data && typeof event.data === 'object' ? event.data : {};
  let content = null;
  if (event.type === 'user/message') {
    content = Array.isArray(d.content) ? d.content
      : (d.message && Array.isArray(d.message.content) ? d.message.content : null);
  } else if (event.type === 'assistant/message') {
    content = d.message && Array.isArray(d.message.content) ? d.message.content : null;
  } else return [];
  const out = [];
  for (const block of Array.isArray(content) ? content : []) {
    if (!block || block.type !== 'text') continue;
    const text = typeof block.text === 'string' ? block.text.trim() : '';
    if (text) out.push(text);
  }
  return out;
}

/**
 * 把会话日志切成轮：一个新 user/message 开一轮，其后的 assistant/message 归入该轮。
 * 只收文本块；工具结果、推理块、空消息与插件注入消息不进入轮内容。
 * 首个 user/message 之前的 assistant 消息不属于任何轮。
 * @param {Array<object>} records 会话日志事件
 * @returns {Array<{parts:Array<{role:'user'|'assistant', text:string}>}>} 按时间顺序，只含至少一条文本的轮
 */
export function turnsOf(records) {
  const turns = [];
  let cur = null;
  for (const r of Array.isArray(records) ? records : []) {
    if (!r || (r.type !== 'user/message' && r.type !== 'assistant/message')) continue;
    if (isInjectedContext(r)) continue;
    const texts = messageTextBlocks(r);
    if (r.type === 'user/message') {
      cur = { parts: [] };
      turns.push(cur);
    }
    if (!cur) continue;
    const role = r.type === 'user/message' ? 'user' : 'assistant';
    for (const text of texts) cur.parts.push({ role, text });
  }
  return turns.filter((t) => t.parts.length > 0);
}

/**
 * 渲染压缩后保留的最近 N 轮原文。窗口按整轮选取，从最新轮向前取 N 轮。
 * 字数上限为硬上限：超限时从最旧轮开始整轮丢弃；只剩一轮仍超限时截断该轮开头并标注。
 * 返回文本的抬头写明实际保留轮数；没有可用轮或上限为 0 时返回空文本。
 * @param {Array<object>} records 会话日志事件
 * @param {{turns?:number, maxChars?:number}} [opts] turns 为保留轮数，maxChars 为字数上限
 * @returns {{text:string, requestedTurns:number, keptTurns:number, droppedTurns:number,
 *   truncated:boolean, chars:number, availableTurns:number}}
 */
export function renderKeptTurns(records, opts) {
  const o = opts || {};
  const requested = Number.isFinite(o.turns) && o.turns > 0 ? Math.floor(o.turns) : 0;
  const maxChars = Number.isFinite(o.maxChars) && o.maxChars > 0 ? Math.floor(o.maxChars) : 0;
  const all = turnsOf(records);
  const empty = {
    text: '', requestedTurns: requested, keptTurns: 0, droppedTurns: 0,
    truncated: false, chars: 0, availableTurns: all.length,
  };
  if (!requested || !maxChars || !all.length) return empty;

  let selected = all.slice(-requested);
  let dropped = 0;
  const headerOf = (n) => '最近 ' + n + ' 轮对话原文' + KEEP_TURNS_NOTE;
  const notesOf = (truncated) => {
    const notes = [];
    if (dropped > 0) notes.push('（已按 ' + maxChars + ' 字上限丢弃更早 ' + dropped + ' 轮）');
    if (truncated) notes.push('（剩余一轮原文超上限，已截断，仅保留开头）');
    return notes;
  };
  const bodyOf = (list) => list.map((t) => t.parts
    .map((p) => (p.role === 'user' ? '用户：' : '助手：') + p.text)
    .join(NL)).join(NL + NL);
  const done = (text, truncated) => ({
    text, requestedTurns: requested, keptTurns: selected.length, droppedTurns: dropped,
    truncated, chars: text.length, availableTurns: all.length,
  });

  while (selected.length > 1) {
    const text = [headerOf(selected.length)].concat(notesOf(false), [bodyOf(selected)]).join(NL);
    if (text.length <= maxChars) return done(text, false);
    selected.shift();
    dropped += 1;
  }
  if (!selected.length) return empty;
  const full = [headerOf(1)].concat(notesOf(false), [bodyOf(selected)]).join(NL);
  if (full.length <= maxChars) return done(full, false);

  // 只剩一轮仍超限：截断这一轮的开头文本，把截断写进标注。
  const notes = notesOf(true);
  const body = bodyOf(selected);
  const room = maxChars - headerOf(1).length - 1 - notes.join(NL).length - 1;
  if (room >= 1) {
    const clipped = body.length > room ? body.slice(0, room - 1) + '…' : body;
    const text = [headerOf(1), clipped].concat(notes).join(NL);
    if (text.length <= maxChars) return done(text, body.length > room);
  }
  return Object.assign({}, empty, { requestedTurns: requested, droppedTurns: dropped });
}

function eventOf(session, seq) {
  try { return session.eventAt(seq); } catch { return null; }
}

function anySignal(signals) {
  const list = signals.filter(Boolean);
  if (list.length === 0) return undefined;
  if (list.length === 1) return list[0];
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(list);
  const ac = new AbortController();
  const stop = (event) => ac.abort(event && event.target ? event.target.reason : undefined);
  for (const s of list) {
    if (s.aborted) { ac.abort(s.reason); break; }
    s.addEventListener('abort', stop, { once: true });
  }
  return ac.signal;
}

/**
 * 轮内同步压缩：不投用户消息，不改变轮次。
 * @param {object} plan {full, shadowTarget, keepMinMessages, minKeepTokens, mode}
 *   full 为 true 时助手线取全量范围；全量范围不成立时回退尾部策略。
 * @returns {Promise<{status:'ok',range:object,result:object,tokensBefore:number|null,tokensAfter:null}|{status:'no-range'}>}
 *   tokensAfter 恒为 null：压缩返回瞬间的测量是中间态（被压区已从计量消失、宿主投影尚未结算），
 *   读数由调用方在下一个步骤边界用宿主投影水位校准（D-171）。
 */
export async function compactInTurn(ctx, agent, cfg, signal, plan) {
  const compaction = compactionOf(ctx, agent);
  if (!compaction || typeof compaction.compactRegion !== 'function') {
    throw new InlineCompactionError(
      INLINE_UNAVAILABLE,
      '现象：compaction.compactRegion 不可用。原因：预设隔离域、agent 与 profile 作用域均未取到该服务。处置：确认宿主挂载了 compaction-basic。宿主为 0.2.2-rc.3 及以后时，该服务在预设隔离组内，须经 agentPresets.serviceFor 取；未能取得时，改用轮间压缩。',
    );
  }
  const meter = tokenMeterOf(ctx, agent);
  if (!meter || typeof meter.measure !== 'function') {
    throw new InlineCompactionError(
      INLINE_NO_METER,
      '现象：tokenMeter.measure 不可用。原因：预设隔离域、agent 与 profile 作用域均未取到该服务。处置：确认宿主挂载了 token-meter；或改用轮间压缩。',
    );
  }
  const session = agent && agent.session;
  if (!session) return { status: 'no-range', reason: 'no-session' };
  let header;
  try { header = typeof session.requestHeader === 'function' ? session.requestHeader() : undefined; } catch { header = undefined; }
  const measurement = header ? meter.measure(session, header) : meter.measure(session);
  if (!measurement || !Array.isArray(measurement.nodes) || measurement.nodes.length !== session.surface.nodes.length) {
    return { status: 'no-range', reason: 'surface-mismatch' };
  }
  const tokensBefore = typeof measurement.totalTokens === 'number' ? measurement.totalTokens : null;
  const options = plan || {};
  const range = selectCompactionRange(session, measurement, {
    full: options.full === true,
    shadowTarget: options.shadowTarget !== undefined ? options.shadowTarget : (cfg && cfg.shadowTarget),
    keepMinMessages: options.keepMinMessages !== undefined ? options.keepMinMessages : (cfg && cfg.keepMinMessages),
    minKeepTokens: options.minKeepTokens !== undefined ? options.minKeepTokens : (cfg && cfg.minKeepTokens),
  });
  if (!range) return { status: 'no-range', reason: 'retained-all' };

  const timeoutMs = cfg && cfg.compactTimeoutMs ? cfg.compactTimeoutMs : 120000;
  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ac.abort(new Error('timeout')); }, timeoutMs);
  // 压缩是后台动作，定时器不应拖住进程退出，因此调用 unref；宿主不支持时忽略。
  if (timer && typeof timer.unref === 'function') timer.unref();
  try {
    const result = await compaction.compactRegion(range.start, range.end, agent, anySignal([signal, ac.signal]));
    // 不再在压缩返回后立刻测量：此时被压区已从计量消失、摘要节点与宿主投影尚未结算，
    // 读到的是中间态（D-171）。压缩后读数统一由主链在下一个步骤边界校准。
    return { status: 'ok', range, result, tokensBefore, tokensAfter: null };
  } catch (e) {
    if (timedOut && !(signal && signal.aborted)) {
      throw new InlineCompactionError(INLINE_TIMEOUT, '现象：轮内压缩超时。原因：超过 ' + timeoutMs + ' ms 仍未返回。处置：缩短压缩范围后重试。', e);
    }
    throw e;
  } finally {
    try { clearTimeout(timer); } catch { /* ignore */ }
  }
}
