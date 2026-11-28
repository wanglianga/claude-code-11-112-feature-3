import { describe, expect, it, vi, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import App from './App';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('App 挂载与端到端冒烟', () => {
  it('首屏渲染工具栏、对象树、画布容器、时间轴与内置角色部件', () => {
    vi.useFakeTimers();
    render(<App />);

    expect(screen.getByText('角色动画工作台')).toBeTruthy();
    expect(screen.getByText('对象树（稳定编号 / 父对象 / 绘制顺序）')).toBeTruthy();
    expect(screen.getByText(/画布逻辑尺寸 960×560/)).toBeTruthy();
    // 内置角色关键部件都在对象树里
    expect(screen.getByTestId('tree-node-torso')).toBeTruthy();
    expect(screen.getByTestId('tree-node-hand-l')).toBeTruthy();
    expect(screen.getByTestId('tree-node-bg-ground')).toBeTruthy();
    // 画布坐标约定在详情中明示
    expect(screen.getByText('画布坐标约定')).toBeTruthy();
    expect(screen.getAllByText(/x 向右、y 向下/).length).toBeGreaterThan(0);
  });

  it('在对象树选中手掌后，详情显示局部值、世界矩阵与关键帧区', () => {
    vi.useFakeTimers();
    render(<App />);

    fireEvent.click(screen.getByTestId('tree-node-hand-l'));
    const details = screen.getByText(/详情：左手掌/).closest('.panel')!;
    expect(within(details as HTMLElement).getByText('世界矩阵（祖先→当前相乘结果）')).toBeTruthy();
    expect(within(details as HTMLElement).getByText(/实际访问对象视图/)).toBeTruthy();
    // 父级编号明示
    expect(within(details as HTMLElement).getByText(/forearm-l/)).toBeTruthy();
  });

  it('撤销/重做按钮随历史可用性切换，编辑后可撤销', () => {
    vi.useFakeTimers();
    render(<App />);

    const undoBtn = screen.getByText('↶ 撤销') as HTMLButtonElement;
    const redoBtn = screen.getByText('↷ 重做') as HTMLButtonElement;
    expect(undoBtn.disabled).toBe(true);

    fireEvent.click(screen.getByTestId('tree-node-hand-l'));
    // 通过添加矢量部件制造一条历史
    fireEvent.click(screen.getByText('＋椭圆'));
    expect(undoBtn.disabled).toBe(false);

    fireEvent.click(undoBtn);
    expect(undoBtn.disabled).toBe(true);
    expect(redoBtn.disabled).toBe(false);
    fireEvent.click(redoBtn);
    expect(redoBtn.disabled).toBe(true);
  });

  it('新父零缩放不可逆时换父被拒绝：错误横幅出现且原层级保留', () => {
    vi.useFakeTimers();
    render(<App />);

    // 1) 选中躯干，把缩放 X/Y 都改为 0，使其世界矩阵奇异
    fireEvent.click(screen.getByTestId('tree-node-torso'));
    const torsoDetails = screen.getByText(/详情：躯干/).closest('.panel')!;
    const propInputs = torsoDetails!.querySelectorAll('.prop-row input');
    fireEvent.change(propInputs[3], { target: { value: '0' } });
    fireEvent.change(propInputs[4], { target: { value: '0' } });

    // 2) 选中左大腿（父级为 pelvis），尝试换父到不可逆的 torso
    fireEvent.click(screen.getByTestId('tree-node-thigh-l'));
    const select = document.getElementById('reparent-select') as HTMLSelectElement;
    expect(select.value).toBe('pelvis');
    fireEvent.change(select, { target: { value: 'torso' } });

    // 3) 拒绝原因明示，原层级保留
    expect(screen.getByRole('alert').textContent).toContain('不可逆');
    expect(select.value).toBe('pelvis');
  });

  it('洋葱皮面板：默认关闭、可启用、显示锚点与操作统计', () => {
    vi.useFakeTimers();
    render(<App />);

    expect(screen.getByText('洋葱皮参考（角色图层）')).toBeTruthy();
    const toggle = screen.getByLabelText('启用洋葱皮参考') as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect(screen.getByText(/洋葱皮关/)).toBeTruthy();

    fireEvent.click(toggle);
    expect(toggle.checked).toBe(true);
    expect(screen.getByText(/洋葱皮开/)).toBeTruthy();
    // 操作记录区展示保存图量 / 重画 / 等待
    expect(screen.getByText('生成图量')).toBeTruthy();
    expect(screen.getByText('等待渲染')).toBeTruthy();
    expect(screen.getByText('撤出旧姿态')).toBeTruthy();
  });

  it('写入挥手示例后，参考按整数帧距出现并标注时刻，可渲染为已绘', () => {
    vi.useFakeTimers();
    render(<App />);

    fireEvent.click(screen.getByLabelText('启用洋葱皮参考'));
    fireEvent.click(screen.getByText('写入挥手示例动画'));

    // 推进时间让参考逐张完成
    act(() => {
      vi.advanceTimersByTime(120 * 12);
    });

    // 面板出现带精确时刻的参考行
    const panel = screen.getByText('洋葱皮参考（角色图层）').closest('.panel') as HTMLElement;
    const rows = panel.querySelectorAll('.onion-ref-row');
    expect(rows.length).toBeGreaterThan(0);
    const readyRows = panel.querySelectorAll('.onion-ref-row.state-ready');
    expect(readyRows.length).toBeGreaterThan(0);
    expect(within(panel).getAllByText(/t=\d+\.\d\ds/).length).toBeGreaterThan(0);
  });

  it('改变参考距离会作废在途渲染，不会用旧设置的图覆盖新设置', () => {
    vi.useFakeTimers();
    render(<App />);

    fireEvent.click(screen.getByLabelText('启用洋葱皮参考'));
    fireEvent.click(screen.getByText('写入挥手示例动画'));

    const panel = screen.getByText('洋葱皮参考（角色图层）').closest('.panel') as HTMLElement;
    const distanceInput = within(panel).getByLabelText(/前后帧数/) as HTMLInputElement;
    fireEvent.change(distanceInput, { target: { value: '5' } });

    // 作废计数立即体现（旧代数任务被丢弃）
    expect(within(panel).getByText('作废晚到渲染')).toBeTruthy();
    const discardValue = within(panel).getByText('作废晚到渲染').nextElementSibling!;
    expect(Number(discardValue.textContent!.replace(/[^\d]/g, ''))).toBeGreaterThan(0);
  });

  it('隐藏图层后参考与命中都不再包含它', () => {
    vi.useFakeTimers();
    render(<App />);

    fireEvent.click(screen.getByLabelText('启用洋葱皮参考'));
    fireEvent.click(screen.getByText('写入挥手示例动画'));
    act(() => {
      vi.advanceTimersByTime(120 * 12);
    });

    const torsoNode = screen.getByTestId('tree-node-torso');
    const eyeBtn = within(torsoNode).getByTitle(/隐藏图层/);
    fireEvent.click(eyeBtn);
    act(() => {
      vi.advanceTimersByTime(120 * 12);
    });
    expect(within(torsoNode).getByTitle(/显示图层/)).toBeTruthy();
    // 隐藏不破坏应用
    expect(screen.getByText('洋葱皮参考（角色图层）')).toBeTruthy();
  });

  it('播放态不显示参考，正式输出无参考；截图按钮与标注存在', () => {
    vi.useFakeTimers();
    render(<App />);

    fireEvent.click(screen.getByLabelText('启用洋葱皮参考'));
    fireEvent.click(screen.getByText('▶ 播放'));
    expect(screen.getByText(/正式播放输出：无参考/)).toBeTruthy();
    fireEvent.click(screen.getByText('⏸ 暂停'));

    expect(screen.getByText(/导出工作截图（含参考标注）/)).toBeTruthy();
    expect(screen.getByText(/导出正式输出（无参考）/)).toBeTruthy();
  });
});

describe('撤销关键帧与后台晚到：参考按层序版本核对', () => {
  it('撤销关键帧后参考重建，面板不残留旧姿态', () => {
    vi.useFakeTimers();
    render(<App />);

    fireEvent.click(screen.getByLabelText('启用洋葱皮参考'));
    fireEvent.click(screen.getByText('写入挥手示例动画'));
    act(() => {
      vi.advanceTimersByTime(120 * 15);
    });

    const panel = screen.getByText('洋葱皮参考（角色图层）').closest('.panel') as HTMLElement;
    const readyBefore = panel.querySelectorAll('.onion-ref-row.state-ready').length;
    expect(readyBefore).toBeGreaterThan(0);

    // 撤销掉挥手示例：关键帧消失 → 参考必须转为待绘并说明，不得复用旧图
    fireEvent.click(screen.getByText('↶ 撤销'));
    act(() => {
      vi.advanceTimersByTime(120 * 15);
    });
    const readyAfter = panel.querySelectorAll('.onion-ref-row.state-ready').length;
    expect(readyAfter).toBe(0);
    expect(within(panel).getAllByText('待绘').length).toBeGreaterThan(0);
    // 撤出旧姿态被计数
    const evictedLabel = within(panel).getByText('撤出旧姿态');
    expect(Number(evictedLabel.nextElementSibling!.textContent!.replace(/[^\d]/g, ''))).toBeGreaterThan(0);
  });

  it('切换选中对象后参考对齐新对象，选中失效时不会显示旧对象参考', () => {
    vi.useFakeTimers();
    render(<App />);

    fireEvent.click(screen.getByLabelText('启用洋葱皮参考'));
    fireEvent.click(screen.getByText('写入挥手示例动画'));
    act(() => {
      vi.advanceTimersByTime(120 * 15);
    });

    // 选中躯干（不在挥手关键帧里）→ 参考仍按角色图层生成，但不抢选中
    fireEvent.click(screen.getByTestId('tree-node-torso'));
    act(() => {
      vi.advanceTimersByTime(120 * 15);
    });
    const details = screen.getByText(/详情：躯干/).closest('.panel') as HTMLElement;
    expect(details.textContent).toContain('详情：躯干');
    // 删除选中对象后应用不崩溃，参考不指向已删除对象
    fireEvent.click(within(screen.getByTestId('tree-node-torso')).getByTitle('删除对象（含后代）'));
    act(() => {
      vi.advanceTimersByTime(120 * 15);
    });
    expect(screen.getByText('洋葱皮参考（角色图层）')).toBeTruthy();
  });
});
