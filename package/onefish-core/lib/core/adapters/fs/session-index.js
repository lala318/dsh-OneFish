/**
 * 日会话索引的持久化。
 *
 * 只存 day → sessionId 和整理状态；消息历史属于 DSH，不在这里。
 */
import fs from 'node:fs';
import path from 'node:path';

function emptyState() {
  return { version: 1, active: null, recent: [] };
}

function readJson(file) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

function normalizeIdList(value, max = 200) {
  const out = [];
  for (const item of Array.isArray(value) ? value : []) {
    const id = String(item ?? '').trim().slice(0, 120);
    if (id && !out.includes(id)) out.push(id);
    if (out.length >= max) break;
  }
  return out;
}

function normalizeDropped(value, max = 300) {
  const out = [];
  for (const item of Array.isArray(value) ? value : []) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id ?? '').trim().slice(0, 120);
    if (!id) continue;
    out.push({
      id,
      reason: String(item.reason ?? '').slice(0, 80),
      ...(item.winnerId ? { winnerId: String(item.winnerId).slice(0, 120) } : {}),
    });
    if (out.length >= max) break;
  }
  return out;
}

function normalizeRecallHistory(value, max = 50) {
  const list = [];
  for (const item of Array.isArray(value) ? value : []) {
    if (!item || typeof item !== 'object') continue;
    list.push({
      turn: Number(item.turn) || 0,
      at: Number(item.at) || 0,
      ids: normalizeIdList(item.ids, 10),
      source: String(item.source ?? '').slice(0, 40),
      reason: String(item.reason ?? '').slice(0, 80),
      degraded: item.degraded === true,
      ...(item.shadow === true ? { shadow: true } : {}),
    });
  }
  return list.slice(-max);
}

function normalizeRecentUserTexts(value, max = 2) {
  const list = [];
  for (const item of Array.isArray(value) ? value : []) {
    const text = String(item ?? '').trim();
    if (!text) continue;
    list.push(Array.from(text).slice(0, 300).join(''));
  }
  return list.slice(-max);
}

function normalizeEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const day = String(entry.day || '').trim();
  const sessionId = String(entry.sessionId || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !sessionId) return null;
  return {
    day,
    sessionId,
    preset: String(entry.preset || ''),
    workspaceId: String(entry.workspaceId || ''),
    workspaceTitle: String(entry.workspaceTitle || ''),
    workspacePath: String(entry.workspacePath || ''),
    bootPackAt: Number(entry.bootPackAt || 0),
    bootPackChars: Number(entry.bootPackChars || 0),
    bootPackStatus: ['pending', 'injecting', 'injected', 'skipped', 'failed'].includes(entry.bootPackStatus)
      ? entry.bootPackStatus
      : (Number(entry.bootPackAt || 0) > 0 ? 'injected' : ''),
    bootPackError: typeof entry.bootPackError === 'string' ? entry.bootPackError : '',
    bootPackInjectingAt: Number(entry.bootPackInjectingAt || 0),
    // ADR-0012：开机包实际注入的记忆 ids / 被预算或去重丢掉的 id + 原因（只存小型诊断）。
    bootPackMemoryIds: normalizeIdList(entry.bootPackMemoryIds),
    bootPackMemoryDropped: normalizeDropped(entry.bootPackMemoryDropped),
    lastTimestampTurn: Number(entry.lastTimestampTurn || 0),
    lastTimestampAt: Number(entry.lastTimestampAt || 0),
    timestampInjectingTurn: Number(entry.timestampInjectingTurn || 0),
    timestampError: typeof entry.timestampError === 'string' ? entry.timestampError : '',
    lastRecallTurn: Number(entry.lastRecallTurn || 0),
    lastRecallAt: Number(entry.lastRecallAt || 0),
    lastRecallChars: Number(entry.lastRecallChars || 0),
    lastRecallError: typeof entry.lastRecallError === 'string' ? entry.lastRecallError : '',
    // ADR-0012：每轮召回决策与历史（只存 ids / 原因，不存消息原文）。
    lastRecallDecision: String(entry.lastRecallDecision ?? '').slice(0, 80),
    recallHistory: normalizeRecallHistory(entry.recallHistory),
    recentUserTexts: normalizeRecentUserTexts(entry.recentUserTexts),
    workspaceAttached: entry.workspaceAttached !== false,
    createdAt: Number(entry.createdAt || 0),
    sealedAt: Number(entry.sealedAt || 0),
    lastActivityAt: Number(entry.lastActivityAt || 0),
    eventCount: Number(entry.eventCount || 0),
    status: ['active', 'pending', 'consolidated', 'failed', 'retired'].includes(entry.status) ? entry.status : 'pending',
    archivePath: typeof entry.archivePath === 'string' ? entry.archivePath : '',
    digestPath: typeof entry.digestPath === 'string' ? entry.digestPath : '',
    sourceHash: typeof entry.sourceHash === 'string' ? entry.sourceHash : '',
    consolidatedAt: Number(entry.consolidatedAt || 0),
    // 派生步骤各自记账：只有都成功才允许把整天的状态写成 consolidated。
    memoryMaintainedAt: Number(entry.memoryMaintainedAt || 0),
    memoryConsolidatedAt: Number(entry.memoryConsolidatedAt || 0),
    summaryAt: Number(entry.summaryAt || 0),
    // 工作摘要压成的 worklog:<day> 记忆条目；失败只让当天 pending，下次只补这条。
    workMemoryAt: Number(entry.workMemoryAt || 0),
    archivedAt: Number(entry.archivedAt || 0),
    retiredAt: Number(entry.retiredAt || 0),
    lastError: typeof entry.lastError === 'string' ? entry.lastError : '',
    attempts: Number(entry.attempts || 0),
  };
}

