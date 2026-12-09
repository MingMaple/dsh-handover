/**
 * 会话角色：判定、逐角色交接路径、工具集与文案。角色表是本机状态（不进仓库、不进迁移包）。
 * 判定顺序：角色表 → 全局标题 → 全局工作区 → 子会话（默认普通）→ cwd（Projects/<名> 或 _Misc/tasks/<任务>）→ 首条提示 → 普通。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJsonDir, pick, isSafeName, assertSafeName, writeFileAtomic } from './text.mjs';
import { projCacheDir, isSubagent, projCacheFileOf } from './sessions.mjs';
import { globalWorkspaceSessionIds } from './registry.mjs';
import { ALL_TOOL_NAMES, PEER_NAME, nameOf } from './names.mjs';
import { stampTz } from './brief.mjs';

export const ROLES = ['global', 'project', 'misc', 'plain'];
export const ROLE_LABEL = { global: '全局', project: '项目', misc: '杂项', plain: '普通' };

/**
 * 两轴：类别（role）决定权限与登记，布局（layout）决定文件落点。
 * 布局缺省与类别相同；类别切换时布局可留在原处，此时两轴不同。
 */
export const LAYOUTS = ['project', 'misc', 'global-task'];
export const LAYOUT_LABEL = { project: '项目布局', misc: '杂项布局', 'global-task': '全局任务布局' };
/** 待确认迁移的标记键：角色条目上的 pending.kind。 */
export const PENDING_MIGRATION = 'migration';

/**
 * 角色 → 可见工具（其余一律 deny）。改这张表就是改成本结构。
 * 合并后一个工具内含多个动作，动作级权限在工具内部再判一次（见 tools/peer.mjs）。
 */
const ROLE_TOOLS = {
  global: ALL_TOOL_NAMES.slice(),
  // 1.0.2 起项目与杂项看不到 ho_workspace；ho_sessions 仅开放 succeed，其余动作在工具内部拒绝。
  project: [nameOf('status'), nameOf('handover'), nameOf('docmap'), nameOf('sessions'), PEER_NAME],
  misc: [nameOf('status'), nameOf('handover'), nameOf('docmap'), nameOf('sessions'), PEER_NAME],
  plain: [],
};

export function toolsetFor(role) {
  const allow = ROLE_TOOLS[role] || ROLE_TOOLS.plain;
  const deny = ALL_TOOL_NAMES.filter((n) => allow.indexOf(n) === -1);
  return { allow: allow.slice(), deny };
}

// ---------------------------------------------------------------- 角色表（本机状态）

export function rolesPath(cfg) {
  try {
    if (cfg && cfg.rolesPath) return String(cfg.rolesPath);
  } catch { /* ignore */ }
  return path.join(os.homedir(), '.dsh', 'storages', 'dsh-handover.roles.json');
}

let rolesCache = null;

export function readRoles(cfg) {
  const file = rolesPath(cfg);
  let st = null;
  try { st = fs.statSync(file); } catch { return { version: 1, sessions: {} }; }
  // 角色表只有十几 KB，但每步会被多次解析；按 (path, mtime, size) 缓存一条即可。
  if (rolesCache && rolesCache.path === file && rolesCache.mtimeMs === st.mtimeMs && rolesCache.size === st.size) return rolesCache.value;
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    const sessions = j && typeof j.sessions === 'object' && j.sessions ? j.sessions : {};
    const value = { version: 1, sessions };
    rolesCache = { path: file, mtimeMs: st.mtimeMs, size: st.size, value };
    return value;
  } catch {
    return { version: 1, sessions: {} };
  }
}

function writeRolesFile(cfg, data) {
  const file = rolesPath(cfg);
  writeFileAtomic(file, JSON.stringify(data, null, 2) + String.fromCharCode(10));
  rolesCache = null;   // 写完立刻作废，免得 mtime 精度不够时读到旧表
  return file;
}

