/**
 * 洋葱皮参考（onion skin）核心。
 *
 * 与需求逐条对应：
 *
 * 1. 「有限帧网格 + 整数帧距离 + 标时刻」
 *    参考只取网格时刻 `t = (anchorIndex ± k) × step`，k 为整数帧距；
 *    每个参考都带精确时刻，越出片段 [0, duration] 的槽位直接省略并说明，
 *    绝不拿别时刻或复制端点凑图。
 *
 * 2. 「角色图层作为参考，背景仍显示当前帧」
 *    参考只采样并绘制角色对象（非背景、非隐藏），背景永远来自当前显示帧。
 *
 * 3. 「着色/透明度不改源素材」
 *    参考只是一组世界矩阵 + 调色参数，绘制阶段叠加 tint/alpha；
 *    源文档、关键帧、对象顺序都不会被参考改动。
 *
 * 4. 「选择/拖动/吸附只命中当前角色，参考不参加命中」
 *    命中测试仍然只走当前文档视图；参考只提供对齐位置，没有可点击实体。
 *
 * 5. 「整段预取 vs 邻近按需」
 *    prefetch：一次性把片段内所有网格时刻生成完，拖动可直接取用，
 *              代价是保存未查看的图，且文档一改要整段重建；
 *    proximity：只渲染当前时刻附近缺失的参考，图少，但换位置要等。
 *    统计分别记录生成图量、重画帧/层范围与等待次数。
 *
 * 6. 「相邻时刻姿态相同 / 隐藏层 / 透明部件交叠」
 *    姿态与当前显示完全相同的参考标记为 identical，不重复绘制；
 *    隐藏层既不参与当前命中，也不进入参考；
 *    参考以低透明度着色叠加，交叠只影响观感，不影响层级与选中。
 *
 * 7. 「撤销关键帧 / 后台晚到 → 核层序版本和选中对象」
 *    渲染任务带「结构代数 + 文档版本 + 层级签名」；完成时任何一项不匹配即丢弃，
 *    晚到结果不可能覆盖新设置。选中对象失效时同样丢弃。
 *
 * 8. 「距离改变 / 关闭 / 换工程，未完成渲染不得盖当前设置」
 *    setSettings / setDocument 会递增结构代数并清空待执行任务；
 *    在途任务完成时因代数过期被丢弃。
 *
 * 9. 「确认旧姿态撤出」
 *    计划阶段会把不属于当前网格或层级签名的缓存条目撤出并计数，
 *    日志明确记录撤出了多少张旧姿态。
 */

import { sampleDocument } from './animation';
import { computeViews } from './scene';
import type { Mat3 } from './math2d';
import type { ObjectView, SceneDocument, SceneObject } from './types';

export type OnionMode = 'prefetch' | 'proximity';
export type OnionSide = 'before' | 'after';
export type OnionRefState = 'ready' | 'pending' | 'identical';

/** 单侧最多参考张数 */
export const ONION_MAX_DISTANCE = 12;
/** 邻近按需模式单次计划最多提交的渲染任务 */
export const ONION_PROXIMITY_BUDGET = 4;
/** 整段预取最多生成的参考图数（防止极小时距生成海量图） */
export const ONION_PREFETCH_LIMIT = 120;
/** UI 逐张绘制参考的模拟耗时（毫秒） */
export const ONION_DEFAULT_RENDER_DELAY = 120;
/** 世界矩阵比较容差 */
const MAT_EPS = 1e-6;

export interface OnionSettings {
  enabled: boolean;
  /** 前后各几帧（整数帧距） */
  distance: number;
  /** 帧网格间距（秒）。网格帧率 = 1 / stepSeconds */
  stepSeconds: number;
  mode: OnionMode;
  beforeTint: string;
  afterTint: string;
  /** 参考整体透明度（仅绘制阶段） */
  opacity: number;
  /** 拖动时把当前选中角色吸附到参考姿态 */
  snap: boolean;
  /** 角色静止时隐藏参考 */
  hideWhenIdle: boolean;
  /** 正式播放是否也显示参考（默认否：播放输出无参考） */
  showDuringPlayback: boolean;
}

export const DEFAULT_ONION_SETTINGS: OnionSettings = {
  enabled: false,
  distance: 3,
  stepSeconds: 0.2,
  mode: 'proximity',
  beforeTint: '#e05d5d',
  afterTint: '#2f9cf6',
  opacity: 0.35,
  snap: true,
  hideWhenIdle: false,
  showDuringPlayback: false,
};

