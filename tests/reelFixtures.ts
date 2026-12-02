import type { Camera, Setup } from '../src/contract.js';
import { readSetup } from '../src/setup.js';
import { readReel } from '../src/reel.js';
import type { ReelRun } from '../src/reel.js';

export function reelCamera(id: string, view: Camera['view'], width: number): Camera {
  return {
    id, view, xOffset: 0, xPitch: 1, yOffset: 0,
    floor: 10, ceiling: 5100, trust: 1,
    columns: Array.from({ length: width }, () => ({ dark: 100, flat: 2100, variance: 1, enabled: true })),
  };
}

/** 两卷共用的小标定：纵向三抽头卷积，便于验证断带两侧不会互相提供支持。 */
export function reelConfiguration(): Setup {
  return {
    id: 'ReelFilm',
    width: 8,
    stride: 10,
    maximumRows: 12,
    cameras: [
      reelCamera('Direct', 'direct', 8),
      reelCamera('Oblique', 'oblique', 8),
    ],
    background: { radius: 3, minimumPeers: 2, varianceFloor: 1e-6, trimFraction: 0.2 },
    fusion: { disagreement: 0.5, maximumWeight: 1e6, minimumCoverage: 0.4 },
    filters: [
      {
        name: 'Bright', direction: 'bright',
        horizontal: [1], vertical: [1, 1, 1],
        minimumSupport: 0.4, weak: 2, strong: 4, minimumPixels: 2,
      },
    ],
  };
}

const base = 1100;
const hot = 1700;

function uniform(width: number, value = base): number[] {
  return Array.from({ length: width }, () => value);
}

interface SegmentPlan {
  id: string;
  order: number;
  firstTick: number;
  rows: number;
  /** 需要亮响应的局部格点 [x, localRow]。 */
  hot: [number, number][];
}

function scanRows(plan: SegmentPlan, width: number, camera: string) {
  return Array.from({ length: plan.rows }, (_, y) => ({
    tick: plan.firstTick + y * 10,
    counts: uniform(width).map((value, x) =>
      plan.hot.some(([hx, hy]) => hx === x && hy === y) &&
      (camera === 'Direct' || x !== 0) ? hot : value),
    hidden: [] as number[],
  }));
}

/**
 * 两卷计数完全相同（都从 tick 100 起），且边缘（各自最后一行）都有划痕。
 * 录入顺序故意打乱：第二段的读数先登记，模拟旧卷末尾补传线晚到。
 */
export function reelMaterial(): ReelRun {
  const width = 8;
  const plans: SegmentPlan[] = [
    { id: 'RollA', order: 0, firstTick: 100, rows: 6, hot: [[3, 4], [3, 5], [4, 5]] },
    { id: 'RollB', order: 1, firstTick: 100, rows: 6, hot: [[5, 0], [5, 1], [3, 5]] },
  ];
  const scans = ['Oblique', 'Direct'].flatMap(camera =>
    [...plans].reverse().map(plan => ({
      segment: plan.id,
      camera,
      exposure: 1,
      rows: scanRows(plan, width, camera),
    })));
  return {
    id: 'ReelOne',
    setup: 'ReelFilm',
    segments: [...plans].reverse().map(({ id, order, firstTick, rows }) => ({ id, order, firstTick, rows })),
    scans,
    truth: [
      { segment: 'RollA', id: 'EdgeA', filter: 'Bright', x: [3, 5], y: [4, 6], minimumOverlap: 0.3 },
      { segment: 'RollB', id: 'EdgeB', filter: 'Bright', x: [3, 6], y: [5, 6], minimumOverlap: 0.3 },
      { segment: 'RollB', id: 'HeadB', filter: 'Bright', x: [5, 6], y: [0, 2], minimumOverlap: 0.3 },
    ],
  };
}

export function reelSample() {
  const setup = readSetup(reelConfiguration());
  return { setup, reel: readReel(reelMaterial(), setup) };
}