/** 写入/更新一条角色；返回写入后的条目。 */
export function writeRole(cfg, sessionId, patch) {
  const sid = String(sessionId || '');
  if (!sid) throw new Error('现象：角色解析中断。原因：缺少会话 id。处置：传入会话 id 后重试。');
  const data = readRoles(cfg);
  // 复制一层再改：readRoles 的对象可能是缓存本体，直接改会污染缓存。
  const sessions = Object.assign({}, data.sessions);
  const prev = sessions[sid] || {};
  const p = patch || {};
  const next = Object.assign({}, prev, p);
  // 名字要落成目录：不合法就当场拒绝，别等拼路径时才 ENOENT。
  if (next.role === 'project') assertProjectName(next.project);
  if (next.role === 'misc') assertTaskName(next.task);
  // 布局是第二条轴：只收 3 种落点。布局名同样要当目录名用。
  const layout = String(next.layout || '');
  if (layout && LAYOUTS.indexOf(layout) === -1) throw new Error('现象：布局取值被拒绝。原因：布局只接受 project、misc 与 global-task。处置：改用其中之一后重试。');
  const layoutName = String(next.layoutName || '');
  if (layout && layoutName) {
    if (layout === 'project') assertProjectName(layoutName);
    else assertTaskName(layoutName);
  }
  // 显式写 pending:null 表示清空，不留空键。
  if (Object.prototype.hasOwnProperty.call(p, 'pending') && (p.pending === null || p.pending === undefined)) delete next.pending;
  next.setAt = stampTz(Date.now());
  sessions[sid] = next;
  writeRolesFile(cfg, { version: data.version, sessions });
  return next;
}


// ---------------------------------------------------------------- 判定

/** 从投影缓存读会话的 cwd 与首条提示（读不到返回空串）。 */
export function sessionMeta(sessionId) {
  const sid = String(sessionId || '');
  if (!sid) return { cwd: '', firstPrompt: '', subagent: false };
  // 直接按会话 id 拼文件名读一个文件；全目录扫描要解析 400+ 文件、几十 MB。
  const one = projCacheFileOf(sid);
  if (one) return metaOf(one.data);
  for (const f of readJsonDir(projCacheDir())) {
    if (f.name.replace('.json', '') !== sid) continue;
    return metaOf(f.data);
  }
  return { cwd: '', firstPrompt: '', subagent: false };
}

function metaOf(data) {
  return {
    cwd: String(pick(data, 'record', 'identity', 'cwd') || ''),
    firstPrompt: String(pick(data, 'record', 'rows', 'titleInput', 'val', 'first', 'text') || ''),
    subagent: isSubagent(data),
  };
}

function parts(p) {
  return String(p || '').replace(/\\/g, '/').split('/').filter(Boolean);
}

/** 项目名当目录名用，长度与字符集都比任务名紧一些；任务名放宽到 40 字符。 */
const PROJECT_NAME_MAX = 24;
export const TASK_NAME_MAX = 40;

export function assertProjectName(name) {
  return assertSafeName(name, '项目名', PROJECT_NAME_MAX);
}

export function assertTaskName(name) {
  return assertSafeName(name, '任务名', TASK_NAME_MAX);
}

// ---------------------------------------------------------------- 两轴（类别与布局）

/** 布局名同样要当目录名用；长度按落点类别判。 */
function layoutNameOk(kind, name) {
  if (!name) return true;
  return kind === 'project' ? isSafeName(name, PROJECT_NAME_MAX) : isSafeName(name, TASK_NAME_MAX);
}

/**
 * 解析两轴：布局决定文件落点，缺省与类别相同。
 * 角色表里的布局名缺失时只按布局那一侧的字段取，不跨轴借用——借错会静默落到别的目录。
 * @returns {{ kind: string, name: string, role: string, differs: boolean }}
 */
export function layoutOf(info) {
  const o = info || {};
  const role = String(o.role || '');
  const declared = LAYOUTS.indexOf(String(o.layout || '')) !== -1 ? String(o.layout) : '';
  const fallback = role === 'project' || role === 'misc' || role === 'global-task' ? role : (role === 'global' ? 'global' : '');
  const kind = declared || fallback;
  let name = String(o.layoutName || '');
  if (!name) {
    if (kind === 'project') name = String(o.project || '');
    else if (kind === 'misc' || kind === 'global-task') name = String(o.task || '');
  }
  const differs = !!(kind && kind !== 'global' && role && kind !== role);
  return { kind, name, role, differs };
}

