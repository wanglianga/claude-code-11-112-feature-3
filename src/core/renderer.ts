import { invert, transformPoint, type Mat3, type Vec2 } from './math2d';
import type { HitResult, ObjectView, SceneDocument, ShapeDef } from './types';
import type { OnionRef } from './onion';

/**
 * Canvas 渲染器：所有图形均为内置矢量定义，按对象世界矩阵绘制，
 * 绘制顺序遵循 order（先画的在下层）。
 *
 * 洋葱皮参考的绘制顺序：
 *   当前帧背景 → 参考幽灵（着色、低透明度） → 当前帧角色 → 选中框/手柄 → 时刻标签。
 * 背景永远来自当前帧自己的数据；参考只画角色图层，且只在绘制阶段着色，
 * 不会修改源文档或素材。
 */

export interface OnionRenderData {
  /** 已渲染完成的参考（state === 'ready'） */
  refs: OnionRef[];
  beforeTint: string;
  afterTint: string;
  opacity: number;
  /** 当前锚点时刻（与参考时刻一起标注） */
  currentTime: number;
  /** 当前尚未绘制的参考张数（如实标注"待绘"，不画假图） */
  pendingCount?: number;
  /** 是否标注「正式输出无参考」 */
  playbackWithoutReference?: boolean;
}

interface RenderOptions {
  selectedId: string | null;
  hoverId: string | null;
  /** 时间轴播放态下弱化选中框 */
  playing?: boolean;
  /** 洋葱皮参考；不传则完全不绘制参考 */
  onion?: OnionRenderData | null;
}

export function renderScene(
  ctx: CanvasRenderingContext2D,
  doc: SceneDocument,
  views: Record<string, ObjectView>,
  width: number,
  height: number,
  options: RenderOptions,
): void {
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);

  const ordered = Object.values(views).sort((a, b) => a.order - b.order);

  // 1) 背景：始终来自当前帧数据（参考不携带背景）
  for (const view of ordered) {
    const obj = doc.objects[view.id];
    if (!obj || !obj.isBackground || obj.hidden) continue;
    ctx.save();
    applyMatrix(ctx, view.world);
    drawShape(ctx, obj.shape);
    ctx.restore();
  }

  // 2) 参考幽灵：只画角色图层，绘制期着色 + 透明度
  const onion = options.onion ?? null;
  const refsToDraw = onion ? onion.refs : [];
  for (const ref of refsToDraw) {
    const tint = ref.side === 'before' ? onion!.beforeTint : onion!.afterTint;
    for (const layer of ref.layers) {
      const obj = doc.objects[layer.id];
      if (!obj || obj.isBackground || obj.hidden) continue;
      ctx.save();
      ctx.globalAlpha = onion!.opacity;
      applyMatrix(ctx, layer.world);
      drawTintedShape(ctx, obj.shape, tint, onion!.opacity);
      ctx.restore();
    }
  }

  // 3) 当前帧角色（与背景已在上面单独绘制，这里跳过背景）
  for (const view of ordered) {
    const obj = doc.objects[view.id];
    if (!obj || obj.isBackground || obj.hidden) continue;
    ctx.save();
    applyMatrix(ctx, view.world);
    drawShape(ctx, obj.shape);
    ctx.restore();
  }

  // 4) 选中高亮与变换手柄（只针对当前角色，参考没有可拖实体）
  if (options.selectedId && views[options.selectedId] && !options.playing) {
    drawSelection(ctx, doc, views[options.selectedId]);
  }
  if (
    options.hoverId &&
    options.hoverId !== options.selectedId &&
    views[options.hoverId] &&
    !options.playing
  ) {
    const v = views[options.hoverId];
    const obj = doc.objects[v.id];
    if (obj && !obj.hidden) {
      ctx.save();
      applyMatrix(ctx, v.world);
      ctx.strokeStyle = 'rgba(255, 138, 42, 0.9)';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 4]);
      shapePath(ctx, obj.shape);
      ctx.stroke();
      ctx.restore();
    }
  }

  // 5) 时刻标注：当前帧可拖动 / 参考保是参考
  if (options.selectedId && views[options.selectedId]) {
    const view = views[options.selectedId];
    if (onion) {
      drawOnionLabels(ctx, onion, view);
    } else if (options.playing) {
      drawChip(ctx, width - 14, 14, '正式播放输出：无洋葱皮参考', '#2f7cf6', 'right');
    }
  }
}

