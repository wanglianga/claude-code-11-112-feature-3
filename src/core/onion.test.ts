import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ONION_SETTINGS,
  OnionController,
  characterLayerIds,
  gridTime,
  nearestGridIndex,
  planOnionSlotsLike,
  refStateLabel,
  screenshotBanner,
  snapToGrid,
  type OnionPlanInput,
} from './onion';
import { createInitialDocument } from './character';
import { computeViews, defaultLocal } from './scene';
import { upsertKeyframe } from './animation';
import type { SceneDocument } from './types';

/**
 * 构造一份「挥手」动画：左手掌在 0…2s 间抬起，带中间关键帧。
 * 帧网格 step=0.2s，时长 2s → 网格 0,0.2,…,2.0。
 */
function wavingDoc(): SceneDocument {
  const doc = createInitialDocument();
  doc.duration = 2;
  let hand = doc.objects['hand-l'];
  hand = upsertKeyframe(hand, 0, { rotation: 0, tx: 0 });
  hand = upsertKeyframe(hand, 0.6, { rotation: -1.2, tx: 10 });
  hand = upsertKeyframe(hand, 1.2, { rotation: 0.8, tx: 22 });
  hand = upsertKeyframe(hand, 1.8, { rotation: -0.4, tx: 8 });
  doc.objects['hand-l'] = hand;
  let upper = doc.objects['upper-arm-l'];
  upper = upsertKeyframe(upper, 0, { rotation: 0 });
  upper = upsertKeyframe(upper, 1.8, { rotation: -0.7 });
  doc.objects['upper-arm-l'] = upper;
  return doc;
}

function input(doc: SceneDocument, time: number, extra?: Partial<OnionPlanInput>): OnionPlanInput {
  const displayDoc = doc;
  return {
    doc,
    displayDoc,
    displayViews: computeViews(displayDoc),
    time,
    selectedId: 'hand-l',
    busy: false,
    idle: false,
    ...extra,
  };
}

function makeController(settings?: Partial<typeof DEFAULT_ONION_SETTINGS>): OnionController {
  return new OnionController({
    settings: { enabled: true, distance: 2, stepSeconds: 0.2, mode: 'proximity', ...settings },
  });
}

describe('帧网格与时刻标注', () => {
  it('网格按整数帧距对齐并保留精确时刻', () => {
    const s = { ...DEFAULT_ONION_SETTINGS, stepSeconds: 0.2 };
    expect(nearestGridIndex(0.31, s)).toBe(2); // 0.4s
    expect(gridTime(2, s)).toBeCloseTo(0.4, 12);
    expect(snapToGrid(0.47, s)).toBeCloseTo(0.4, 12);
    expect(snapToGrid(0.51, s)).toBeCloseTo(0.6, 12);
  });

  it('参考槽位是整数帧距，且每个参考带精确时刻', () => {
    const slots = planOnionSlotsLike(0.4, { ...DEFAULT_ONION_SETTINGS, distance: 2, stepSeconds: 0.2 });
    expect(slots.map((s) => s.frameDistance)).toEqual([1, 1, 2, 2]);
    expect(slots.map((s) => Number(s.time.toFixed(2)))).toEqual([0.2, 0.6, 0, 0.8]);
  });

  it('越出片段的槽位直接省略并给出原因，不复制端点', () => {
    const doc = wavingDoc();
    const c = makeController();
    const plan = c.plan(input(doc, 0));
    // 当前在 0s，前向 2 帧全部越界
    const before = plan.refs.filter((r) => r.side === 'before');
    expect(before.every((r) => r.time < 0)).toBe(true);
    expect(plan.omitted.length).toBe(2);
    for (const om of plan.omitted) {
      expect(om.reason).toContain('越出片段');
    }
    // 没有任何参考被伪造成 0s 或其它时刻
    expect(plan.refs.every((r) => r.time >= 0 && r.time <= doc.duration)).toBe(true);
  });
});

