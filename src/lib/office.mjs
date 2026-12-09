/**
 * 在任登记表（office）：回答「这条类别现在谁在任」。
 *
 * 记录保存在 <工作区根>/_Control_Center/records/Office.json：每一类会话（全局／项目名／杂项任务名）
 * 记一个在任会话与历史编号。Registry.md 的「在役会话」列由本文件定点改写：只换那一格，
 * 不动人写的状态文字与整表结构。编号由这里分配（历史最大号 + 1），不采信会话自述。
 */
import fs from 'node:fs';
import path from 'node:path';
import { NL, readUtf8, writeFileAtomic } from './text.mjs';

const OFFICE_VERSION = 1;

/** 带时区偏移的时刻文本（与交接、登记表同一写法，固定东八区）。 */
export function stampNow() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate())
    + ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ' +0800';
}

export const KIND_LABEL = { global: '全局', project: '项目', misc: '杂项' };

export function officePath(ws) {
  return path.join(String(ws || ''), '_Control_Center', 'records', 'Office.json');
}

export function loadOffice(ws) {
  let v = null;
  try { v = JSON.parse(readUtf8(officePath(ws)).replace(/^\uFEFF/, '')); } catch { v = null; }
  if (!v || typeof v !== 'object' || Array.isArray(v)) v = {};
  if (!v.lineages || typeof v.lineages !== 'object' || Array.isArray(v.lineages)) v.lineages = {};
  v.version = OFFICE_VERSION;
  return v;
}

/**
 * 原子写：先写临时文件再改名，读方不会读到写入一半的内容。
 * @param {string} ws 工作区根
 * @param {object} store 登记表对象，写入前补 version 与 updatedAt
 * @returns {string} 登记表文件路径
 */
export function saveOffice(ws, store) {
  const p = officePath(ws);
  store.version = OFFICE_VERSION;
  store.updatedAt = stampNow();
  writeFileAtomic(p, JSON.stringify(store, null, 2) + NL);
  return p;
}

/** 类别名：全局固定「全局」，项目用项目名，杂项用任务名。 */
export function lineageKeyOf(kind, project, task) {
  if (kind === 'global') return '全局';
  if (kind === 'project') return String(project || '').trim();
  if (kind === 'misc') return String(task || '').trim();
  return '';
}

const GEN_RE = /^(.*\D)(\d+)$/;

/** 名字去掉尾部代际：全局11 → 全局；没有数字返回空串。 */
function baseOf(name) {
  const m = GEN_RE.exec(String(name || '').trim());
  return m ? m[1] : '';
}

/** 下一编号：该类别历史上出现过的最大号 + 1；没有历史就从 1 起算。 */
export function nextName(store, key) {
  const lin = store && store.lineages ? store.lineages[key] : null;
  // 类别名自身可能以数字结尾（如 Demo2）：先剥出前缀，把类别尾号计入基线。
  // 否则「Demo2」的首任会拼成 Demo23，下一任再把 23 当代数，位数越滚越多（D-133）。
  const keyText = String(key || '').trim();
  const km = GEN_RE.exec(keyText);
  const prefix = km ? km[1] : keyText;
  const names = [];
  if (lin && lin.current && lin.current.name) names.push(lin.current.name);
  for (const h of (lin && Array.isArray(lin.history) ? lin.history : [])) {
    if (h && h.name) names.push(h.name);
  }
  let max = km ? Number(km[2]) : 0;
  for (const n of names) {
    const s = String(n).trim();
    if (!s.startsWith(prefix)) continue;
    const tail = s.slice(prefix.length);
    if (!/^\d+$/.test(tail)) continue;
    const g = Number(tail);
    if (g > max) max = g;
  }
  return prefix + String(max + 1);
}

/**
 * 名字比较口径：Windows 与 macOS 折叠大小写，Linux 区分。
 * 文件系统如此，登记名也应如此：Linux 上 `Demo` 与 `demo` 可以是 2 个目录。
 */
function nameKey(s) {
  const t = String(s == null ? '' : s).trim();
  return process.platform === 'win32' || process.platform === 'darwin' ? t.toLowerCase() : t;
}

/**
 * 名字 → 类别。用户给的多半是不确定的名字（全局3、全局、Demo1、换过说法的旧名）。
 * 按「类别名精确 → 去尾部编号 → 现任名 → 唯一子串」4 步判定。
 * 判定不出唯一类别时列出候选，不猜测。
 */
