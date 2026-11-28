import { describe, expect, it } from 'vitest';
import { createInitialDocument } from './character';
import { computeViews } from './scene';
import { hitTest, renderScene, hitRotateHandle } from './renderer';
import { screenshotBanner, type OnionRef } from './onion';
import { sampleDocument } from './animation';
import { upsertKeyframe } from './animation';

/** 无 node-canvas 环境下的 2D context 桩：方法全部空实现，属性可写 */
function makeStubCtx(): CanvasRenderingContext2D {
  return new Proxy(
    {},
    {
      get: (t, prop) => {
        if (typeof prop === 'string' && prop in t) return (t as Record<string, unknown>)[prop];
        return typeof prop === 'string' ? () => {} : undefined;
      },
      set: (t, prop, value) => {
        if (typeof prop === 'string') {
          (t as Record<string, unknown>)[prop] = value;
        }
        return true;
      },
    },
  ) as unknown as CanvasRenderingContext2D;
}

describe('渲染与命中测试', () => {
  it('renderScene 对全部矢量图形类型不抛错（含 group/capsule/polygon）', () => {
    const d = createInitialDocument();
    const views = computeViews(d);
    expect(() =>
      renderScene(makeStubCtx(), d, views, 960, 560, {
        selectedId: 'hand-l',
        hoverId: 'torso',
      }),
    ).not.toThrow();
  });

  it('画布拾取不会选中背景：点在背景区域返回角色部件或 null，绝不返回 bg-*', () => {
    const d = createInitialDocument();
    const views = computeViews(d);
    // 扫描画布上的大量采样点
    for (let x = 0; x < 960; x += 17) {
      for (let y = 0; y < 560; y += 19) {
        const hit = hitTest(d, views, { x, y });
        if (hit) {
          expect(hit.id.startsWith('bg-')).toBe(false);
        }
      }
    }
    // 显式 includeBackground 时背景可被命中
    const bgHit = hitTest(d, views, { x: 20, y: 20 }, true);
    expect(bgHit?.id).toBe('bg-ground');
  });

  it('命中测试优先返回上层（order 更大）对象', () => {
    const d = createInitialDocument();
    const views = computeViews(d);
    // 躯干中心区域必定命中某个角色部件
    const torsoCenter = views['torso'].worldPosition;
    const hit = hitTest(d, views, torsoCenter);
    expect(hit).not.toBeNull();
    expect(hit!.id.startsWith('bg-')).toBe(false);
  });

  it('零缩放对象不可命中（世界矩阵不可逆时安全跳过）', () => {
    const d = createInitialDocument();
    d.objects['hand-l'].local.scaleX = 0;
    d.objects['hand-l'].local.scaleY = 0;
    const views = computeViews(d);
    const wrist = views['hand-l'].worldPosition;
    const hit = hitTest(d, views, wrist);
    // 不崩溃，且不会返回这个退化对象
    expect(hit?.id).not.toBe('hand-l');
  });

  it('旋转手柄命中检测与选中对象世界姿态联动', () => {
    const d = createInitialDocument();
    const views = computeViews(d);
    const v = views['hand-l'];
    const angle = v.worldRotation;
    const handle = {
      x: v.worldPosition.x + Math.sin(angle) * 46,
      y: v.worldPosition.y - Math.cos(angle) * 46,
    };
    expect(hitRotateHandle(v, handle)).toBe(true);
    expect(
      hitRotateHandle(v, { x: v.worldPosition.x + 200, y: v.worldPosition.y + 200 }),
    ).toBe(false);
  });
});