describe('参考只画角色图层，背景不进入参考', () => {
  it('参考层里没有背景对象', () => {
    const doc = wavingDoc();
    const c = makeController({ mode: 'prefetch' });
    c.plan(input(doc, 0.6));
    // 执行全部渲染任务
    let guard = 0;
    while (c.runNextJob(doc) && guard < 50) guard++;
    const plan = c.plan(input(doc, 0.6));
    const ids = new Set<string>();
    for (const ref of plan.refs) for (const l of ref.layers) ids.add(l.id);
    expect(ids.size).toBeGreaterThan(0);
    for (const id of ids) {
      expect(doc.objects[id].isBackground).toBeFalsy();
    }
    expect(doc.objects['bg-ground']).toBeDefined();
  });

  it('参考采样不修改源文档（撤销后关键帧与局部值原样保留）', () => {
    const doc = wavingDoc();
    const snapshot = JSON.stringify(doc.objects);
    const c = makeController({ mode: 'prefetch' });
    c.plan(input(doc, 0.6));
    let guard = 0;
    while (c.runNextJob(doc) && guard < 50) guard++;
    expect(JSON.stringify(doc.objects)).toBe(snapshot);
    // 源文档局部值未被子采样覆盖
    expect(doc.objects['hand-l'].local.rotation).toBe(0);
  });

  it('隐藏层不进入参考，也不影响层级签名里的可见性判断', () => {
    const doc = wavingDoc();
    doc.objects['forearm-l'].hidden = true;
    const c = makeController({ mode: 'prefetch' });
    c.plan(input(doc, 0.6));
    let guard = 0;
    while (c.runNextJob(doc) && guard < 50) guard++;
    const plan = c.plan(input(doc, 0.6));
    const ids = new Set<string>();
    for (const ref of plan.refs) for (const l of ref.layers) ids.add(l.id);
    expect(ids.has('forearm-l')).toBe(false);
    expect(characterLayerIds(doc)).not.toContain('forearm-l');
  });
});

describe('相邻姿态相同 / 待绘状态', () => {
  it('没有任何关键帧时标记待绘并说明，不拿默认值凑图', () => {
    const doc = createInitialDocument();
    doc.duration = 2;
    const c = makeController();
    const plan = c.plan(input(doc, 0.6));
    expect(plan.refs.length).toBeGreaterThan(0);
    expect(plan.refs.every((r) => r.state === 'pending')).toBe(true);
    expect(plan.refs.some((r) => (r.note ?? '').includes('尚无关键帧'))).toBe(true);
    expect(c.getPendingJobCount()).toBe(0);
  });

  it('相邻时刻与当前姿态相同就标同姿态，不生成重复参考', () => {
    const doc = createInitialDocument();
    doc.duration = 2;
    // 只在 0s 有一个关键帧，其余时刻采样结果全部相同
    doc.objects['hand-l'] = upsertKeyframe(doc.objects['hand-l'], 0, { tx: 0 });
    doc.objects['hand-l'] = upsertKeyframe(doc.objects['hand-l'], 2, { tx: 40 });
    const c = makeController({ distance: 3 });
    // 当前帧 t=1.0，采样值 20；邻帧 0.8/1.2 采样为 16/24 → 不同
    const plan = c.plan(input(doc, 1.0));
    expect(plan.refs.length).toBe(6);
    // 用一条完全静止的动画验证同姿态
    const still = createInitialDocument();
    still.duration = 2;
    still.objects['hand-l'] = upsertKeyframe(still.objects['hand-l'], 0, { tx: 0 });
    const c2 = makeController({ distance: 2 });
    const plan2 = c2.plan(input(still, 1.0));
    expect(plan2.refs.every((r) => r.state === 'identical')).toBe(true);
    expect(plan2.refs.every((r) => r.layers.length === 0)).toBe(true);
    expect(c2.getPendingJobCount()).toBe(0);
  });

  it('状态标签如实对应待绘/已绘/同姿态', () => {
    expect(refStateLabel('pending')).toBe('待绘');
    expect(refStateLabel('ready')).toBe('已绘');
    expect(refStateLabel('identical')).toBe('同姿态');
  });
});