/** 布局根（相对工作区）：库内容所在目录。 */
export function layoutRootRel(lay) {
  const k = lay && lay.kind ? lay.kind : '';
  if (k === 'project') return path.join('Projects', lay.name);
  if (k === 'misc') return path.join('_Misc', 'tasks', lay.name);
  if (k === 'global-task') return path.join('_Control_Center', 'tasks', lay.name);
  if (k === 'global') return '_Control_Center';
  return '';
}

/** 布局元数据目录（相对工作区）：交接与体系注册所在目录。 */
export function layoutMetaRel(lay) {
  const k = lay && lay.kind ? lay.kind : '';
  if (k === 'project') return path.join('_Project_Meta', lay.name);
  if (k === 'misc' || k === 'global-task') return layoutRootRel(lay);
  return '';
}

/** 布局范围名：用于 _Temp/<范围> 与 _Archives/<范围>。 */
export function layoutScopeOf(lay) {
  const k = lay && lay.kind ? lay.kind : '';
  if (k === 'project') return String(lay.name || '');
  if (k === 'misc') return path.join('_Misc', String(lay.name || ''));
  if (k === 'global-task') return path.join('_Global', 'tasks', String(lay.name || ''));
  return '_Global';
}

/** 读角色条目上的待确认迁移；没有或不是迁移标记时返回 null。 */
export function pendingOf(entry) {
  const p = entry && entry.pending;
  return p && p.kind === PENDING_MIGRATION ? p : null;
}

/**
 * 取走待补投的首轮指令：设置页「确认设置」后未点唤醒时，指令原文存在角色条目的 notice 字段，
 * 由步骤边界取出注入一次并清除。没有存档时返回空串。
 */
export function takePendingNotice(cfg, sessionId) {
  const sid = String(sessionId || '');
  if (!sid) return '';
  const entry = readRoles(cfg).sessions[sid] || {};
  const msg = entry.notice && typeof entry.notice.msg === 'string' ? entry.notice.msg : '';
  if (!msg) return '';
  try { writeRole(cfg, sid, { notice: null }); } catch { /* 清不掉只影响重复投递，不阻断本步 */ }
  return msg;
}

/** cwd 在 Projects/<名>/ 或 _Misc/tasks/<任务>/ 内即据此判定；名字不合法一律不认。 */
export function roleFromPath(cwd) {
  const seg = parts(cwd);
  for (let i = 0; i < seg.length; i++) {
    if (seg[i] === 'Projects' && isSafeName(seg[i + 1], PROJECT_NAME_MAX) && seg[i + 1] !== '_Project_Meta') {
      return { role: 'project', project: seg[i + 1], task: '' };
    }
    if (seg[i] === '_Misc' && seg[i + 1] === 'tasks' && isSafeName(seg[i + 2], TASK_NAME_MAX)) {
      return { role: 'misc', project: '', task: seg[i + 2] };
    }
    if (seg[i] === '_Project_Meta' && isSafeName(seg[i + 1], PROJECT_NAME_MAX)) {
      return { role: 'project', project: seg[i + 1], task: '' };
    }
  }
  return null;
}

/** 首条提示里能解析出 Projects/<名>/ 或「<名>」项目 就算项目会话；名字不合法不认。 */
function roleFromPrompt(text) {
  const t = String(text || '').replace(/\\/g, '/');   // Windows 路径也能解析
  const i = t.indexOf('Projects/');
  if (i !== -1) {
    const rest = t.slice(i + 'Projects/'.length);
    let name = '';
    for (const ch of rest) {
      if (ch === '/' || ch === ' ' || ch === String.fromCharCode(9) || ch === String.fromCharCode(10) || ch === String.fromCharCode(13)) break;
      name += ch;
    }
    // 首条提示常把规则写成 `_Control_Center/**、Projects/**` 这样的通配，解析结果必须过名称校验。
    if (isSafeName(name, PROJECT_NAME_MAX)) return { role: 'project', project: name, task: '' };
  }
  const q = t.indexOf(String.fromCharCode(12300));
  if (q !== -1) {
    const rest = t.slice(q + 1);
    const j = rest.indexOf(String.fromCharCode(12301) + '项目');
    if (j > 0) {
      const name = rest.slice(0, j);
      if (isSafeName(name, PROJECT_NAME_MAX)) return { role: 'project', project: name, task: '' };
    }
  }
  return null;
}

