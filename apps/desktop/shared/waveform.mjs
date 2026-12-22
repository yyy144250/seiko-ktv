/**
 * 波形时间轴的纯计算：峰值、视口夹紧、字幕块命中与拖动。
 * `WaveformTimeline` 负责画布和指针事件；本模块不调用 `window.kana`，不含 React。
 *
 * 时间单位为微秒。拖动后会吸附到 10ms（10000 微秒），最短字幕块 80ms。
 */

/** 字幕块最短时长：80 毫秒。 */
export const MIN_CUE_US = 80_000;
/** 细节波形窗口最短 4 秒。 */
export const MIN_WINDOW_US = 4_000_000;
/** 细节波形默认窗口 16 秒。 */
export const DEFAULT_WINDOW_US = 16_000_000;

/** 把采样切成 `peakCount` 段，每段取绝对值峰值，供画布绘制。 */
export function peaksFromSamples(samples, peakCount) {
  const length = samples?.length ?? 0;
  const count = Math.max(1, Math.min(Math.max(1, peakCount | 0), Math.max(1, length)));
  const peaks = new Float32Array(count);
  if (!length) return peaks;
  const bucket = length / count;
  for (let i = 0; i < count; i++) {
    const start = Math.floor(i * bucket);
    const end = Math.min(length, Math.max(start + 1, Math.floor((i + 1) * bucket)));
    let peak = 0;
    for (let j = start; j < end; j++) {
      const value = Math.abs(samples[j]);
      if (value > peak) peak = value;
    }
    peaks[i] = peak;
  }
  return peaks;
}

/** 多声道按声道数平均混成单声道。 */
export function mixToMono(buffer) {
  const length = buffer.length;
  const mixed = new Float32Array(length);
  const channels = Math.max(1, buffer.numberOfChannels);
  for (let channel = 0; channel < channels; channel++) {
    const data = buffer.getChannelData(channel);
    for (let i = 0; i < length; i++) mixed[i] += data[i] / channels;
  }
  return mixed;
}

/** 把视口起点和窗口长度夹到曲目范围内。 */
export function clampView(startUs, windowUs, durationUs) {
  const duration = Math.max(0, durationUs || 0);
  const window = Math.max(Math.min(MIN_WINDOW_US, duration || MIN_WINDOW_US), Math.min(windowUs || DEFAULT_WINDOW_US, duration || DEFAULT_WINDOW_US));
  const maxStart = Math.max(0, duration - window);
  return {startUs: Math.max(0, Math.min(startUs || 0, maxStart)), durationUs: window || duration || MIN_WINDOW_US};
}

/** 时间映射到画布 x 坐标。 */
export function timeToX(timeUs, viewStartUs, viewDurationUs, width) {
  if (!viewDurationUs || !width) return 0;
  return ((timeUs - viewStartUs) / viewDurationUs) * width;
}

/** 画布 x 坐标映射回时间。 */
export function xToTime(x, viewStartUs, viewDurationUs, width) {
  if (!width) return viewStartUs;
  return viewStartUs + (x / width) * viewDurationUs;
}

/** 拖动边界：不能越过上一句结束或下一句开始。 */
export function neighborBounds(lines, index, durationUs) {
  const previous = lines[index - 1];
  const next = lines[index + 1];
  return {
    minStartUs: Number.isSafeInteger(previous?.endUs) ? previous.endUs : 0,
    maxEndUs: Number.isSafeInteger(next?.startUs) ? next.startUs : durationUs,
  };
}

/**
 * 应用字幕块拖动。`move` 平移整句并保持时长；`start`/`end` 只改一端。
 * 结果夹在邻居边界内，并吸附到 10ms。
 */
export function applyCueDrag({mode, startUs, endUs, deltaUs, minStartUs = 0, maxEndUs}) {
  const minDur = MIN_CUE_US;
  let start = startUs, end = endUs;
  if (mode === 'move') {
    const duration = Math.max(minDur, endUs - startUs);
    start = startUs + deltaUs;
    end = start + duration;
    if (start < minStartUs) {
      start = minStartUs;
      end = start + duration;
    }
    if (end > maxEndUs) {
      end = maxEndUs;
      start = end - duration;
    }
    if (start < minStartUs) start = minStartUs;
    if (end - start < minDur) end = Math.min(maxEndUs, start + minDur);
  } else if (mode === 'start') {
    start = Math.min(endUs - minDur, Math.max(minStartUs, startUs + deltaUs));
    end = endUs;
  } else if (mode === 'end') {
    start = startUs;
    end = Math.max(startUs + minDur, Math.min(maxEndUs, endUs + deltaUs));
  }
  const snap = value => Math.round(value / 10_000) * 10_000;
  start = snap(start);
  end = Math.max(start + minDur, snap(end));
  if (start < minStartUs) {
    start = minStartUs;
    end = Math.max(end, start + minDur);
  }
  if (end > maxEndUs) {
    end = maxEndUs;
    start = Math.min(start, end - minDur);
  }
  return {startUs: Math.round(start), endUs: Math.round(end)};
}

/**
 * 命中测试：从后往前找字幕块。靠近左右边缘 `handlePx` 像素视为改起点/终点，
 * 中间视为整块移动。
 */
export function hitTestCue(x, cues, handlePx = 8) {
  for (let i = cues.length - 1; i >= 0; i--) {
    const cue = cues[i];
    if (x < cue.left - 1 || x > cue.right + 1) continue;
    if (x <= cue.left + handlePx) return {index: cue.index, mode: 'start'};
    if (x >= cue.right - handlePx) return {index: cue.index, mode: 'end'};
    return {index: cue.index, mode: 'move'};
  }
  return null;
}

/** 当前视口内可见的字幕块及其左右像素坐标。无效时间的行会被跳过。 */
export function visibleCues(lines, viewStartUs, viewDurationUs, width) {
  const viewEndUs = viewStartUs + viewDurationUs;
  return lines.flatMap((line, index) => {
    if (!Number.isSafeInteger(line.startUs) || !Number.isSafeInteger(line.endUs) || line.startUs >= line.endUs) return [];
    if (line.endUs < viewStartUs || line.startUs > viewEndUs) return [];
    return [{
      index,
      id: line.id,
      surface: line.surface,
      left: timeToX(line.startUs, viewStartUs, viewDurationUs, width),
      right: timeToX(line.endUs, viewStartUs, viewDurationUs, width),
    }];
  });
}
