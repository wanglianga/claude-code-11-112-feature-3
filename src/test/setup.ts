import 'fake-indexeddb/auto';

// jsdom 不提供 requestAnimationFrame，用 setTimeout 兜底以便测试播放循环
if (typeof globalThis.requestAnimationFrame !== 'function') {
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback): number => {
    return setTimeout(() => cb(performance.now()), 16) as unknown as number;
  };
  globalThis.cancelAnimationFrame = (id: number): void => {
    clearTimeout(id);
  };
}

// jsdom 不实现 Canvas 2D 上下文：提供全空实现的代理桩，
// 让渲染副作用可完整执行（渲染正确性由 core/renderer.test.ts 用同一桩验证）
if (typeof HTMLCanvasElement !== 'undefined') {
  const stubGetContext = (): CanvasRenderingContext2D => {
    return new Proxy(
      {},
      {
        get: (t, prop) => {
          if (typeof prop === 'string' && prop in t) {
            return (t as Record<string, unknown>)[prop];
          }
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
  };
  HTMLCanvasElement.prototype.getContext = stubGetContext as unknown as typeof HTMLCanvasElement.prototype.getContext;
}
