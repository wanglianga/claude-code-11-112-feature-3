import { useEffect, useRef, useState, type ReactElement } from 'react';
import type { WorkbenchStore } from '../core/store';
import { useWorkbenchStore } from '../hooks/useStore';
import type { OnionSkinApi } from '../hooks/useOnionSkin';
import { gridTime, nearestGridIndex } from '../core/onion';

interface Props {
  store: WorkbenchStore;
  onion: OnionSkinApi;
}

function DurationInput(props: { duration: number; onChange: (v: number) => void }): ReactElement {
  const [text, setText] = useState(String(props.duration));
  const focused = useRef(false);
  useEffect(() => {
    if (!focused.current) setText(String(props.duration));
  }, [props.duration]);
  return (
    <input
      type="number"
      min={0.1}
      step={0.5}
      value={text}
      onFocus={() => {
        focused.current = true;
      }}
      onChange={(e) => {
        setText(e.target.value);
        const v = parseFloat(e.target.value);
        if (Number.isFinite(v) && v > 0) props.onChange(v);
      }}
      onBlur={() => {
        focused.current = false;
        setText(String(props.duration));
      }}
    />
  );
}

export function Timeline({ store, onion }: Props) {
  const state = useWorkbenchStore(store);
  const { doc, selectedId, playTime, playing } = state;
  const duration = doc.duration;
  const selected = selectedId ? doc.objects[selectedId] : null;
  const [snapToFrame, setSnapToFrame] = useState(true);
  const showOnionGrid = onion.settings.enabled;

  const pct = Math.min(100, (playTime / duration) * 100);

  /** 参考时刻表现为网格帧：拖动时间轴时可选择对齐，便于和参考精确对位 */
  const seek = (raw: number): void => {
    if (!snapToFrame || !onion.settings.enabled) {
      store.seek(raw);
      return;
    }
    const idx = nearestGridIndex(raw, onion.settings);
    const snapped = gridTime(idx, onion.settings);
    store.seek(Math.min(duration, Math.max(0, snapped)));
  };

  const onionTimes = onion.settings.enabled
    ? onion.plan.refs.filter((r) => r.state === 'ready').map((r) => r.time)
    : [];

  return (
    <div className="panel timeline">
      <div className="timeline-controls">
        <button onClick={() => (playing ? store.pause() : store.play())}>
          {playing ? '⏸ 暂停' : '▶ 播放'}
        </button>
        <button onClick={() => store.stop()}>■ 停止</button>
        <input
          type="range"
          min={0}
          max={duration}
          step={0.01}
          value={playTime}
          onChange={(e) => seek(parseFloat(e.target.value))}
          aria-label="时间轴拖动"
        />
        <span className="time-readout">
          {playTime.toFixed(2)} / {duration.toFixed(2)} s
        </span>
        <label className="duration-edit">
          时长
          <DurationInput duration={duration} onChange={(v) => store.setDuration(v)} />
          s
        </label>
      </div>

      <div className="timeline-track">
        <div className="track-line" />
        <div className="track-playhead" style={{ left: `${pct}%` }} />
        {showOnionGrid &&
          Array.from({ length: Math.floor(duration / onion.settings.stepSeconds) + 1 }, (_, i) => i)
            .filter((i) => i > 0 && i * onion.settings.stepSeconds < duration)
            .map((i) => (
              <div
                key={`grid-${i}`}
                className="grid-tick"
                style={{ left: `${((i * onion.settings.stepSeconds) / duration) * 100}%` }}
                title={`网格帧 t=${(i * onion.settings.stepSeconds).toFixed(2)}s`}
              />
            ))}
        {onionTimes.map((t) => (
          <div
            key={`onion-${t}`}
            className="onion-tick"
            style={{ left: `${(t / duration) * 100}%` }}
            title={`参考时刻 t=${t.toFixed(2)}s`}
          />
        ))}
        {selected?.keyframes.map((kf) => (
          <button
            key={kf.time}
            className="kf-dot"
            title={`跳到 t=${kf.time.toFixed(2)}s 关键帧`}
            style={{ left: `${(kf.time / duration) * 100}%` }}
            onClick={() => store.seek(kf.time)}
          >
            ◆
          </button>
        ))}
      </div>
      <div className="timeline-extra">
        <label className="timeline-snap">
          <input
            type="checkbox"
            checked={snapToFrame}
            onChange={(e) => setSnapToFrame(e.target.checked)}
          />
          时间轴对齐到参考网格帧（间距 {onion.settings.stepSeconds.toFixed(2)}s）
        </label>
        {onion.settings.enabled && (
          <span className="timeline-onion-note">
            蓝色细刻度 = 当前已绘参考时刻；拖动时参考会按整数帧距重新取时刻
          </span>
        )}
      </div>
      <p className="timeline-hint">
        关键帧之间按时间线性插值；角度直接对连续输入值插值（不走最短转向，例如 0→2π 正向转一圈）；
        无关键帧的属性播放时取默认值。◆ 为当前选中对象的关键帧，点击可跳转。
      </p>
    </div>
  );
}