export function resolveOffice(store, query) {
  const q = String(query || '').trim();
  if (!q) return { ok: false, reason: '查询为空' };
  const keys = Object.keys((store && store.lineages) || {});
  const lower = nameKey(q);
  let key = '';
  let via = '';
  const exact = keys.filter((k) => nameKey(k) === lower);
  if (exact.length === 1) { key = exact[0]; via = 'exact'; }
  if (!key) {
    const base = baseOf(q);
    if (base) {
      const hit = keys.filter((k) => nameKey(k) === nameKey(base));
      if (hit.length === 1) { key = hit[0]; via = 'generation'; }
    }
  }
  if (!key) {
    const hit = keys.filter((k) => {
      const cur = store.lineages[k] && store.lineages[k].current;
      return cur && cur.name && nameKey(cur.name) === lower;
    });
    if (hit.length === 1) { key = hit[0]; via = 'current'; }
  }
  if (!key) {
    const hit = keys.filter((k) => {
      const a = nameKey(k);
      return a.indexOf(lower) !== -1 || lower.indexOf(a) !== -1;
    });
    if (hit.length === 1) { key = hit[0]; via = 'fuzzy'; }
    else if (hit.length > 1) return { ok: false, reason: '与多个类别相近：' + hit.join('、') + '（请写全名）', candidates: hit };
  }
  if (!key) return { ok: false, reason: '没有名为「' + q + '」的全局、项目或杂项任务' };
  const lin = store.lineages[key];
  const cur = lin && lin.current;
  if (!cur || !cur.name) return { ok: true, key, lineage: lin, via, vacant: true };
  return { ok: true, key, lineage: lin, via, vacant: false };
}

export function rowsOf(store) {
  const lines = (store && store.lineages) || {};
  return Object.keys(lines).map((key) => {
    const lin = lines[key] || {};
    return {
      key,
      kind: String(lin.kind || ''),
      project: String(lin.project || ''),
      task: String(lin.task || ''),
      workspace: String(lin.workspace || ''),
      current: lin.current || null,
    };
  }).sort((a, b) => {
    const order = { global: 0, project: 1, misc: 2 };
    const d = (order[a.kind] === undefined ? 9 : order[a.kind]) - (order[b.kind] === undefined ? 9 : order[b.kind]);
    return d !== 0 ? d : a.key.localeCompare(b.key, 'zh');
  });
}

/**
 * 一行文本：名字、会话 id、类别，以及提及旧编号时的来处。
 * @param {object} row rowsOf 返回的一行
 * @param {string} [askedAs] 用户提问时用的名字，用于标注旧编号的去向
 * @returns {string} 可直接展示的一行
 */
export function formatRow(row, askedAs) {
  const cur = row && row.current;
  if (!cur || !cur.name) return (row && row.key ? row.key : '?') + '  — 当前空缺';
  const label = KIND_LABEL[row.kind] || row.kind || '-';
  // 只有「拿旧编号问现任」时才加来处标注；直接问类别名或现任名就不必重复。
  const tail = askedAs && askedAs !== cur.name && askedAs !== row.key ? '（' + askedAs + ' 指向 ' + row.key + '）' : '';
  return cur.name + '  ' + cur.sessionId + '  ' + label + (cur.since ? '  自 ' + cur.since : '') + tail;
}

