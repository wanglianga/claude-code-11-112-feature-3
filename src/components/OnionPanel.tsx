import { useMemo, useState, type ReactElement } from 'react';
import type { WorkbenchStore } from '../core/store';
import type { OnionSkinApi } from '../hooks/useOnionSkin';
import { useWorkbenchStore } from '../hooks/useStore';
import { screenshotBanner, type OnionRef } from '../core/onion';
import { captureStageWithBanner } from '../core/renderer';

const CANVAS_W = 960;
const CANVAS_H = 560;

interface Props {
  store: WorkbenchStore;
  onion: OnionSkinApi;
}

function fmtTime(t: number): string {
  return t.toFixed(2);
}

export function OnionPanel({ store, onion }: Props): ReactElement {
  const state = useWorkbenchStore(store);
  const { settings, plan } = onion;
  const [logOpen, setLogOpen] = useState(false);
  const stats = plan.stats;

  const activeRefs = useMemo(
    () => plan.refs.filter((r) => r.state === 'ready'),
    [plan.refs],
  );

  const makeCapture = (withReference: boolean): string => {
    const hasRef = withReference && onion.visibleRefs.length > 0;
    const banner = screenshotBanner(hasRef, state.playTime);
    return captureStageWithBanner(
      state.displayDoc,
      state.views,
      CANVAS_W,
      CANVAS_H,
      {
        selectedId: hasRef ? state.selectedId : null,
        hoverId: null,
        playing: state.playing,
        onion: hasRef
          ? {
              refs: onion.visibleRefs,
              beforeTint: settings.beforeTint,
              afterTint: settings.afterTint,
              opacity: settings.opacity,
              currentTime: state.playTime,
            }
          : null,
      },
      banner,
    );
  };

  const download = (dataUrl: string, name: string): void => {
    if (!dataUrl) {
      alert('当前环境无法截图（Canvas 不可用）。');
      return;
    }
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = name;
    a.click();
  };

  const jumpTo = (t: number): void => {
    store.seek(t);
  };

  const snapTo = (ref: OnionRef): void => {
    const id = state.selectedId;
    if (!id) return;
    const layer = ref.layers.find((l) => l.id === id);
    if (!layer) {
      alert('该参考时刻里没有当前选中对象（可能被隐藏或已删除），不会吸附。');
      return;
    }
    store.snapSelectedToOnion(layer.world, ref.time);
  };

  return (
    <div className="panel onion-panel">
      <div className="onion-head">
        <h3>洋葱皮参考（角色图层）</h3>
        <label className="switch">
          <input
            type="checkbox"
            checked={settings.enabled}
            onChange={(e) => onion.setSettings({ enabled: e.target.checked })}
            aria-label="启用洋葱皮参考"
          />
          <span>{settings.enabled ? '已开启' : '已关闭'}</span>
        </label>
      </div>

      <div className="onion-grid">
        <label className="onion-field">
          前后帧数（整数帧距）
          <input
            type="number"
            min={0}
            max={12}
            step={1}
            value={settings.distance}
            onChange={(e) => {
              const v = parseInt(e.target.value, 10);
              if (Number.isFinite(v)) onion.setSettings({ distance: v });
            }}
          />
        </label>
        <label className="onion-field">
          帧网格间距（秒）
          <input
            type="number"
            min={0.05}
            max={2}
            step={0.05}
            value={settings.stepSeconds}
            onChange={(e) => {
              const v = parseFloat(e.target.value);
              if (Number.isFinite(v)) onion.setSettings({ stepSeconds: v });
            }}
          />
        </label>
        <label className="onion-field">
          参考透明度
          <input
            type="range"
            min={0.05}
            max={1}
            step={0.05}
            value={settings.opacity}
            onChange={(e) => onion.setSettings({ opacity: parseFloat(e.target.value) })}
          />
        </label>
        <label className="onion-field">
          前帧色
          <input
            type="color"
            value={settings.beforeTint}
            onChange={(e) => onion.setSettings({ beforeTint: e.target.value })}
          />
        </label>
        <label className="onion-field">
          后帧色
          <input
            type="color"
            value={settings.afterTint}
            onChange={(e) => onion.setSettings({ afterTint: e.target.value })}
          />
        </label>
      </div>

      <div className="onion-mode">
        <label>
          <input
            type="radio"
            name="onion-mode"
            checked={settings.mode === 'proximity'}
            onChange={() => onion.setSettings({ mode: 'proximity' })}
          />
          邻近按需（少图，新位置需等待）
        </label>
        <label>
          <input
            type="radio"
            name="onion-mode"
            checked={settings.mode === 'prefetch'}
            onChange={() => onion.setSettings({ mode: 'prefetch' })}
          />
          整段预取（可直接拖动，可能整段重建）
        </label>
      </div>

      <div className="onion-checks">
        <label>
          <input
            type="checkbox"
            checked={settings.snap}
            onChange={(e) => onion.setSettings({ snap: e.target.checked })}
          />
          拖到参考附近时吸附（只吸当前角色）
        </label>
        <label>
          <input
            type="checkbox"
            checked={settings.hideWhenIdle}
            onChange={(e) => onion.setSettings({ hideWhenIdle: e.target.checked })}
          />
          角色静止时隐藏参考
        </label>
        <label>
          <input
            type="checkbox"
            checked={settings.showDuringPlayback}
            onChange={(e) => onion.setSettings({ showDuringPlayback: e.target.checked })}
          />
          播放时也显示参考（默认关闭，正式输出无参考）
        </label>
      </div>

      <div className="onion-anchor">
        {state.scrubbing && (
          <p className="warn-line">
            当前为时间轴采样视图 t={state.playTime.toFixed(2)}s；编辑会回到源值视图，参考锚点仍跟随播放头。
          </p>
        )}
        锚点帧 <b>t={fmtTime(plan.anchorTime)}s</b> · 网格 1/{settings.stepSeconds.toFixed(2)}s
        （约 {(1 / settings.stepSeconds).toFixed(1)} 帧/秒）· 当前参考 {activeRefs.length} 张
        {onion.pending > 0 && <span className="warn-line"> · 待绘 {onion.pending}</span>}
        {plan.suppressed && <span className="muted"> · 静止隐藏中</span>}
        <button
          className="small onion-anchor-jump"
          onClick={() => store.seek(plan.anchorTime)}
          title="跳到锚点帧，让当前显示姿态与参考同一时刻（按关键帧求值）"
        >
          跳到锚点帧（按关键帧求值）
        </button>
      </div>
      {plan.note && <p className="warn-line">{plan.note}</p>}

      {settings.enabled && (
        <div className="onion-ref-list">
          {plan.refs.length === 0 && <p className="muted">当前没有可显示的参考（已省略或越界）。</p>}
          {plan.refs.map((ref) => (
            <div
              key={`${ref.side}-${ref.time}`}
              className={`onion-ref-row state-${ref.state}`}
              data-testid={`onion-ref-${ref.time.toFixed(2)}`}
            >
              <span className="onion-ref-badge" style={{ borderColor: ref.side === 'before' ? settings.beforeTint : settings.afterTint }}>
                {ref.side === 'before' ? '前' : '后'} {ref.frameDistance} 帧
              </span>
              <span className="onion-ref-time">t={fmtTime(ref.time)}s</span>
              <span className={`onion-state state-${ref.state}`}>{ref.state === 'ready' ? '已绘' : ref.state === 'pending' ? '待绘' : '同姿态'}</span>
              {ref.state === 'ready' && (
                <>
                  <button className="small" onClick={() => jumpTo(ref.time)}>
                    跳到此帧
                  </button>
                  <button className="small" onClick={() => snapTo(ref)}>
                    吸附当前角色
                  </button>
                </>
              )}
            </div>
          ))}
          {plan.omitted.map((om) => (
            <div key={`om-${om.side}-${om.time}`} className="onion-ref-row state-omitted">
              <span className="onion-ref-badge">省略</span>
              <span className="onion-ref-time">t={fmtTime(om.time)}s</span>
              <span className="onion-omit-reason">{om.reason}</span>
            </div>
          ))}
        </div>
      )}

      <div className="onion-stats">
        <h4>操作记录（保存图量 / 重画范围 / 等待）</h4>
        <div className="stat-grid">
          <span>生成图量</span><b>{stats.generated} 张</b>
          <span>缓存直取</span><b>{stats.picked} 次</b>
          <span>等待渲染</span><b>{stats.waits} 帧次</b>
          <span>局部重画</span><b>{stats.partialRedraws} 次</b>
          <span>整段重建</span><b>{stats.fullRebuilds} 次</b>
          <span>重画帧/层</span><b>{stats.redrawnFrames} 帧 / {stats.redrawnLayers} 层</b>
          <span>撤出旧姿态</span><b>{stats.evicted} 张</b>
          <span>作废晚到渲染</span><b>{stats.discarded} 个</b>
          <span>当前缓存</span><b>{stats.cached} 张</b>
        </div>
        <div className="onion-stat-actions">
          <button className="small" onClick={onion.resetStats}>清零统计</button>
          <button className="small" onClick={() => setLogOpen((v) => !v)}>
            {logOpen ? '收起操作记录' : '展开操作记录'}
          </button>
        </div>
        {logOpen && (
          <ol className="onion-log">
            {onion.log.map((entry) => (
              <li key={entry.seq} className={`log-${entry.kind}`}>
                <span className="log-kind">[{entry.kind}]</span> {entry.message}
              </li>
            ))}
          </ol>
        )}
      </div>

      <div className="onion-actions">
        <button onClick={() => store.applyWaveDemo()}>写入挥手示例动画</button>
        <button
          onClick={() => download(makeCapture(true), `work-screenshot-t${state.playTime.toFixed(2)}.png`)}
          title="含参考的工作截图，图内横幅会标注“含洋葱皮参考”"
        >
          导出工作截图（含参考标注）
        </button>
        <button
          onClick={() => download(makeCapture(false), `output-t${state.playTime.toFixed(2)}.png`)}
          title="正式输出，不绘制参考"
        >
          导出正式输出（无参考）
        </button>
      </div>
      <p className="onion-hint">
        参考只在有限帧网格上按整数帧距取精确时刻；越界省略、同姿态待绘、隐藏层不参与。
        参考没有可点击实体，选择 / 拖动 / 吸附只命中当前角色。着色与透明度只在绘制时叠加，不改源素材。
        正式播放默认不显示参考。
      </p>
    </div>
  );
}