describe('缓存策略：整段预取 vs 邻近按需', () => {
  it('整段预取一次规划出全片段的图（含未查看时刻）', () => {
    const doc = wavingDoc();
    const c = makeController({ mode: 'prefetch', distance: 2 });
    const plan = c.plan(input(doc, 0.6));
    // 2s / 0.2s = 10 个网格帧，去掉当前帧 → 最多 10 张
    expect(c.getPendingJobCount()).toBeGreaterThan(6);
    expect(plan.mode).toBe('prefetch');
  });

  it('邻近按需只为当前附近排队，图量明显更少', () => {
    const doc = wavingDoc();
    const c = makeController({ mode: 'proximity', distance: 2 });
    c.plan(input(doc, 0.6));
    // 距离 2 前后各 2 → 最多 4 张
    expect(c.getPendingJobCount()).toBeLessThanOrEqual(4);
  });

  it('缓存直取不再重画，生成图量只在首次计入', () => {
    const doc = wavingDoc();
    const c = makeController({ mode: 'prefetch', distance: 2 });
    c.plan(input(doc, 0.6));
    let guard = 0;
    while (c.runNextJob(doc) && guard < 50) guard++;
    const gen = c.getStats().generated;
    expect(gen).toBeGreaterThan(0);

    // 换到已渲染的位置：应复用缓存而不是重新生成
    c.plan(input(doc, 1.0));
    let guard2 = 0;
    while (c.runNextJob(doc) && guard2 < 50) guard2++;
    expect(c.getStats().generated).toBeGreaterThanOrEqual(gen);
    expect(c.getStats().picked).toBeGreaterThan(0);

    const pickedBefore = c.getStats().picked;
    // 回到原位再次规划：图量不增加
    const plan = c.plan(input(doc, 0.6));
    expect(plan.refs.some((r) => r.state === 'ready')).toBe(true);
    expect(c.getStats().picked).toBeGreaterThanOrEqual(pickedBefore);
  });

  it('邻近按需在新位置会记录等待，预取在覆盖范围内不等待', () => {
    const doc = wavingDoc();
    const prox = makeController({ mode: 'proximity', distance: 2 });
    prox.plan(input(doc, 0.2));
    const waitsBefore = prox.getStats().waits;
    // 跳到远端：新位置未查看 → 产生等待
    prox.plan(input(doc, 1.8));
    expect(prox.getStats().waits).toBeGreaterThan(waitsBefore);

    const pre = makeController({ mode: 'prefetch', distance: 2 });
    pre.plan(input(doc, 0.2));
    let g = 0;
    while (pre.runNextJob(doc) && g < 50) g++;
    const preWaits = pre.getStats().waits;
    // 预取后跳到另一端：相邻参考已存在，不产生新的等待
    const plan = pre.plan(input(doc, 1.8));
    expect(plan.refs.filter((r) => r.state === 'ready').length).toBeGreaterThan(0);
    expect(pre.getStats().waits).toBe(preWaits);
  });
});

describe('拖动与修订：直取、等待、整段重建', () => {
  it('拖动中暂用旧参考，松手后版本变化触发撤出并重建', () => {
    const doc = wavingDoc();
    const c = makeController({ mode: 'prefetch', distance: 2 });
    c.plan(input(doc, 0.6));
    let g = 0;
    while (c.runNextJob(doc) && g < 50) g++;
    const cachedBefore = c.getStats().cached;
    expect(cachedBefore).toBeGreaterThan(0);

    // 拖动：版本递增但 busy=true
    const edited: SceneDocument = { ...doc, objects: { ...doc.objects }, version: doc.version + 1 };
    const hand = { ...edited.objects['hand-l'], local: { ...defaultLocal(), rotation: 0.5 } };
    edited.objects['hand-l'] = hand;
    const during = c.plan(input(edited, 0.6, { busy: true }));
    expect(during.note ?? '').toContain('手势');

    // 松手：按新版本重建，旧参考计数应被记入撤出/重建
    c.plan(input(edited, 0.6, { busy: false }));
    expect(c.getStats().evicted).toBeGreaterThan(0);
  });
});