/** 登记一位在任者：原在任者进历史，写盘后同步 Registry.md。 */
export function registerHolder(ws, opts) {
  const o = opts || {};
  // 没有工作区根时拒绝登记：空串会拼出相对路径，把 _Control_Center 写进进程目录（D-112）。
  if (!String(ws || '').trim()) throw new Error('现象：在任登记表未写入。原因：没有工作区根，无法定位登记文件。处置：先确认工作区根后重试。');
  const key = lineageKeyOf(o.kind, o.project, o.task);
  if (!key) throw new Error('现象：类别名缺失，登记未写入。原因：在任登记按类别分栏。处置：全局传 kind=global，项目传 project，杂项传 task。');
  const store = loadOffice(ws);
  // 整份替换：一个会话只登记一次。换类别或换名时先清掉其它世系里的同一会话，
  // 否则 office-read 会出现 2 个名字指向同一会话。
  const sidText = String(o.sessionId || '');
  const replaced = [];
  if (sidText) {
    for (const k of Object.keys(store.lineages)) {
      if (k === key) continue;
      const other = store.lineages[k];
      if (other && other.current && String(other.current.sessionId) === sidText) {
        delete store.lineages[k];
        replaced.push(k);
      }
    }
  }
  const lin = store.lineages[key] || (store.lineages[key] = {
    kind: o.kind, project: String(o.project || ''), task: String(o.task || ''),
    workspace: String(o.workspace || ''), current: null, history: [],
  });
  // 同名类别互转（杂项与项目同名）必须改类别字段，否则名册一直停在旧类别。
  lin.kind = o.kind;
  lin.project = String(o.project || '');
  lin.task = String(o.task || '');
  if (o.workspace) lin.workspace = String(o.workspace);
  if (!Array.isArray(lin.history)) lin.history = [];
  const previous = lin.current && lin.current.name ? { ...lin.current } : null;
  if (previous) {
    lin.history.push({
      name: previous.name, sessionId: previous.sessionId,
      from: previous.since || '', to: stampNow(), note: previous.note || '',
    });
  }
  lin.kind = o.kind;
  if (o.project) lin.project = String(o.project);
  if (o.task) lin.task = String(o.task);
  if (o.workspace) lin.workspace = String(o.workspace);
  lin.current = { name: String(o.name || ''), sessionId: String(o.sessionId || ''), since: stampNow(), note: String(o.note || '') };
  if (!lin.current.name || !lin.current.sessionId) throw new Error('现象：在任登记未写入。原因：缺 name 或 sessionId。处置：补齐这两项后重试。');
  saveOffice(ws, store);
  let registry = { changed: [], error: '' };
  try { registry = syncRegistry(ws, store, replaced); } catch (e) { registry = { changed: [], error: String(e && e.message ? e.message : e) }; }
  return { key, previous, current: lin.current, replaced, registry };
}

/**
 * 只同步类别字段：现任是同一会话时更新 kind、project、task，不写历史。
 * 返回是否更新。
 */
export function syncHolderKind(ws, opts) {
  const o = opts || {};
  const key = lineageKeyOf(o.kind, o.project, o.task);
  if (!key) return false;
  const store = loadOffice(ws);
  const lin = store.lineages[key];
  if (!lin || !lin.current || String(lin.current.sessionId) !== String(o.sessionId || '')) return false;
  lin.kind = o.kind;
  lin.project = String(o.project || '');
  lin.task = String(o.task || '');
  saveOffice(ws, store);
  return true;
}

/**
 * 注销登记：现任是该会话时删除整条世系（历史一并移除，文件体系不动）。
 * 删除后同步 Registry.md：该类别行的「在役会话」格清空。
 * 返回是否删除。
 */
export function removeHolder(ws, opts) {
  const o = opts || {};
  const key = lineageKeyOf(o.kind, o.project, o.task);
  if (!key) return false;
  const store = loadOffice(ws);
  const lin = store.lineages[key];
  if (!lin) return false;
  if (o.sessionId && lin.current && String(lin.current.sessionId) !== String(o.sessionId)) return false;
  delete store.lineages[key];
  saveOffice(ws, store);
  try { syncRegistry(ws, store, [key]); } catch { /* 同步失败不撤销已完成的注销 */ }
  return true;
}

/**
 * 按会话清注册：遍历全部世系，删除现任是该会话的条目。
 * 角色表被手工改过、或同一会话残留在多个类别时，仍能清干净；文件与目录原位保留。
 * @param {string} ws 工作区根
 * @param {string} sessionId 会话 id
 * @returns {{removed: string[], registry: object}} 被删的类别名与同步结果
 */
export function removeHoldersBySession(ws, sessionId) {
  const sid = String(sessionId || '').trim();
  const empty = { removed: [], registry: { changed: [], error: '' } };
  if (!sid || !String(ws || '').trim()) return empty;
  const store = loadOffice(ws);
  const removed = [];
  for (const key of Object.keys(store.lineages)) {
    const lin = store.lineages[key];
    if (lin && lin.current && String(lin.current.sessionId) === sid) {
      delete store.lineages[key];
      removed.push(key);
    }
  }
  if (!removed.length) return empty;
  saveOffice(ws, store);
  let registry = { changed: [], error: '' };
  try { registry = syncRegistry(ws, store, removed); } catch (e) { registry = { changed: [], error: String(e && e.message ? e.message : e) }; }
  return { removed, registry };
}