export function clampOnionSettings(s: OnionSettings): OnionSettings {
  const num = (v: unknown, fallback: number): number =>
    typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  const str = (v: unknown, fallback: string): string =>
    typeof v === 'string' && v.length > 0 ? v : fallback;
  return {
    enabled: Boolean(s.enabled),
    distance: Math.min(ONION_MAX_DISTANCE, Math.max(0, Math.round(num(s.distance, 3)))),
    stepSeconds: Math.min(2, Math.max(0.05, num(s.stepSeconds, 0.2))),
    mode: s.mode === 'prefetch' ? 'prefetch' : 'proximity',
    beforeTint: str(s.beforeTint, DEFAULT_ONION_SETTINGS.beforeTint),
    afterTint: str(s.afterTint, DEFAULT_ONION_SETTINGS.afterTint),
    opacity: Math.min(1, Math.max(0.05, num(s.opacity, 0.35))),
    snap: Boolean(s.snap),
    hideWhenIdle: Boolean(s.hideWhenIdle),
    showDuringPlayback: Boolean(s.showDuringPlayback),
  };
}

/** 网格帧率（帧/秒），面板展示用 */
export function gridFps(s: OnionSettings): number {
  return 1 / s.stepSeconds;
}

function keyTime(t: number): string {
  return t.toFixed(6);
}

/** 网格上的时间 */
export function gridTime(index: number, s: OnionSettings): number {
  return index * s.stepSeconds;
}

/** 距离 t 最近的网格索引 */
export function nearestGridIndex(t: number, s: OnionSettings): number {
  return Math.round(t / s.stepSeconds);
}

/** 把时间对齐到网格（用于显示与吸附） */
export function snapToGrid(t: number, s: OnionSettings): number {
  return gridTime(nearestGridIndex(t, s), s);
}

export interface OnionSlot {
  side: OnionSide;
  frameDistance: number;
  time: number;
}

/**
 * 由给定时刻生成参考槽位（纯函数，供 UI 预览与测试核对）。
 * 以锚点网格为中心、按整数帧距向两侧展开，近处优先。
 */
export function planOnionSlotsLike(current: number, s: OnionSettings): OnionSlot[] {
  const anchorIdx = nearestGridIndex(current, s);
  const slots: OnionSlot[] = [];
  for (let d = 1; d <= s.distance; d++) {
    slots.push({ side: 'before', frameDistance: d, time: gridTime(anchorIdx - d, s) });
    slots.push({ side: 'after', frameDistance: d, time: gridTime(anchorIdx + d, s) });
  }
  return slots;
}

/** 角色对象集合：非背景、非隐藏；按当前 order 排序（值小的先画） */
export function characterLayerIds(doc: SceneDocument): string[] {
  return Object.values(doc.objects)
    .filter((o) => !o.isBackground && !o.hidden)
    .sort((a, b) => a.order - b.order)
    .map((o) => o.id);
}

/** 层级签名：父级、隐藏、order 任意变化都会改变签名，使旧参考失效 */
export function layerSignature(doc: SceneDocument, ids: string[]): string {
  return ids
    .map((id) => {
      const o = doc.objects[id];
      if (!o) return `${id}:?`;
      return `${id}:${o.parentId ?? 'root'}:${o.order}:${o.hidden ? 'h' : 'v'}`;
    })
    .join('|');
}

/** 角色祖先链（根→自身） */
export function characterChain(doc: SceneDocument, id: string | null): string[] {
  if (!id) return [];
  const chain: string[] = [];
  const seen = new Set<string>();
  let cur: string | null = id;
  while (cur && !seen.has(cur)) {
    const o: SceneObject | undefined = doc.objects[cur];
    if (!o) break;
    seen.add(cur);
    chain.push(cur);
    cur = o.parentId;
  }
  return chain.reverse();
}

export function approxMatrixEqual(a: Mat3 | undefined, b: Mat3 | undefined): boolean {
  if (!a || !b) return false;
  for (let i = 0; i < 6; i++) {
    if (Math.abs(a[i] - b[i]) > MAT_EPS) return false;
  }
  return true;
}

export interface OnionLayer {
  id: string;
  world: Mat3;
}

export interface OnionRef {
  side: OnionSide;
  /** 整数帧距（相对当前锚点网格） */
  frameDistance: number;
  /** 精确时刻（秒），标注在画布与面板上 */
  time: number;
  state: OnionRefState;
  /** 该时刻角色层的世界矩阵（仅 ready 时有值，按当前层级顺序） */
  layers: OnionLayer[];
  note?: string;
}

export interface OnionOmission {
  side: OnionSide;
  frameDistance: number;
  time: number;
  reason: string;
}