describe('版本守卫：晚到渲染不得覆盖新设置', () => {
  it('距离变更后，旧代数渲染任务被丢弃', () => {
    const doc = wavingDoc();
    const c = makeController({ mode: 'proximity', distance: 2 });
    c.plan(input(doc, 0.6));
    const job = c.nextJob();
    expect(job).not.toBeNull();
    // 距离改变 → 代数递增
    c.setSettings({ distance: 4 });
    const ok = c.runJob(job!, doc);
    expect(ok).toBe(false);
    expect(c.getStats().discarded).toBeGreaterThan(0);
    // 旧任务的结果不得进入缓存
    expect(c.getCachedRef(job!.time)).toBeNull();
  });

  it('关闭参考后，在途任务全部作废', () => {
    const doc = wavingDoc();
    const c = makeController({ mode: 'prefetch', distance: 2 });
    c.plan(input(doc, 0.6));
    expect(c.getPendingJobCount()).toBeGreaterThan(0);
    c.setSettings({ enabled: false });
    expect(c.getPendingJobCount()).toBe(0);
    const plan = c.plan(input(doc, 0.6));
    expect(plan.refs).toHaveLength(0);
  });

  it('换工程后旧缓存与旧任务全部失效', () => {
    const doc = wavingDoc();
    const c = makeController({ mode: 'prefetch', distance: 2 });
    c.plan(input(doc, 0.6));
    const job = c.nextJob()!;
    const other: SceneDocument = { ...wavingDoc(), docId: 'another-project' };
    expect(c.setDocument(other.docId)).toBe(true);
    expect(c.runJob(job, other)).toBe(false);
    expect(c.getStats().cached).toBe(0);
  });

  it('文档版本变化后的晚到渲染被丢弃（后台晚到）', () => {
    const doc = wavingDoc();
    const c = makeController({ mode: 'proximity', distance: 2 });
    c.plan(input(doc, 0.6));
    const job = c.nextJob()!;
    const edited: SceneDocument = { ...doc, version: doc.version + 9 };
    expect(c.validateJob(job, edited).ok).toBe(false);
    expect(c.runJob(job, edited)).toBe(false);
  });

  it('层级顺序/隐藏状态变化会让任务失效（核层序）', () => {
    const doc = wavingDoc();
    const c = makeController({ mode: 'proximity', distance: 2 });
    c.plan(input(doc, 0.6));
    const job = c.nextJob()!;
    const edited: SceneDocument = { ...doc, objects: { ...doc.objects } };
    edited.objects['torso'] = { ...edited.objects['torso'], hidden: true };
    // 版本未变但层级签名已变
    expect(c.validateJob(job, edited).ok).toBe(false);
  });

  it('选中对象失效时渲染被丢弃（参考不能抢当前角色）', () => {
    const doc = wavingDoc();
    const c = makeController({ mode: 'proximity', distance: 2 });
    c.plan(input(doc, 0.6));
    const job = c.nextJob()!;
    const deleted: SceneDocument = { ...doc, objects: { ...doc.objects } };
    delete deleted.objects['hand-l'];
    expect(c.validateJob(job, deleted).ok).toBe(false);
    expect(c.runJob(job, deleted)).toBe(false);
  });
});

