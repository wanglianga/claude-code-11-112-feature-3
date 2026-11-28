import { useEffect, useRef, useState } from 'react';
import type { WorkbenchStore } from '../core/store';
import { hitRotateHandle, hitTest, renderScene } from '../core/renderer';
import { invert, transformVector, type Mat3, type Vec2 } from '../core/math2d';
import { useWorkbenchStore } from '../hooks/useStore';
import type { OnionSkinApi } from '../hooks/useOnionSkin';

const CANVAS_W = 960;
const CANVAS_H = 560;

type Gesture =
  | { kind: 'translate'; id: string; startPointer: Vec2; parentInvLinear: Mat3; startLocal: Vec2 }
  | { kind: 'rotate'; id: string; parentRotation: number }
  | null;

interface Props {
  store: WorkbenchStore;
  onion: OnionSkinApi;
}

export function CanvasStage({ store, onion }: Props) {
  const state = useWorkbenchStore(store);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const gestureRef = useRef<Gesture>(null);
  const [snapTarget, setSnapTarget] = useState<{ x: number; y: number; time: number } | null>(null);
  /** 吸附锁定：进入吸附后要拖出释放半径才解锁，避免每个指针事件反复微调 */
  const snapLockRef = useRef<{ time: number; x: number; y: number } | null>(null);

  // 渲染副作用：每次 store 修订都重画（场景仅几十个矢量对象，全量重画成本低）
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== CANVAS_W * dpr || canvas.height !== CANVAS_H * dpr) {
      canvas.width = CANVAS_W * dpr;
      canvas.height = CANVAS_H * dpr;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const hasOnion = onion.settings.enabled;
    renderScene(ctx, state.displayDoc, state.views, CANVAS_W, CANVAS_H, {
      selectedId: state.selectedId,
      hoverId: state.hoverId,
      playing: state.playing,
      onion: hasOnion
        ? {
            refs: onion.visibleRefs,
            beforeTint: onion.settings.beforeTint,
            afterTint: onion.settings.afterTint,
            opacity: onion.settings.opacity,
            currentTime: state.playTime,
            pendingCount: onion.pending,
            playbackWithoutReference: state.playing,
          }
        : null,
    });
  }, [state, onion.settings, onion.visibleRefs]);

  const toCanvasPoint = (e: React.PointerEvent): Vec2 => {
    const canvas = canvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * CANVAS_W,
      y: ((e.clientY - rect.top) / rect.height) * CANVAS_H,
    };
  };

  const onPointerDown = (e: React.PointerEvent) => {
    const p = toCanvasPoint(e);
    const { views, displayDoc, selectedId } = store.getState();

    // 优先判断旋转手柄
    if (selectedId && views[selectedId]) {
      const selectedView = views[selectedId];
      if (hitRotateHandle(selectedView, p)) {
        const obj = displayDoc.objects[selectedId];
        const parentView = obj.parentId ? views[obj.parentId] : null;
        const parentRotation = parentView ? parentView.worldRotation : 0;
        gestureRef.current = {
          kind: 'rotate',
          id: selectedId,
          parentRotation,
        };
        store.beginDrag(`旋转 ${obj.name}`);
        (e.target as Element).setPointerCapture(e.pointerId);
        return;
      }
    }

    // 命中测试只针对当前角色（背景默认排除，隐藏层也不命中；参考没有实体）
    const hit = hitTest(displayDoc, views, p);
    if (!hit) {
      store.select(null);
      return;
    }
    store.select(hit.id);
    const obj = displayDoc.objects[hit.id];
    const parentView = obj.parentId ? views[obj.parentId] : null;
    // 父级世界矩阵的线性部分求逆：把屏幕位移换算为对象局部位移，
    // 这样在旋转过的父级下拖动，子对象也沿父级局部轴平移
    const parentWorld: Mat3 = parentView
      ? parentView.world
      : [1, 0, 0, 0, 1, 0, 0, 0, 1];
    let invLinear: Mat3;
    try {
      invLinear = invert([
        parentWorld[0], parentWorld[1], 0,
        parentWorld[3], parentWorld[4], 0,
        0, 0, 1,
      ]);
    } catch {
      invLinear = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    }
    gestureRef.current = {
      kind: 'translate',
      id: hit.id,
      startPointer: p,
      parentInvLinear: invLinear,
      startLocal: { x: obj.local.tx, y: obj.local.ty },
    };
    store.beginDrag(`拖动 ${obj.name}`);
    (e.target as Element).setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const p = toCanvasPoint(e);
    const gesture = gestureRef.current;
    const s = store.getState();

    if (!gesture) {
      const hit = hitTest(s.displayDoc, s.views, p);
      store.setHover(hit?.id ?? null);
      return;
    }

    if (gesture.kind === 'translate') {
      const obj = s.displayDoc.objects[gesture.id];
      if (!obj) return;
      const dx = p.x - gesture.startPointer.x;
      const dy = p.y - gesture.startPointer.y;
      gesture.startPointer = p;
      // 屏幕位移 -> 父级局部坐标位移
      const localDelta = transformVector(gesture.parentInvLinear, { x: dx, y: dy });
      store.updateDrag((draft) => {
        const target = draft.objects[gesture.id];
        target.local.tx += localDelta.x;
        target.local.ty += localDelta.y;
      });
      // 吸附：只对当前选中角色、只对齐已绘制参考的角色原点。
      // 用更新后的最新视图判断，避免用上一帧的旧位置做决策。
      maybeSnap(gesture.id, store.getState());
      return;
    }

    // rotate
    const view = s.views[gesture.id];
    if (!view) return;
    const origin = view.worldPosition;
    const pointerAngle = Math.atan2(p.y - origin.y, p.x - origin.x);
    const worldAngle = pointerAngle + Math.PI / 2; // 手柄在对象“上方”，补偿 90°
    const nextLocal = worldAngle - gesture.parentRotation;
    store.updateDrag((draft) => {
      draft.objects[gesture.id].local.rotation = nextLocal;
    });
  };

  /** 参考吸附：仅命中当前选中角色；参考本身永远不可选择、不可拖动 */
  const maybeSnap = (id: string, s: ReturnType<WorkbenchStore['getState']>): void => {
    const clear = (): void => {
      if (snapLockRef.current) snapLockRef.current = null;
      if (snapTarget) setSnapTarget(null);
    };
    if (!onion.settings.snap || !onion.settings.enabled) {
      clear();
      return;
    }
    const currentView = s.views[id];
    if (!currentView) return;
    const origin = currentView.worldPosition;
    const ENTER_RADIUS = 14;
    const RELEASE_RADIUS = 26;

    // 已吸附：拖出释放半径才解锁；期间保持显示吸附提示
    const lock = snapLockRef.current;
    if (lock) {
      const stillNear = Math.hypot(lock.x - origin.x, lock.y - origin.y) <= RELEASE_RADIUS;
      if (stillNear) return;
      snapLockRef.current = null;
    }

    let best: { dx: number; dy: number; time: number; x: number; y: number } | null = null;
    for (const ref of onion.visibleRefs) {
      const layer = ref.layers.find((l) => l.id === id);
      if (!layer) continue;
      const refOrigin = { x: layer.world[2], y: layer.world[5] };
      const dist = Math.hypot(refOrigin.x - origin.x, refOrigin.y - origin.y);
      if (dist <= ENTER_RADIUS && (!best || dist < Math.hypot(best.dx, best.dy))) {
        best = {
          dx: refOrigin.x - origin.x,
          dy: refOrigin.y - origin.y,
          time: ref.time,
          x: refOrigin.x,
          y: refOrigin.y,
        };
      }
    }
    if (!best) {
      if (snapTarget) setSnapTarget(null);
      return;
    }
    // 把世界空间的小位移换算回该对象父级局部坐标
    const obj = s.displayDoc.objects[id];
    const parentView = obj?.parentId ? s.views[obj.parentId] : null;
    const parentWorld: Mat3 = parentView ? parentView.world : [1, 0, 0, 0, 1, 0, 0, 0, 1];
    let invLinear: Mat3;
    try {
      invLinear = invert([
        parentWorld[0], parentWorld[1], 0,
        parentWorld[3], parentWorld[4], 0,
        0, 0, 1,
      ]);
    } catch {
      return;
    }
    const localCorrection = transformVector(invLinear, { x: best.dx, y: best.dy });
    if (!Number.isFinite(localCorrection.x) || !Number.isFinite(localCorrection.y)) return;
    store.updateDrag((draft) => {
      const target = draft.objects[id];
      if (!target) return;
      target.local.tx += localCorrection.x;
      target.local.ty += localCorrection.y;
    });
    snapLockRef.current = { time: best.time, x: best.x, y: best.y };
    if (!snapTarget || snapTarget.time !== best.time) {
      setSnapTarget({ x: best.x, y: best.y, time: best.time });
    }
  };

  const finishGesture = (e: React.PointerEvent) => {
    if (gestureRef.current) {
      store.endDrag();
      gestureRef.current = null;
    }
    snapLockRef.current = null;
    setSnapTarget(null);
    try {
      (e.target as Element).releasePointerCapture(e.pointerId);
    } catch {
      // 指针已释放时忽略
    }
  };

  return (
    <div className="canvas-wrap">
      <canvas
        ref={canvasRef}
        className="stage"
        style={{ aspectRatio: `${CANVAS_W} / ${CANVAS_H}` }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={finishGesture}
        onPointerCancel={() => {
          store.cancelDrag();
          gestureRef.current = null;
          snapLockRef.current = null;
          setSnapTarget(null);
        }}
      />
      <div className="canvas-meta">
        <span className="canvas-mode">
          {state.playing
            ? '▶ 正式播放输出：无参考'
            : onion.settings.enabled
              ? `洋葱皮开 · 可见参考 ${onion.visibleRefs.length} 张 · 锚点 t=${onion.plan.anchorTime.toFixed(2)}s`
              : '洋葱皮关'}
        </span>
        {snapTarget && (
          <span className="snap-chip">吸附到参考 t={snapTarget.time.toFixed(2)}s</span>
        )}
      </div>
      <p className="canvas-hint">
        画布逻辑尺寸 {CANVAS_W}×{CANVAS_H}，屏幕坐标系：x 向右、y 向下，旋转正值为顺时针。
        拖部件移动 · 拖顶部圆点旋转 · 背景不参与画布拾取（从对象树选中）。
        参考（前红后蓝虚线）只作对照，不可点击、不可拖动；选择与吸附只命中当前角色。
      </p>
    </div>
  );
}