export interface OnionStats {
  /** 实际生成过的不同参考图张数 */
  generated: number;
  /** 从缓存直接取用的次数 */
  picked: number;
  /** 等待未完成参考的次数（按帧次计） */
  waits: number;
  /** 局部重画次数（邻近按需 / 小范围补绘） */
  partialRedraws: number;
  /** 整段重建次数（整段预取下文档变更） */
  fullRebuilds: number;
  /** 累计重画的参考帧次 */
  redrawnFrames: number;
  /** 累计重画的角色层数（范围） */
  redrawnLayers: number;
  /** 撤出的旧姿态缓存张数 */
  evicted: number;
  /** 作废的晚到/过期渲染任务数 */
  discarded: number;
  /** 当前缓存张数 */
  cached: number;
}

export interface OnionLogEntry {
  seq: number;
  at: number;
  kind:
    | 'plan'
    | 'render'
    | 'pick'
    | 'wait'
    | 'evict'
    | 'discard'
    | 'settings'
    | 'project'
    | 'guard';
  message: string;
}

export interface OnionPlan {
  /** 结构代数：设置/选择/文档变更都会递增 */
  gen: number;
  anchorTime: number;
  spacing: number;
  mode: OnionMode;
  /** 可见参考（由近到远），包含待绘/同姿态状态 */
  refs: OnionRef[];
  /** 越出片段被省略的槽位与原因 */
  omitted: OnionOmission[];
  /** 已缓存但当前不在显示范围内的参考张数（整段预取用） */
  offscreenReady: number;
  pendingJobs: number;
  suppressed: boolean;
  note?: string;
  stats: OnionStats;
}

export interface OnionJob {
  gen: number;
  docId: string;
  docVersion: number;
  signature: string;
  time: number;
  side: OnionSide;
  frameDistance: number;
  /** 任务生成时的选中对象（用于晚到核验） */
  selectedId: string | null;
}

export interface OnionPlanInput {
  doc: SceneDocument;
  /** 当前画布展示的文档（编辑态时与 doc 相同；拖动时间轴时是采样副本） */
  displayDoc: SceneDocument;
  displayViews: Record<string, ObjectView>;
  time: number;
  selectedId: string | null;
  /** 手势进行中：暂用上一次参考，松手后按新版本重建 */
  busy: boolean;
  idle: boolean;
  /** 正式播放中：默认不生成也不显示参考（播放输出无参考） */
  playing?: boolean;
}

interface CacheEntry {
  time: number;
  side: OnionSide;
  frameDistance: number;
  docVersion: number;
  signature: string;
  selectedId: string | null;
  layers: OnionLayer[];
}

const STATE_LABEL: Record<OnionRefState, string> = {
  ready: '已绘',
  pending: '待绘',
  identical: '同姿态',
};

export function refStateLabel(state: OnionRefState): string {
  return STATE_LABEL[state];
}

interface LastInputKey {
  key: string;
  plan: OnionPlan;
}

export class OnionController {
  private settings: OnionSettings;
  private gen = 0;
  private docId: string | null = null;
  private docVersion = -1;
  private signature = '';
  private selectedId: string | null = null;
  private anchorKey: string | null = null;
  private busy = false;
  private cache = new Map<string, CacheEntry>();
  private queued = new Map<string, OnionJob>();
  private lastInput: LastInputKey | null = null;
  private stats: OnionStats = emptyStats();
  private log: OnionLogEntry[] = [];
  private seq = 0;
  private now: () => number;
  private suppressed = false;
  private disposed = false;

  constructor(options?: { settings?: Partial<OnionSettings>; now?: () => number }) {
    this.settings = clampOnionSettings({ ...DEFAULT_ONION_SETTINGS, ...options?.settings });
    this.now = options?.now ?? (() => 0);
  }

  getSettings(): OnionSettings {
    return { ...this.settings };
  }

  getGen(): number {
    return this.gen;
  }

  getStats(): OnionStats {
    return { ...this.stats, cached: this.cache.size };
  }

  getLog(): OnionLogEntry[] {
    return [...this.log];
  }

  getPendingJobCount(): number {
    return this.queued.size;
  }

  /** 设置变更：结构字段变化时递增代数并清空在途任务，旧渲染完成即作废 */
  setSettings(patch: Partial<OnionSettings>): OnionSettings {
    const prev = this.settings;
    const next = clampOnionSettings({ ...prev, ...patch });
    this.settings = next;
    const structural =
      prev.enabled !== next.enabled ||
      prev.distance !== next.distance ||
      prev.stepSeconds !== next.stepSeconds ||
      prev.mode !== next.mode ||
      prev.snap !== next.snap ||
      prev.hideWhenIdle !== next.hideWhenIdle ||
      prev.showDuringPlayback !== next.showDuringPlayback;
    if (structural) {
      this.gen += 1;
      this.invalidateInFlight(
        `参考设置变更（距离 ${prev.distance}→${next.distance}，间距 ${prev.stepSeconds}→${next.stepSeconds}，模式 ${prev.mode}→${next.mode}）`,
      );
      this.lastInput = null;
      this.anchorKey = null;
      if (!next.enabled) {
        this.logEvent('settings', '洋葱皮已关闭：立即停止显示与生成');
      } else {
        this.logEvent('settings', '参考设置已更新：未完成的旧渲染不会覆盖当前设置');
      }
    }
    return { ...next };
  }