function normalizeState(raw) {
  if (!raw || typeof raw !== 'object') return emptyState();
  const active = normalizeEntry(raw.active);
  if (active) active.status = 'active';
  const seen = new Set();
  const recent = [];
  for (const item of Array.isArray(raw.recent) ? raw.recent : []) {
    const entry = normalizeEntry(item);
    if (!entry) continue;
    // 同一天可能有两条：手动回收的旧会话 + 当天重建的新会话。按 day+sessionId 去重。
    const key = `${entry.day}|${entry.sessionId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    recent.push(entry);
  }
  recent.sort((a, b) => b.day.localeCompare(a.day) || (b.sealedAt || 0) - (a.sealedAt || 0));
  return { version: 1, active, recent };
}

export function createSessionIndexStore({ paths }) {
  function read() {
    return normalizeState(readJson(paths.sessionIndexFile));
  }

  function write(state) {
    const normalized = normalizeState(state);
    writeJsonAtomic(paths.sessionIndexFile, normalized);
    return normalized;
  }

  function setActive(entry) {
    const state = read();
    const normalized = normalizeEntry(entry);
    if (!normalized) throw new Error('invalid active session entry');
    state.active = normalized;
    // 保留同一天的 recent 条目：手动 retire 后重建同一天会话时，旧索引仍可追溯。
    return write(state);
  }

  function sealActive({ status = 'pending', sealedAt = Date.now() } = {}) {
    const state = read();
    if (!state.active) return null;
    const sealed = {
      ...state.active,
      sealedAt: Number(sealedAt) || Date.now(),
      status,
    };
    // 同一天的旧条目只要还没整理就必须留着（回收后可能当天又建了新会话）；
    // 已经整理过的同日旧条目可以丢掉，避免重复堆积。
    state.recent = [sealed, ...state.recent.filter((item) => item.sessionId !== sealed.sessionId
      && (item.day !== sealed.day || !item.consolidatedAt))]
      .sort((a, b) => b.day.localeCompare(a.day) || (b.sealedAt || 0) - (a.sealedAt || 0));
    state.active = null;
    write(state);
    return sealed;
  }

  function updateRecent(day, patch = {}, { sessionId = '' } = {}) {
    const state = read();
    const wanted = String(sessionId || '').trim();
    const index = state.recent.findIndex((item) => item.day === day && (!wanted || item.sessionId === wanted));
    if (index === -1) return null;
    state.recent[index] = normalizeEntry({ ...state.recent[index], ...patch });
    write(state);
    return state.recent[index];
  }

  function updateActive(patch = {}) {
    const state = read();
    if (!state.active) return null;
    state.active = normalizeEntry({ ...state.active, ...patch });
    write(state);
    return state.active;
  }

  function find(day) {
    const state = read();
    if (state.active?.day === day) return state.active;
    return state.recent.find((item) => item.day === day) || null;
  }

  function findBySession(sessionId) {
    const id = String(sessionId || '').trim();
    if (!id) return null;
    const state = read();
    if (state.active?.sessionId === id) return state.active;
    return state.recent.find((item) => item.sessionId === id) || null;
  }

  function removeRecent(day) {
    const state = read();
    state.recent = state.recent.filter((item) => item.day !== day);
    write(state);
  }

  return { read, write, setActive, sealActive, updateActive, updateRecent, find, findBySession, removeRecent };
}