/**
 * 判定一个会话的角色。
 * @param {{ cfg?: object, sessionId?: string, title?: string, cwd?: string, firstPrompt?: string, roles?: object }} opts
 */
export function resolveRole(opts) {
  const o = opts || {};
  const sid = String(o.sessionId || '');
  const store = o.roles || readRoles(o.cfg);
  const hit = sid ? store.sessions[sid] : null;
  const plain = (source) => ({ role: 'plain', project: '', task: '', source, sessionId: sid });
  const fromStore = () => {
    if (!hit) return null;
    const role = String(hit.role || '');
    if (ROLES.indexOf(role) !== -1) {
      // 角色表里的名字要当目录名用。历史写入或手工编辑留下的不合法名字一律不认，继续往下推断，
      // 否则「写交接 → 备份 → 归档」整条流程会卡在 Windows 的不合法路径上。
      const named = role === 'project' ? isSafeName(hit.project, PROJECT_NAME_MAX)
        : role === 'misc' ? isSafeName(hit.task, TASK_NAME_MAX) : true;
      if (named) {
        const lay = layoutOf(hit);
        // 布局名不合法时退回按类别落点，不带着不合法名字拼路径。
        const ok = !lay.kind || lay.kind === 'global' || layoutNameOk(lay.kind, lay.name);
        const layout = ok && lay.kind && lay.kind !== 'global' ? lay.kind : '';
        const pending = pendingOf(hit);
        // 分叉副本：注册从家族沿用，但在任是唯一属性、不随分叉复制。工具据此把交接改成只读。
        const fork = String(hit.source || '') === 'fork';
        return Object.assign({
          role, project: String(hit.project || ''), task: String(hit.task || ''),
          layout, layoutName: layout ? lay.name : '',
          source: 'store', sessionId: sid,
        }, fork ? { fork: true, forkedFrom: String(hit.forkedFrom || '') } : {}, pending ? { pending } : {});
      }
    }
    // 旧角色表的 unknown 是备用状态，按新口径并入普通。
    if (role === 'unknown') {
      return { role: 'plain', project: String(hit.project || ''), task: String(hit.task || ''), source: 'store', sessionId: sid };
    }
    return null;
  };
  // 装配只认角色注册文件：子会话一律不装配，未注册按普通处理（D-105）。
  if (o.registeredOnly === true) {
    if (o.subagent === true) return plain('subagent');
    return fromStore() || plain('none');
  }
  const stored = fromStore();
  if (stored) return stored;
  const title = String(o.title || '');
  if (title.indexOf('全局') !== -1) return { role: 'global', project: '', task: '', source: 'title', sessionId: sid };
  try {
    if (sid && globalWorkspaceSessionIds().indexOf(sid) !== -1) {
      return { role: 'global', project: '', task: '', source: 'workspace', sessionId: sid };
    }
  } catch { /* 读不到工作区表就继续往下判 */ }
  // 子会话默认按普通处理，不再按 cwd 注入项目段；项目中显式指定角色的子会话仍以角色表为准。
  if (o.subagent === true) return { role: 'plain', project: '', task: '', source: 'subagent', sessionId: sid };
  const byPath = roleFromPath(o.cwd);
  if (byPath) return Object.assign(byPath, { source: 'cwd', sessionId: sid });
  const byPrompt = roleFromPrompt(o.firstPrompt);
  if (byPrompt) return Object.assign(byPrompt, { source: 'prompt', sessionId: sid });
  return { role: 'plain', project: '', task: '', source: 'none', sessionId: sid };
}

// ---------------------------------------------------------------- 路径