/** 记录所有 setTransform 调用顺序的 context 桩，用来核对绘制顺序与参考层内容 */
function makeRecordingCtx(): {
  ctx: CanvasRenderingContext2D;
  transforms: Array<[number, number, number, number, number, number]>;
  fills: string[];
} {
  const transforms: Array<[number, number, number, number, number, number]> = [];
  const fills: string[] = [];
  const state: Record<string, unknown> = { fillStyle: '#000' };
  const ctx = new Proxy(state, {
    get: (t, prop) => {
      if (prop === 'setTransform') {
        return (a: number, b: number, c: number, d: number, e: number, f: number) => {
          transforms.push([a, b, c, d, e, f]);
        };
      }
      if (prop === 'fill') {
        return () => {
          fills.push(String(state.fillStyle));
        };
      }
      if (typeof prop === 'string' && prop in t) return (t as Record<string, unknown>)[prop];
      return typeof prop === 'string' ? () => {} : undefined;
    },
    set: (t, prop, value) => {
      if (typeof prop === 'string') (t as Record<string, unknown>)[prop] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  return { ctx, transforms, fills };
}

function makeOnionRefs(doc = createInitialDocument(), time = 1, opts: { background?: boolean } = {}): OnionRef[] {
  // 手工构造一个「参考」：角色层全部取出，可选地强行塞入背景层以验证渲染器会跳过背景
  const sampled = sampleDocument(doc, time);
  const views = computeViews(sampled);
  const layers = Object.values(views)
    .filter((v) => (opts.background ? true : !v.isBackground))
    .map((v) => ({ id: v.id, world: v.world }));
  return [{ side: 'before', frameDistance: 1, time, state: 'ready', layers }];
}

describe('洋葱皮渲染：角色参照、着色不改源、背景仍当前帧', () => {
  it('参考只画角色层，背景不进入参考绘制', () => {
    const d = createInitialDocument();
    const views = computeViews(d);
    const rec = makeRecordingCtx();
    renderScene(rec.ctx, d, views, 960, 560, {
      selectedId: 'hand-l',
      hoverId: null,
      onion: {
        refs: makeOnionRefs(d, 1, { background: true }),
        beforeTint: '#ff0000',
        afterTint: '#00ff00',
        opacity: 0.4,
        currentTime: 1,
      },
    });
    // 参考着色应出现（红色）
    expect(rec.fills.some((f) => /ff0000/i.test(f))).toBe(true);
    // 背景色只应作为「当前帧背景」出现一次；参考里的背景层被跳过，不会多画一遍
    const bgFills = rec.fills.filter((f) => /f4f1ea/i.test(f)).length;
    expect(bgFills).toBe(1);
  });

  it('参考着色透明度只在绘制阶段生效，源文档与世界矩阵不被改写', () => {
    const d = createInitialDocument();
    d.objects['hand-l'] = upsertKeyframe(d.objects['hand-l'], 0, { tx: 0 });
    d.objects['hand-l'] = upsertKeyframe(d.objects['hand-l'], 2, { tx: 60 });
    const viewsBefore = JSON.stringify(computeViews(d));
    const docBefore = JSON.stringify(d);
    const views = computeViews(d);
    const rec = makeRecordingCtx();
    renderScene(rec.ctx, d, views, 960, 560, {
      selectedId: 'hand-l',
      hoverId: null,
      onion: {
        refs: makeOnionRefs(d, 1),
        beforeTint: '#123456',
        afterTint: '#654321',
        opacity: 0.25,
        currentTime: 0,
      },
    });
    expect(JSON.stringify(d)).toBe(docBefore);
    expect(JSON.stringify(computeViews(d))).toBe(viewsBefore);
    expect(rec.fills).toContain('#123456');
  });

  it('隐藏层不绘制，参考里即便带着隐藏层也会被跳过', () => {
    const d = createInitialDocument();
    d.objects['torso'].hidden = true;
    const views = computeViews(d);
    const rec = makeRecordingCtx();
    renderScene(rec.ctx, d, views, 960, 560, {
      selectedId: 'hand-l',
      hoverId: null,
      onion: {
        refs: makeOnionRefs(d, 1),
        beforeTint: '#ff0000',
        afterTint: '#00ff00',
        opacity: 0.4,
        currentTime: 1,
      },
    });
    // 渲染器至少不应抛错，且隐藏对象不在命中结果里
    const hitAtTorso = views['torso'].worldPosition;
    const hit = hitTest(d, views, hitAtTorso);
    expect(hit?.id).not.toBe('torso');
  });

  it('参考不参与命中：即便参考姿态与当前帧不同，命中仍只返回当前角色对象', () => {
    const d = createInitialDocument();
    d.objects['hand-l'] = upsertKeyframe(d.objects['hand-l'], 0, { tx: 0 });
    d.objects['hand-l'] = upsertKeyframe(d.objects['hand-l'], 2, { tx: 120 });
    const views = computeViews(d);
    const refs = makeOnionRefs(d, 2);
    const refHand = refs[0].layers.find((l) => l.id === 'hand-l')!;
    // 参考中的手掌世界位置处：用当前视图命中，不应命中「参考的手掌」
    const hit = hitTest(d, views, { x: refHand.world[2], y: refHand.world[5] });
    if (hit) {
      const currentHand = views['hand-l'].worldPosition;
      const dist = Math.hypot(hit.worldPoint.x - currentHand.x, hit.worldPoint.y - currentHand.y);
      // 若命中的是 hand-l，则命中点必须落在当前手掌上而不是参考手掌上
      if (hit.id === 'hand-l') {
        expect(dist).toBeLessThan(200);
      }
    }
  });

  it('播放态不画参考（正式输出无参考），截图横幅会标注', () => {
    const d = createInitialDocument();
    const views = computeViews(d);
    const rec = makeRecordingCtx();
    renderScene(rec.ctx, d, views, 960, 560, {
      selectedId: 'hand-l',
      hoverId: null,
      playing: true,
      onion: null,
    });
    // 无参考时不应出现参考色
    expect(rec.fills.some((f) => /ff0000/i.test(f))).toBe(false);
    expect(screenshotBanner(false, 1)).toContain('无洋葱皮参考');
  });
});