/** 参考幽灵的着色绘制：填充/描边都用 tint，源形状定义保持不变 */
function drawTintedShape(
  ctx: CanvasRenderingContext2D,
  shape: ShapeDef,
  tint: string,
  opacity: number,
): void {
  ctx.save();
  ctx.globalAlpha = Math.max(0.05, Math.min(1, opacity));
  ctx.fillStyle = tint;
  ctx.strokeStyle = tint;
  ctx.lineWidth = 2;
  ctx.setLineDash([4, 3]);
  shapePath(ctx, shape);
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

function measureChipWidth(ctx: CanvasRenderingContext2D, text: string, padX: number): number {
  // 某些测试/离屏环境的 measureText 可能不返回 TextMetrics，退回按字符估宽
  const metrics = typeof ctx.measureText === 'function' ? ctx.measureText(text) : undefined;
  const textWidth = metrics && Number.isFinite(metrics.width) ? metrics.width : text.length * 7;
  return Math.ceil(textWidth) + padX * 2;
}

const CHIP_H = 22;

function drawChip(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  text: string,
  color: string,
  align: 'left' | 'right' = 'left',
): { x: number; y: number; w: number; h: number } {
  ctx.save();
  ctx.font = '12px "PingFang SC", "Microsoft YaHei", system-ui, sans-serif';
  const padX = 8;
  const w = measureChipWidth(ctx, text, padX);
  const left = align === 'right' ? x - w : x;
  ctx.fillStyle = 'rgba(16, 20, 28, 0.82)';
  roundRectCtx(ctx, left, y, w, CHIP_H, 6);
  ctx.fill();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  roundRectCtx(ctx, left, y, w, CHIP_H, 6);
  ctx.stroke();
  ctx.fillStyle = '#ffffff';
  ctx.fillText(text, left + padX, y + 15);
  ctx.restore();
  return { x: left, y, w, h: CHIP_H };
}

function roundRectCtx(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  ctx.beginPath();
  roundedRectPath(ctx, x, y, w, h, r);
}

/**
 * 画布内时刻标注：
 * - 右上角标明「当前帧 t=… · 可拖动」；
 * - 每个参考在其角色原点附近标「前/后 N 帧 · t=…」，颜色与着色一致。
 */
function drawOnionLabels(
  ctx: CanvasRenderingContext2D,
  onion: OnionRenderData,
  selectedView: ObjectView,
): void {
  if (onion.playbackWithoutReference) {
    drawChip(ctx, 14, 14, `正式播放输出：无参考（t=${onion.currentTime.toFixed(2)}s）`, '#2f7cf6');
  } else {
    drawChip(
      ctx,
      14,
      14,
      `当前帧 t=${onion.currentTime.toFixed(2)}s · 可拖动`,
      '#2f7cf6',
    );
  }

  if (onion.pendingCount && onion.pendingCount > 0) {
    drawChip(
      ctx,
      14,
      42,
      `还有 ${onion.pendingCount} 张参考待绘（未生成不显示，不用默认值凑图）`,
      '#f0b35e',
    );
  }

  // 参考标签：从选中对象的原点稍微错开，避免互相压住
  const sorted = [...onion.refs].sort((a, b) => a.time - b.time);
  sorted.forEach((ref, i) => {
    const tint = ref.side === 'before' ? onion.beforeTint : onion.afterTint;
    const origin = selectedView.worldPosition;
    const offsetX = ref.side === 'before' ? -14 : 14;
    const offsetY = -28 - (i % 4) * 18;
    const text = `${ref.side === 'before' ? '前' : '后'} ${ref.frameDistance} 帧 · t=${ref.time.toFixed(2)}s`;
    ctx.save();
    ctx.globalAlpha = 0.95;
    ctx.font = '11px "PingFang SC", "Microsoft YaHei", system-ui, sans-serif';
    const w = measureChipWidth(ctx, text, 7);
    const x = Math.max(4, Math.min(956 - w, origin.x + offsetX - (ref.side === 'before' ? w : 0)));
    const y = Math.max(4, origin.y + offsetY);
    ctx.fillStyle = 'rgba(16, 20, 28, 0.72)';
    roundRectCtx(ctx, x, y, w, 18, 5);
    ctx.fill();
    ctx.strokeStyle = tint;
    ctx.lineWidth = 1;
    roundRectCtx(ctx, x, y, w, 18, 5);
    ctx.stroke();
    ctx.fillStyle = '#f2f4f8';
    ctx.fillText(text, x + 7, y + 13);
    ctx.restore();
  });
}

/**
 * 生成带标注的截图（data URL）。
 * 含参考时横幅必须写明「工作截图：含洋葱皮参考」；正式输出则写明「无参考」。
 */
export function captureStageWithBanner(
  doc: SceneDocument,
  views: Record<string, ObjectView>,
  width: number,
  height: number,
  options: RenderOptions,
  banner: string,
): string {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';
  renderScene(ctx, doc, views, width, height, options);
  const h = 34;
  ctx.save();
  ctx.fillStyle = 'rgba(16, 20, 28, 0.85)';
  ctx.fillRect(0, height - h, width, h);
  ctx.fillStyle = '#ffffff';
  ctx.font = '14px "PingFang SC", "Microsoft YaHei", system-ui, sans-serif';
  ctx.fillText(banner, 14, height - h + 22);
  ctx.restore();
  return canvas.toDataURL('image/png');
}

function applyMatrix(ctx: CanvasRenderingContext2D, M: Mat3): void {
  // Canvas 的 setTransform(a,b,c,d,e,f) 与本项目列布局对应：
  // x' = a*x + c*y + e ; y' = b*x + d*y + f
  ctx.setTransform(M[0], M[3], M[1], M[4], M[2], M[5]);
}

function drawShape(ctx: CanvasRenderingContext2D, shape: ShapeDef): void {
  switch (shape.kind) {
    case 'ellipse':
      ctx.beginPath();
      ctx.ellipse(0, 0, shape.rx, shape.ry, 0, 0, Math.PI * 2);
      fillAndStroke(ctx, shape.fill, shape.stroke, shape.lineWidth ?? 0);
      break;
    case 'rect': {
      const r = Math.min(shape.radius ?? 0, shape.w / 2, shape.h / 2);
      ctx.beginPath();
      roundedRectPath(ctx, -shape.w / 2, -shape.h / 2, shape.w, shape.h, r);
      fillAndStroke(ctx, shape.fill, shape.stroke, shape.lineWidth ?? 0);
      break;
    }
    case 'capsule': {
      // pivot=top 时图形从原点向 +y 生长（四肢关节用）；center 时以原点为中心
      const top = shape.pivot === 'top' ? 0 : -shape.h / 2;
      const r = shape.w / 2;
      ctx.beginPath();
      roundedRectPath(ctx, -shape.w / 2, top, shape.w, shape.h, r);
      fillAndStroke(ctx, shape.fill, shape.stroke, shape.lineWidth ?? 2);
      break;
    }
    case 'polygon':
      ctx.beginPath();
      shape.points.forEach((p, i) => {
        if (i === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      });
      ctx.closePath();
      fillAndStroke(ctx, shape.fill, shape.stroke, shape.lineWidth ?? 0);
      break;
    case 'group': {
      for (const child of shape.children) {
        ctx.save();
        if ('shape' in child) {
          if (child.offset) ctx.translate(child.offset.x, child.offset.y);
          drawShape(ctx, child.shape);
        } else {
          if (child.offset) ctx.translate(child.offset.x, child.offset.y);
          ctx.beginPath();
          child.path.forEach((p, i) => {
            if (i === 0) ctx.moveTo(p.x, p.y);
            else ctx.lineTo(p.x, p.y);
          });
          if (child.closed) ctx.closePath();
          fillAndStroke(
            ctx,
            child.fill ?? 'transparent',
            child.stroke,
            child.lineWidth ?? 0,
          );
        }
        ctx.restore();
      }
      break;
    }
  }
}

function roundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.arcTo(x + w, y, x + w, y + r, r);
  ctx.lineTo(x + w, y + h - r);
  ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
  ctx.lineTo(x + r, y + h);
  ctx.arcTo(x, y + h, x, y + h - r, r);
  ctx.lineTo(x, y + r);
  ctx.arcTo(x, y, x + r, y, r);
  ctx.closePath();
}

function fillAndStroke(
  ctx: CanvasRenderingContext2D,
  fill: string,
  stroke?: string,
  lineWidth = 0,
): void {
  if (fill && fill !== 'transparent') {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  if (stroke && lineWidth > 0) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = lineWidth;
    ctx.stroke();
  }
}

function shapePath(ctx: CanvasRenderingContext2D, shape: ShapeDef): void {
  switch (shape.kind) {
    case 'ellipse':
      ctx.beginPath();
      ctx.ellipse(0, 0, shape.rx, shape.ry, 0, 0, Math.PI * 2);
      break;
    case 'rect':
      ctx.beginPath();
      roundedRectPath(ctx, -shape.w / 2, -shape.h / 2, shape.w, shape.h, shape.radius ?? 0);
      break;
    case 'capsule': {
      const top = shape.pivot === 'top' ? 0 : -shape.h / 2;
      ctx.beginPath();
      roundedRectPath(ctx, -shape.w / 2, top, shape.w, shape.h, shape.w / 2);
      break;
    }
    case 'polygon':
      ctx.beginPath();
      shape.points.forEach((p, i) => {
        if (i === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      });
      ctx.closePath();
      break;
    case 'group': {
      // 组合体命中测试用各子图形分别判断（见 pointInShape）
      ctx.beginPath();
      for (const child of shape.children) {
        if ('shape' in child) {
          const off = child.offset ?? { x: 0, y: 0 };
          ctx.save();
          ctx.translate(off.x, off.y);
          shapePath(ctx, child.shape);
          ctx.restore();
        }
      }
      break;
    }
  }
}

/** 选中框 + 旋转手柄 + 缩放手柄（世界坐标下绘制，但线宽做屏幕补偿） */
function drawSelection(
  ctx: CanvasRenderingContext2D,
  doc: SceneDocument,
  view: ObjectView,
): void {
  const obj = doc.objects[view.id];
  if (!obj) return;

  ctx.save();
  applyMatrix(ctx, view.world);
  ctx.strokeStyle = '#2f7cf6';
  ctx.lineWidth = 1.5 / Math.max(Math.hypot(view.world[0], view.world[3]), 1e-6);
  ctx.setLineDash([6, 4]);
  shapePath(ctx, obj.shape);
  ctx.stroke();
  ctx.setLineDash([]);

  // 局部原点（变换中心）
  ctx.beginPath();
  ctx.arc(0, 0, 4 / Math.max(Math.hypot(view.world[0], view.world[3]), 1e-6), 0, Math.PI * 2);
  ctx.fillStyle = '#2f7cf6';
  ctx.fill();
  ctx.restore();

  // 旋转手柄：世界坐标下位于对象局部“上方” R(θ)·(0,-1) = (sinθ, -cosθ)，距离 46px
  const origin = view.worldPosition;
  const angle = view.worldRotation;
  const handleDist = 46;
  const hx = origin.x + Math.sin(angle) * handleDist;
  const hy = origin.y - Math.cos(angle) * handleDist;
  ctx.save();
  ctx.strokeStyle = '#2f7cf6';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(origin.x, origin.y);
  ctx.lineTo(hx, hy);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(hx, hy, 6, 0, Math.PI * 2);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

/**
 * 命中测试：从最上层（order 最大）向最下层找第一个包含该点的对象。
 * 背景默认不参与拖拽命中（可用图层树显式选中），避免“拖手掌把背景拖走”；
 * 隐藏层既不绘制也不可命中（透明部件交叠时同样只按可视图层判定）。
 * 洋葱皮参考没有实体，不会出现在本函数的输入里。
 */
export function hitTest(
  doc: SceneDocument,
  views: Record<string, ObjectView>,
  point: Vec2,
  includeBackground = false,
): HitResult | null {
  const ordered = Object.values(views)
    .filter((v) => (includeBackground || !v.isBackground) && !v.hidden)
    .sort((a, b) => b.order - a.order);

  for (const view of ordered) {
    const obj = doc.objects[view.id];
    if (!obj || obj.hidden) continue;
    let localPoint: Vec2;
    try {
      localPoint = transformPoint(invert(view.world), point);
    } catch {
      // 零缩放对象不可逆，无法命中（它在屏幕上也不可见面积）
      continue;
    }
    if (pointInShape(obj.shape, localPoint)) {
      return { id: view.id, localPoint, worldPoint: point };
    }
  }
  return null;
}

function pointInShape(shape: ShapeDef, p: Vec2): boolean {
  switch (shape.kind) {
    case 'ellipse':
      return (p.x * p.x) / (shape.rx * shape.rx) + (p.y * p.y) / (shape.ry * shape.ry) <= 1;
    case 'rect':
      return Math.abs(p.x) <= shape.w / 2 && Math.abs(p.y) <= shape.h / 2;
    case 'capsule': {
      const top = shape.pivot === 'top' ? 0 : -shape.h / 2;
      const bottom = top + shape.h;
      const r = shape.w / 2;
      const cy = Math.min(Math.max(p.y, top + r), bottom - r);
      const cx = 0;
      return (p.x - cx) ** 2 + (p.y - cy) ** 2 <= r * r;
    }
    case 'polygon':
      return pointInPolygon(shape.points, p);
    case 'group':
      return shape.children.some((child) => {
        const off = child.offset ?? { x: 0, y: 0 };
        const lp = { x: p.x - off.x, y: p.y - off.y };
        if ('shape' in child) return pointInShape(child.shape, lp);
        return child.closed ? pointInPolygon(child.path, lp) : false;
      });
  }
}

function pointInPolygon(points: Vec2[], p: Vec2): boolean {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const xi = points[i].x;
    const yi = points[i].y;
    const xj = points[j].x;
    const yj = points[j].y;
    const intersect =
      yi > p.y !== yj > p.y &&
      p.x < ((xj - xi) * (p.y - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/** 旋转手柄命中（屏幕坐标，固定半径） */
export function hitRotateHandle(view: ObjectView, point: Vec2): boolean {
  const angle = view.worldRotation;
  const hx = view.worldPosition.x + Math.sin(angle) * 46;
  const hy = view.worldPosition.y - Math.cos(angle) * 46;
  return Math.hypot(point.x - hx, point.y - hy) <= 9;
}