  /**
   * 换工程：docId 变化时清空全部缓存与统计。
   * 返回是否发生了工程切换。
   */
  setDocument(docId: string): boolean {
    if (this.docId === docId) return false;
    this.docId = docId;
    this.cache.clear();
    this.queued.clear();
    this.lastInput = null;
    this.anchorKey = null;
    this.signature = '';
    this.docVersion = -1;
    this.gen += 1;
    this.logEvent('project', `切换到工程 ${docId}：旧参考缓存整体作废`);
    return true;
  }

  /**
   * 计算参考计划（同步、幂等）。
   * 相同输入签名重复调用直接复用上次结果，不重复入队或重复计数。
   */
  plan(input: OnionPlanInput): OnionPlan {
    this.setDocument(input.doc.docId);
    // 换工程后单选/层选可能仍指向旧工程对象：先按「本工程内是否存在」校正选中上下文，
    // 避免用旧选中对象去核对新工程的层级（参考不能抢当前角色）。
    if (input.selectedId && !input.doc.objects[input.selectedId]) {
      this.selectedId = null;
      this.signature = '';
    }
    const sig = this.computeSignature(input);

    if (!this.settings.enabled) {
      this.lastInput = null;
      this.anchorKey = null;
      this.suppressed = false;
      this.queued.clear();
      return this.buildEmptyPlan(input);
    }
    if (!input.selectedId || !input.doc.objects[input.selectedId]) {
      this.lastInput = null;
      this.anchorKey = null;
      return this.buildEmptyPlan(input, '未选中角色对象，参考不生成');
    }
    const selectedObj = input.doc.objects[input.selectedId];
    if (selectedObj.isBackground) {
      this.lastInput = null;
      this.anchorKey = null;
      return this.buildEmptyPlan(input, '当前选中的是背景：参考只针对角色，不生成背景参考');
    }
    if (selectedObj.hidden) {
      this.lastInput = null;
      this.anchorKey = null;
      return this.buildEmptyPlan(input, '当前选中对象已隐藏：参考不针对隐藏层生成');
    }
    const characterIds = characterLayerIds(input.doc);
    if (characterIds.length === 0) {
      return this.buildEmptyPlan(input, '场景中没有可参考的角色图层');
    }

    // 同一输入复用，避免每个渲染循环重复规划/重复计数
    if (this.lastInput && this.lastInput.key === sig) {
      return this.lastInput.plan;
    }

    const spacing = this.settings.stepSeconds;
    const maxIndex = Math.max(0, Math.floor(input.doc.duration / spacing + 1e-9));
    const anchorIdx = clamp(nearestGridIndex(input.time, this.settings), 0, maxIndex);
    const anchorTime = gridTime(anchorIdx, this.settings);
    const anchorChanged = this.anchorKey !== String(anchorIdx);
    this.anchorKey = String(anchorIdx);

    const signature = layerSignature(input.doc, characterIds);
    const versionChanged = input.doc.version !== this.docVersion;
    const signatureChanged = signature !== this.signature;
    const selectionChanged = input.selectedId !== this.selectedId;
    const wasBusy = this.busy;

    let deferred = false;
    if (input.busy) {
      // 手势进行中：沿用上一次参考，不随每帧编辑重建；松手后按新版本统一重建
      if (!wasBusy && (versionChanged || signatureChanged)) {
        this.logEvent('guard', '手势开始：暂用上一次参考，松手后按新版本重建');
      }
      deferred = versionChanged || signatureChanged;
      this.busy = true;
      this.selectedId = input.selectedId;
    } else {
      if (wasBusy && (versionChanged || signatureChanged)) {
        this.logEvent('plan', '手势结束：按最新版本重建参考');
      }
      if (versionChanged || signatureChanged || selectionChanged) {
        if (versionChanged) {
          const evicted = this.cache.size;
          this.cache.clear();
          if (evicted > 0) {
            this.stats.evicted += evicted;
            this.logEvent('evict', `文档已修订，撤出旧姿态参考 ${evicted} 张`);
          }
        }
        this.gen += 1;
        this.invalidateInFlight('文档/层级/选中对象变化，旧渲染代数作废');
      }
      this.signature = signature;
      this.docVersion = input.doc.version;
      this.selectedId = input.selectedId;
      this.busy = false;
    }
    const liveDocVersion = this.docVersion;
    const liveSignature = this.signature;

    // ---- 1) 撤出不再属于当前参考集合的旧姿态 ----
    // 邻近按需：只保留当前可见距离内的参考，范围外的旧姿态立即撤出；
    // 整段预取：保留片段内已预生成的图（这正是预取的意义），
    //           只撤出版本/层级签名不再匹配的过期结果。
    const visibleSlots = this.computeVisibleSlots(anchorIdx, maxIndex);
    const visibleKeys = new Set(visibleSlots.map((s) => keyTime(s.time)));
    let evictedStale = 0;
    // 手势进行中：不撤出任何缓存（沿用上一次参考，避免拖动中途参考闪空）
    for (const [key, entry] of input.busy ? [] : this.cache) {
      const outOfRange = this.settings.mode === 'proximity' && !visibleKeys.has(key);
      const staleVersion = entry.docVersion !== liveDocVersion;
      const staleSignature = entry.signature !== liveSignature;
      if (outOfRange || staleVersion || staleSignature) {
        this.cache.delete(key);
        evictedStale += 1;
      }
    }
    if (evictedStale > 0) {
      this.stats.evicted += evictedStale;
      this.logEvent(
        'evict',
        `撤出旧姿态 ${evictedStale} 张（不在当前网格 / 版本或层级已变），当前参考集合不含它们`,
      );
    }

    // ---- 2) 解析显示参考（ready / pending / identical） ----
    // 角色整体尚无任何关键帧时，求值结果只会是默认姿态；
    // 这不算可参考的「已画好」姿态，一律标待绘，绝不复制端点凑图。
    const hasAnyKeyframe = characterIds.some((id) => input.doc.objects[id].keyframes.length > 0);
    // 姿态比较基准：当前锚点网格时刻的真实采样结果。
    // （编辑态画布显示的是源局部值，未打关键帧的属性在采样时取默认值，
    //  因此不能用 displayViews 直接对拍，否则会把静止角色误判为「不同」。）
    const anchorSampleViews =
      Math.abs(input.time - anchorTime) < 1e-9 && input.displayDoc.version !== input.doc.version
        ? input.displayViews
        : computeViews(sampleDocument(input.doc, anchorTime));
    const refs: OnionRef[] = [];
    const omitted: OnionOmission[] = [];
    for (const slot of this.computeDisplaySlots(anchorIdx)) {
      const time = slot.time;
      if (time < -1e-9 || time > input.doc.duration + 1e-9) {
        omitted.push({
          ...slot,
          time,
          reason: `t=${time.toFixed(2)}s 越出片段 0…${input.doc.duration.toFixed(2)}s，已省略`,
        });
        continue;
      }
      const entry = this.cache.get(keyTime(time));
      if (entry) {
        refs.push(this.toRef(entry, anchorSampleViews));
        continue;
      }
      if (!hasAnyKeyframe) {
        refs.push({
          side: slot.side,
          frameDistance: slot.frameDistance,
          time,
          state: 'pending',
          layers: [],
          note: `待绘：t=${time.toFixed(2)}s 角色尚无关键帧`,
        });
        continue;
      }
      const sampled = sampleDocument(input.doc, time);
      const sampledViews = computeViews(sampled);
      const layers: OnionLayer[] = [];
      let allSame = true;
      for (const id of characterIds) {
        const world = sampledViews[id]?.world;
        if (!world) {
          allSame = false;
          continue;
        }
        if (!approxMatrixEqual(world, anchorSampleViews[id]?.world)) allSame = false;
        layers.push({ id, world: world.slice() as Mat3 });
      }
      if (allSame) {
        refs.push({
          side: slot.side,
          frameDistance: slot.frameDistance,
          time,
          state: 'identical',
          layers: [],
          note: `t=${time.toFixed(2)}s 与当前姿态相同，不重复绘制`,
        });
      } else {
        refs.push({
          side: slot.side,
          frameDistance: slot.frameDistance,
          time,
          state: 'pending',
          layers: [],
          note: `待绘：t=${time.toFixed(2)}s 尚未渲染`,
        });
      }
    }

    // ---- 3) 进入渲染队列（手势进行中 / 正式播放中不新开渲染） ----
    const queueSlots: OnionSlot[] = [];
    const playbackMuted = Boolean(input.playing) && !this.settings.showDuringPlayback;
    if (input.busy || playbackMuted) {
      // 手势中沿用已有结果，队列保持不变，松手后重新规划
    } else if (this.settings.mode === 'prefetch') {
      const limit = Math.min(maxIndex, ONION_PREFETCH_LIMIT - 1);
      for (let idx = 0; idx <= limit; idx++) {
        // 当前帧本身就是「当前」，不生成参考图
        if (idx === anchorIdx) continue;
        queueSlots.push({
          side: idx < anchorIdx ? 'before' : 'after',
          frameDistance: Math.abs(idx - anchorIdx),
          time: gridTime(idx, this.settings),
        });
      }
      if (maxIndex > limit) {
        this.logEvent(
          'plan',
          `整段预取按上限 ${ONION_PREFETCH_LIMIT} 张截断：t>${gridTime(limit, this.settings).toFixed(2)}s 不预生成`,
        );
      }
    } else {
      for (const slot of visibleSlots) queueSlots.push(slot);
    }

    // 记录本轮之前已有的在途任务数：渲染逐张推进时会反复规划，
    // 只有「从无到有」的那一次才算一次局部重画 / 整段重建，避免计数被逐张渲染放大。
    const queuedBefore = this.queued.size;
    let newlyQueued = 0;
    let skippedIdentical = 0;
    for (const slot of queueSlots) {
      if (!hasAnyKeyframe) break;
      if (this.cache.has(keyTime(slot.time))) continue;
      if (this.queued.has(keyTime(slot.time))) continue;
      // 与当前姿态完全相同（相邻帧未动）：不生成重复图，直接跳过
      const sampled = sampleDocument(input.doc, slot.time);
      const sampledViews = computeViews(sampled);
      const sameAsCurrent = characterIds.every((id) =>
        approxMatrixEqual(sampledViews[id]?.world, anchorSampleViews[id]?.world),
      );
      if (sameAsCurrent) {
        skippedIdentical += 1;
        continue;
      }
      this.queued.set(keyTime(slot.time), {
        gen: this.gen,
        docId: input.doc.docId,
        docVersion: liveDocVersion,
        signature: liveSignature,
        time: slot.time,
        side: slot.side,
        frameDistance: Math.abs(nearestGridIndex(slot.time, this.settings) - anchorIdx),
        selectedId: input.selectedId,
      });
      newlyQueued += 1;
    }
    if (skippedIdentical > 0) {
      this.logEvent('plan', `跳过 ${skippedIdentical} 个与当前姿态相同的相邻时刻（不生成重复参考）`);
    }

    // 预算：邻近按需模式只保留距锚点最近的一批任务
    if (this.settings.mode === 'proximity') {
      const jobs = [...this.queued.values()].sort(
        (a, b) => Math.abs(a.time - anchorTime) - Math.abs(b.time - anchorTime),
      );
      if (jobs.length > ONION_PROXIMITY_BUDGET) {
        const keep = new Set(jobs.slice(0, ONION_PROXIMITY_BUDGET).map((j) => keyTime(j.time)));
        for (const k of [...this.queued.keys()]) if (!keep.has(k)) this.queued.delete(k);
      }
      if (newlyQueued > 0 && queuedBefore === 0) {
        this.stats.partialRedraws += 1;
        this.logEvent(
          'plan',
          `邻近按需：本轮只渲染锚点 t=${anchorTime.toFixed(2)}s 附近 ${this.queued.size} 张，未查看时刻不生成`,
        );
      }
    } else if (newlyQueued > 0) {
      if (queuedBefore === 0) {
        this.stats.fullRebuilds += 1;
        this.logEvent(
          'plan',
          `整段预取：网格共 ${maxIndex + 1} 帧，本次提交 ${newlyQueued} 张（含未查看时刻，拖动可直接取用）`,
        );
      }
    }

    // ---- 4) 等待与直取统计（仅在锚点变化时记一次） ----
    const visiblePending = refs.filter((r) => r.state === 'pending').length;
    const visibleReady = refs.filter((r) => r.state === 'ready').length;
    if (anchorChanged) {
      if (visibleReady > 0) {
        this.stats.picked += visibleReady;
        this.logEvent('pick', `锚点 t=${anchorTime.toFixed(2)}s 直接从缓存取用 ${visibleReady} 张`);
      }
      if (visiblePending > 0) {
        this.stats.waits += visiblePending;
        this.logEvent('wait', `锚点 t=${anchorTime.toFixed(2)}s 等待 ${visiblePending} 张参考渲染`);
      }
    }

    this.suppressed = this.settings.hideWhenIdle && input.idle;
    const plan: OnionPlan = {
      gen: this.gen,
      anchorTime,
      spacing,
      mode: this.settings.mode,
      refs: this.suppressed ? [] : refs,
      omitted,
      offscreenReady: this.cache.size,
      pendingJobs: this.queued.size,
      suppressed: this.suppressed,
      note: deferred ? '拖动中：参考暂为手势前版本，松手后按新版本重建' : undefined,
      stats: this.getStats(),
    };
    this.lastInput = { key: sig, plan };
    return plan;
  }