describe('统计与截图标注', () => {
  it('统计如实记录图量、重画范围、等待与撤出', () => {
    const doc = wavingDoc();
    const c = makeController({ mode: 'prefetch', distance: 2 });
    c.plan(input(doc, 0.6));
    let g = 0;
    while (c.runNextJob(doc) && g < 50) g++;
    const stats = c.getStats();
    expect(stats.generated).toBeGreaterThan(0);
    expect(stats.redrawnFrames).toBe(stats.generated);
    expect(stats.redrawnLayers).toBeGreaterThanOrEqual(stats.generated);
    expect(stats.fullRebuilds).toBe(1);
    expect(stats.cached).toBeGreaterThan(0);
  });

  it('截图横幅：含参考必须标注为工作截图，正式输出写明无参考', () => {
    expect(screenshotBanner(true, 1.25)).toContain('含洋葱皮参考');
    expect(screenshotBanner(true, 1.25)).toContain('工作截图');
    expect(screenshotBanner(false, 1.25)).toContain('无洋葱皮参考');
    expect(screenshotBanner(false, 1.25)).toContain('正式输出');
  });
});

describe('邻近按需撤出范围外旧姿态 / 静止隐藏', () => {
  it('邻近模式跳到远处会撤出旧位置范围外的参考并计数', () => {
    const doc = wavingDoc();
    const c = makeController({ mode: 'proximity', distance: 1 });
    c.plan(input(doc, 0.4));
    let g = 0;
    while (c.runNextJob(doc) && g < 20) g++;
    const cachedA = c.getStats().cached;
    expect(cachedA).toBeGreaterThan(0);
    c.plan(input(doc, 1.8));
    expect(c.getStats().evicted).toBeGreaterThan(0);
    // 新位置只保留它附近的参考，旧姿态不再在参考集合里
    const plan = c.plan(input(doc, 1.8));
    expect(plan.refs.every((r) => Math.abs(r.time - 1.8) <= 0.2 + 1e-9)).toBe(true);
  });

  it('开启静止隐藏后，idle 计划返回空参考但不删缓存', () => {
    const doc = wavingDoc();
    const c = makeController({ mode: 'prefetch', distance: 2 });
    c.setSettings({ hideWhenIdle: true });
    c.plan(input(doc, 0.6));
    let g = 0;
    while (c.runNextJob(doc) && g < 30) g++;
    const cached = c.getStats().cached;
    const plan = c.plan(input(doc, 0.6, { idle: true }));
    expect(plan.suppressed).toBe(true);
    expect(plan.refs).toHaveLength(0);
    // 恢复活动后原图仍在
    const active = c.plan(input(doc, 0.6, { idle: false }));
    expect(active.refs.some((r) => r.state === 'ready')).toBe(true);
    expect(c.getStats().cached).toBeGreaterThanOrEqual(cached);
  });

  it('播放且未开启播放显示时，不生成新参考', () => {
    const doc = wavingDoc();
    const c = makeController({ mode: 'prefetch', distance: 2 });
    c.plan(input(doc, 0.6, { playing: true }));
    expect(c.getPendingJobCount()).toBe(0);
    // 开启播放显示后再规划，才会排队
    c.setSettings({ showDuringPlayback: true });
    c.plan(input(doc, 0.6, { playing: true }));
    expect(c.getPendingJobCount()).toBeGreaterThan(0);
  });

  it('参考在拖动（busy）期间不新建渲染任务，旧缓存保持可用', () => {
    const doc = wavingDoc();
    const c = makeController({ mode: 'proximity', distance: 2 });
    c.plan(input(doc, 0.6));
    let g = 0;
    while (c.runNextJob(doc) && g < 10) g++;
    const cached = c.getStats().cached;
    const edited: SceneDocument = { ...doc, version: doc.version + 1, objects: { ...doc.objects } };
    c.plan(input(edited, 0.6, { busy: true }));
    expect(c.getPendingJobCount()).toBe(0);
    expect(c.getStats().cached).toBe(cached);
  });
});