/**
 * 读 Registry.md「项目清单」里的项目名（按表内顺序）。
 * 只认那一张表：表头、分隔行与空行一律跳过。读不到文件时返回空数组。
 * 设置页的交接体检以它为准，避免把未登记的旧目录当成项目。
 * @param {string} ws 工作区根
 * @returns {string[]} 项目名数组，可能为空
 */
export function readRegistryProjects(ws) {
  const file = path.join(String(ws || ''), '_Project_Meta', 'Registry.md');
  let text = '';
  try { text = readUtf8(file); } catch { return []; }
  text = String(text).replace(/^\uFEFF/, '');
  const names = [];
  let inTable = false;
  for (const line of text.split(NL)) {
    if (line.startsWith('## ')) { inTable = line.indexOf('项目清单') !== -1; continue; }
    if (!inTable || !line.startsWith('|')) continue;
    const cells = splitCells(line);
    if (cells.length < 4) continue;
    const name = String(cells[1] || '').trim();
    if (!name || name === '项目名' || /^[-:\s]+$/.test(name)) continue;
    names.push(name);
  }
  return names;
}

// ---------------------------------------------------------------- Registry.md 定点同步

function splitCells(line) {
  // "| a | b |" → ['', ' a ', ' b ', '']；保持两端空格原样，便于回写。
  return line.split('|');
}

function tailOf(cell) {
  const m = /（[^（）]*）\s*$/.exec(cell) || /\([^()]*\)\s*$/.exec(cell);
  return m ? ' ' + m[0].trim() : '';
}

function currentCellFor(row, withName) {
  const cur = row.current;
  if (!cur || !cur.name) return null;
  return withName ? cur.name + ' `' + cur.sessionId + '`' : '`' + cur.sessionId + '`';
}

/**
 * 把 Registry.md 里的「在役会话」格改成登记表里的现任。
 * 只认项目清单与未登记任务这 2 张表，只换该格；其它文字一律不动。
 * @param {string[]} [cleared] 本次注销的类别名：这些行没有现任时清空该格，其余行保持原样。
 */
function syncRegistry(ws, store, cleared) {
  const clearSet = new Set((Array.isArray(cleared) ? cleared : []).map((k) => String(k)));
  const file = path.join(String(ws || ''), '_Project_Meta', 'Registry.md');
  let text = '';
  try { text = readUtf8(file); } catch { return { changed: [], error: '读不到 Registry.md' }; }
  const bom = text.charCodeAt(0) === 0xFEFF ? '\uFEFF' : '';
  if (bom) text = text.slice(1);
  const lines = text.split(NL);
  const changed = [];
  let mode = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('## ')) {
      if (line.indexOf('项目清单') !== -1) mode = 'project';
      else if (line.indexOf('未登记但存在的任务') !== -1) mode = 'misc';
      else mode = '';
      continue;
    }
    if (!mode || !line.startsWith('|')) continue;
    const cells = splitCells(line);
    // 表头与分隔行跳过
    if (cells.length < 4) continue;
    const name = String(cells[1] || '').trim();
    if (!name || name === '项目名' || name === '任务短名' || /^-+$/.test(name)) continue;
    const row = rowsOf(store).find((r) => r.key === name);
    if (mode === 'project') {
      if (cells.length < 9) continue; // 8 列 + 首尾空
      const old = String(cells[6] || '');
      // 类别已注销：该格清空，行与其它列不动。
      if (!row) {
        if (!clearSet.has(name) || old.trim() === '') continue;
        cells[6] = ' ';
        lines[i] = cells.join('|');
        changed.push(name);
        continue;
      }
      const next = currentCellFor(row, true);
      if (!next) continue;
      const want = ' ' + next + tailOf(old) + ' ';
      if (old === want) continue;
      cells[6] = want;
    } else {
      if (cells.length < 5) continue; // 4 列 + 首尾空
      const old = String(cells[3] || '');
      if (!row) {
        if (!clearSet.has(name) || old.trim() === '') continue;
        cells[3] = ' ';
        lines[i] = cells.join('|');
        changed.push(name);
        continue;
      }
      const next = currentCellFor(row, false);
      if (!next) continue;
      const want = ' ' + next + tailOf(old) + ' ';
      if (old === want) continue;
      cells[3] = want;
    }
    lines[i] = cells.join('|');
    changed.push(name);
  }
  if (changed.length) fs.writeFileSync(file, bom + lines.join(NL), 'utf8');
  return { changed, error: '' };
}