  /**
   * 取出并执行一个渲染任务。
   * 返回 true 表示生成了一张新参考。
   */
  runNextJob(doc: SceneDocument | null): boolean {
    const job = this.nextJob();
    if (!job) return false;
    return this.runJob(job, doc);
  }

  /** 取出任务（测试可手动安排晚到） */
  nextJob(): OnionJob | null {
    for (const [key, job] of this.queued) {
      this.queued.delete(key);
      return job;
    }
    return null;
  }

  /**
   * 执行渲染任务：真实采样该时刻的文档（层级 + 关键帧插值 + 世界矩阵），
   * 完成后核验代数/版本/层级签名/选中对象，任一不符即丢弃。
   */
  runJob(job: OnionJob, doc: SceneDocument | null): boolean {
    if (this.disposed) return false;
    const guard = this.validateJob(job, doc);
    if (!guard.ok) {
      this.stats.discarded += 1;
      this.logEvent('discard', `丢弃渲染 t=${job.time.toFixed(2)}s：${guard.reason}`);
      return false;
    }
    const live = doc as SceneDocument;
    const sampled = sampleDocument(live, job.time);
    const sampledViews = computeViews(sampled);
    const ids = characterLayerIds(live);
    const layers: OnionLayer[] = [];
    for (const id of ids) {
      const view = sampledViews[id];
      if (view) layers.push({ id, world: view.world.slice() as Mat3 });
    }
    this.cache.set(keyTime(job.time), {
      time: job.time,
      side: job.side,
      frameDistance: job.frameDistance,
      docVersion: live.version,
      signature: this.signature,
      selectedId: job.selectedId,
      layers,
    });
    this.stats.generated += 1;
    this.stats.redrawnFrames += 1;
    this.stats.redrawnLayers += layers.length;
    this.logEvent(
      'render',
      `生成参考 t=${job.time.toFixed(2)}s（${job.side === 'before' ? '前' : '后'} ${job.frameDistance} 帧，${layers.length} 个角色层）`,
    );
    this.lastInput = null;
    return true;
  }