/**
 * 逐布局交接路径。落点取 layout，不取 role。类别换了而布局未迁时，交接仍在旧布局。
 * @returns {{ path: string|null, kind: string|null, scope: string, role: string, reason?: string }}
 */
export function handoverPathFor(ws, info) {
  const role = info && info.role ? info.role : 'plain';
  const lay = layoutOf(info);
  if (!ws) return { path: null, kind: null, scope: '', role, reason: '没有工作区根' };
  if (lay.kind === 'global') {
    return { path: path.join(ws, '_Control_Center', 'records', 'Global_Handover.md'), kind: 'global', scope: '_Global', role };
  }
  if (lay.kind === 'global-task') {
    const task = lay.name;
    if (!task) return { path: null, kind: null, scope: '', role, reason: '布局为全局任务但任务名缺失' };
    if (!isSafeName(task, TASK_NAME_MAX)) return { path: null, kind: null, scope: '', role, reason: '任务名不合法（当目录名用）：' + JSON.stringify(task) };
    return { path: path.join(ws, '_Control_Center', 'tasks', task, 'Handover.md'), kind: 'global-task', scope: layoutScopeOf(lay), role, task };
  }
  if (lay.kind === 'project') {
    const project = lay.name;
    if (!project) return { path: null, kind: null, scope: '', role, reason: '布局为项目但项目名缺失' };
    if (!isSafeName(project, PROJECT_NAME_MAX)) return { path: null, kind: null, scope: '', role, reason: '项目名不合法（当目录名用）：' + JSON.stringify(project) };
    return { path: path.join(ws, '_Project_Meta', project, 'Handover.md'), kind: 'project', scope: project, role, project, layoutName: project };
  }
  if (lay.kind === 'misc') {
    const task = lay.name;
    if (!task) return { path: null, kind: null, scope: '', role, reason: '布局为杂项但任务名缺失' };
    if (!isSafeName(task, TASK_NAME_MAX)) return { path: null, kind: null, scope: '', role, reason: '任务名不合法（当目录名用）：' + JSON.stringify(task) };
    return { path: path.join(ws, '_Misc', 'tasks', task, 'Handover.md'), kind: 'misc', scope: layoutScopeOf(lay), role, task, layoutName: task };
  }
  if (role === 'plain') return { path: null, kind: null, scope: '', role, reason: '普通会话不参与交接' };
  return { path: null, kind: null, scope: '', role, reason: '本会话未设定角色' };
}

export function snapshotDirFor(ws, info) {
  const t = handoverPathFor(ws, info);
  return path.join(ws, '_Temp', t.scope || '_Global', 'Snapshots');
}

export function archiveDirFor(ws, info) {
  // 规范 §4.1：杂项归档自包含在任务目录里（`_Misc/tasks/<任务>/_archive/`），不进全局归档；
  // 全局与项目归档在 `_Archives/<范围>/Handover/`。落点同样按布局判。
  const lay = layoutOf(info);
  if (lay.kind === 'misc' && isSafeName(lay.name, TASK_NAME_MAX)) {
    return path.join(ws, '_Misc', 'tasks', String(lay.name), '_archive');
  }
  const t = handoverPathFor(ws, info);
  return path.join(ws, '_Archives', t.scope || '_Global', 'Handover');
}

export function scopeLabel(info) {
  const role = info && info.role ? info.role : 'plain';
  const lay = layoutOf(info);
  if (role === 'project') return '项目「' + (info.project || '?') + '」';
  if (role === 'misc') return '杂项任务「' + (lay.kind === 'misc' ? lay.name : info.task || '?') + '」';
  if (role === 'global-task') return '全局任务「' + (info.task || '?') + '」';
  if (role === 'global') return '全局';
  return ROLE_LABEL[role] || role;
}

/** 布局侧的名称标签：类别与布局不同时，用来说明文件停在哪里。 */
export function layoutLabel(info) {
  const lay = layoutOf(info);
  if (!lay.kind || lay.kind === 'global') return '';
  const k = LAYOUT_LABEL[lay.kind] || lay.kind;
  return k + '「' + lay.name + '」';
}