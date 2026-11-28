import { useCallback, useEffect, useRef, useState } from 'react';
import type { WorkbenchStore } from '../core/store';
import {
  OnionController,
  ONION_DEFAULT_RENDER_DELAY,
  type OnionLogEntry,
  type OnionPlan,
  type OnionRef,
  type OnionSettings,
} from '../core/onion';

export interface OnionSkinApi {
  settings: OnionSettings;
  plan: OnionPlan;
  /** 当前真正要绘制的参考（关闭/静止隐藏/播放无参考时为空） */
  visibleRefs: OnionRef[];
  pending: number;
  /** 操作记录（最近若干条） */
  log: OnionLogEntry[];
  setSettings: (patch: Partial<OnionSettings>) => void;
  resetStats: () => void;
  /** 让控制器立即丢掉在途任务（用于离开工程/组件卸载） */
  dispose: () => void;
}

/**
 * 把洋葱皮控制器接到 store 上：
 * - store 每次修订都会重新规划；
 * - 参考「绘制」在定时器里逐张完成（模拟真实渲染等待），
 *   完成后重新规划，把待绘替换为已绘；
 * - 关闭/换工程/卸载会清空定时器与在途任务，旧渲染不会写回。
 */
export function useOnionSkin(store: WorkbenchStore): OnionSkinApi {
  const controllerRef = useRef<OnionController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = new OnionController({
      settings: { enabled: false, distance: 3, stepSeconds: 0.2, mode: 'proximity' },
      now: () => Date.now(),
    });
  }
  const controller = controllerRef.current;
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const idleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const disposedRef = useRef(false);
  /** 距上次手势超过该毫秒数视为「角色静止」，可按需隐藏参考 */
  const idleAfterMs = 1600;

  const isIdle = useCallback((): boolean => {
    const state = store.getState();
    if (state.gesturing) return false;
    return Date.now() - state.lastGestureAt >= idleAfterMs;
  }, [store]);

  const buildPlan = useCallback((): OnionPlan => {
    const state = store.getState();
    return controller.plan({
      doc: state.doc,
      displayDoc: state.displayDoc,
      displayViews: state.views,
      time: state.playTime,
      selectedId: state.selectedId,
      busy: state.gesturing,
      idle: isIdle(),
      playing: state.playing,
    });
  }, [controller, store, isIdle]);

  const [plan, setPlan] = useState<OnionPlan>(buildPlan);
  const [settings, setSettingsSnapshot] = useState<OnionSettings>(() => controller.getSettings());

  /** 重新规划 + 若仍有任务则安排下一张 */
  const sync = useCallback((): void => {
    if (disposedRef.current) return;
    setPlan(buildPlan());
    setSettingsSnapshot(controller.getSettings());
    // 手势结束后若开了「静止隐藏」，在阈值处再刷新一次以隐藏参考
    if (controller.getSettings().hideWhenIdle) {
      if (idleTimerRef.current !== null) clearTimeout(idleTimerRef.current);
      const state = store.getState();
      if (!state.gesturing) {
        const remain = Math.max(0, idleAfterMs - (Date.now() - state.lastGestureAt)) + 20;
        idleTimerRef.current = setTimeout(() => {
          idleTimerRef.current = null;
          if (!disposedRef.current) sync();
        }, remain);
      }
    }
    if (timerRef.current !== null) return;
    // 手势进行中不推进渲染任务：文档每帧都在变，此时生成的图会立刻过期；
    // 沿用上一次参考，松手后再按新版本重建（并在日志中注明等待）。
    if (store.getState().gesturing) return;
    if (controller.getPendingJobCount() === 0) return;
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      if (disposedRef.current) return;
      // 手势中途开始：不消费任务，等手势结束后的 sync 再继续
      if (store.getState().gesturing) return;
      const job = controller.nextJob();
      if (job) controller.runJob(job, store.getDoc());
      sync();
    }, ONION_DEFAULT_RENDER_DELAY);
  }, [buildPlan, controller, store, idleAfterMs]);

  useEffect(() => {
    const unsub = store.subscribe(sync);
    sync();
    return unsub;
  }, [store, sync]);

  useEffect(() => {
    return () => {
      // 注意：StrictMode 会挂载→卸载→重挂。这里只清定时器并中止在途任务，
      // 不永久 dispose，否则开发模式下参考会彻底失效。
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (idleTimerRef.current !== null) {
        clearTimeout(idleTimerRef.current);
        idleTimerRef.current = null;
      }
      controller.abortInFlight('组件隐藏/重挂');
    };
  }, [controller]);

  const setSettings = useCallback(
    (patch: Partial<OnionSettings>): void => {
      controller.setSettings(patch);
      // setSettings 已作废旧代数与在途任务，这里立即刷新显示
      sync();
    },
    [controller, sync],
  );

  const resetStats = useCallback((): void => {
    controller.resetStats();
    sync();
  }, [controller, sync]);

  const dispose = useCallback((): void => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (idleTimerRef.current !== null) {
      clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
    controller.abortInFlight('手动清理');
  }, [controller]);

  const state = store.getState();
  const visibleRefs = controller.effectiveRefs(plan, state.playing);

  return {
    settings,
    plan,
    visibleRefs,
    pending: controller.getPendingJobCount(),
    log: controller.getLog(),
    setSettings,
    resetStats,
    dispose,
  };
}