  /** 检查一个任务是否仍可提交（供测试与调度器） */
  validateJob(job: OnionJob, doc: SceneDocument | null): { ok: boolean; reason: string } {
    if (job.gen !== this.gen) return { ok: false, reason: `代数过期（任务 ${job.gen} ≠ 当前 ${this.gen}）` };
    if (!doc) return { ok: false, reason: '当前工程不可用' };
    if (doc.docId !== job.docId) return { ok: false, reason: '工程已切换' };
    if (doc.version !== job.docVersion) return { ok: false, reason: '文档版本已变化（后台晚到）' };
    if (this.docId !== job.docId) return { ok: false, reason: '工程上下文不一致' };
    const currentSig = layerSignature(doc, characterLayerIds(doc));
    if (currentSig !== job.signature) return { ok: false, reason: '层级顺序/隐藏状态已变化' };
    if (!this.selectedId || !doc.objects[this.selectedId]) {
      return { ok: false, reason: '当前选中对象已失效' };
    }
    return { ok: true, reason: '' };
  }

  /** 当前缓存里某个时刻的参考（测试/吸附用） */
  getCachedRef(time: number): OnionRef | null {
    const entry = this.cache.get(keyTime(time));
    if (!entry) return null;
    return {
      side: entry.side,
      frameDistance: entry.frameDistance,
      time: entry.time,
      state: 'ready',
      layers: entry.layers,
    };
  }

  /** 当前缓存中的参考条数（测试/统计用） */
  getCachedTimes(): number[] {
    return [...this.cache.keys()].map((k) => Number(k)).sort((a, b) => a - b);
  }

  /** 清空统计（不清缓存） */
  resetStats(): void {
    this.stats = emptyStats();
    this.logEvent('settings', '操作记录统计已清零（缓存保留）');
  }

  /** 组件卸载/离开工程：丢弃在途任务与缓存，后续任何写入都会被拒绝 */
  dispose(): void {
    this.disposed = true;
    this.queued.clear();
    this.cache.clear();
    this.lastInput = null;
  }

  /**
   * 中止在途任务但保持可用（用于 StrictMode 的 effect 重挂、暂停场景）：
   * 代递增让旧渲染完成后被丢弃，队列清空，缓存保留。
   */
  abortInFlight(reason = '中止在途参考渲染'): void {
    this.gen += 1;
    this.queued.clear();
    this.lastInput = null;
    this.logEvent('guard', `${reason}：旧渲染完成后会被丢弃`);
  }

  /** 按当前设置过滤参考：关闭/静止隐藏/播放时返回空 */
  effectiveRefs(plan: OnionPlan, playing: boolean): OnionRef[] {
    if (!this.settings.enabled) return [];
    if (plan.suppressed) return [];
    if (playing && !this.settings.showDuringPlayback) return [];
    return plan.refs.filter((r) => r.state === 'ready');
  }

  /** 参考是否正在显示（决定截图横幅与画布标注） */
  isVisible(plan: OnionPlan, playing: boolean): boolean {
    return this.settings.enabled && !plan.suppressed && !(playing && !this.settings.showDuringPlayback) && plan.refs.some((r) => r.state === 'ready');
  }

  getTint(side: OnionSide): string {
    return side === 'before' ? this.settings.beforeTint : this.settings.afterTint;
  }

  getOpacity(): number {
    return this.settings.opacity;
  }

  // ---------- 内部 ----------

  private computeSignature(input: OnionPlanInput): string {
    const s = this.settings;
    return [
      s.enabled ? 1 : 0,
      s.distance,
      s.stepSeconds,
      s.mode,
      s.snap ? 1 : 0,
      s.hideWhenIdle ? 1 : 0,
      s.showDuringPlayback ? 1 : 0,
      input.doc.docId,
      input.doc.version,
      input.selectedId ?? '-',
      input.time.toFixed(4),
      input.busy ? 'b' : '-',
      input.idle ? 'i' : '-',
      input.displayDoc.version,
      // 渲染完成会改变缓存内容：把渲染计数器与调度计数纳入签名，
      // 保证参考图生成后下一次 plan 会刷新显示（否则将永远显示待绘）。
      this.stats.generated,
      this.stats.picked,
      this.stats.waits,
      this.queued.size,
    ].join(';');
  }

  private buildEmptyPlan(input: OnionPlanInput, note?: string): OnionPlan {
    return {
      gen: this.gen,
      anchorTime: snapToGrid(input.time, this.settings),
      spacing: this.settings.stepSeconds,
      mode: this.settings.mode,
      refs: [],
      omitted: [],
      offscreenReady: this.cache.size,
      pendingJobs: this.queued.size,
      suppressed: false,
      note,
      stats: this.getStats(),
    };
  }

  private computeDisplaySlots(anchorIdx: number): OnionSlot[] {
    const slots: OnionSlot[] = [];
    for (let d = 1; d <= this.settings.distance; d++) {
      slots.push({ side: 'before', frameDistance: d, time: gridTime(anchorIdx - d, this.settings) });
      slots.push({ side: 'after', frameDistance: d, time: gridTime(anchorIdx + d, this.settings) });
    }
    return slots;
  }

  private computeVisibleSlots(anchorIdx: number, maxIndex: number): OnionSlot[] {
    const slots: OnionSlot[] = [];
    for (let d = 1; d <= this.settings.distance; d++) {
      const beforeIdx = anchorIdx - d;
      const afterIdx = anchorIdx + d;
      if (beforeIdx >= 0 && beforeIdx <= maxIndex) {
        slots.push({ side: 'before', frameDistance: d, time: gridTime(beforeIdx, this.settings) });
      }
      if (afterIdx >= 0 && afterIdx <= maxIndex) {
        slots.push({ side: 'after', frameDistance: d, time: gridTime(afterIdx, this.settings) });
      }
    }
    return slots;
  }

  private toRef(entry: CacheEntry, anchorViews: Record<string, ObjectView>): OnionRef {
    const identical =
      entry.layers.length > 0 &&
      entry.layers.every((l) => approxMatrixEqual(l.world, anchorViews[l.id]?.world));
    return {
      side: entry.side,
      frameDistance: entry.frameDistance,
      time: entry.time,
      state: identical ? 'identical' : 'ready',
      layers: identical ? [] : entry.layers,
      note: identical ? `t=${entry.time.toFixed(2)}s 与当前姿态相同，不重复绘制` : undefined,
    };
  }

  private invalidateInFlight(reason: string): void {
    if (this.queued.size > 0) {
      this.stats.discarded += this.queued.size;
      this.logEvent('guard', `${reason}：作废 ${this.queued.size} 个在途渲染任务`);
    }
    this.queued.clear();
  }

  private logEvent(kind: OnionLogEntry['kind'], message: string): void {
    this.seq += 1;
    this.log.push({ seq: this.seq, at: this.now(), kind, message });
    if (this.log.length > 160) this.log.splice(0, this.log.length - 160);
  }
}

function emptyStats(): OnionStats {
  return {
    generated: 0,
    picked: 0,
    waits: 0,
    partialRedraws: 0,
    fullRebuilds: 0,
    redrawnFrames: 0,
    redrawnLayers: 0,
    evicted: 0,
    discarded: 0,
    cached: 0,
  };
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

/** 截图横幅文案：含参考时必须明确标注 */
export function screenshotBanner(hasReference: boolean, time: number): string {
  if (hasReference) {
    return `工作截图：含洋葱皮参考（当前帧 t=${time.toFixed(2)}s）`;
  }
  return `正式输出：无洋葱皮参考（t=${time.toFixed(2)}s）`;
}
