import {
  bounds, finite, identifier, integer, maxRows, object, sequence, strict, unique, InputError,
} from './contract.js';
import type { Camera, CameraScan, SensorRow, Setup, TruthMark } from './contract.js';

const largestTick = 1_000_000_000_000;
export const reelMaxSegments = 32;
export const reelMaxScans = 256;
export const reelMaxTruth = 512;

/** 一次检测中的一个物理卷段：按生产次序登记，各自拥有独立的编码计数范围。 */
export interface ReelSegment {
  id: string;
  order: number;
  firstTick: number;
  rows: number;
}

/** 卷段化的相机读数。segment 是强制的段标识，读数必须落在该段的计数范围内。 */
export interface ReelScan extends CameraScan {
  segment: string;
}

/** 指向所在卷段的人工标注，坐标使用该段自己的局部网格。 */
export interface ReelTruth extends TruthMark {
  segment: string;
}

/** 一次检测接收的多个卷段；录入顺序可乱，生产次序由 segment.order 固定。 */
export interface ReelRun {
  id: string;
  setup: string;
  segments: ReelSegment[];
  scans: ReelScan[];
  truth: ReelTruth[];
}

export function reelReference(input: unknown): string {
  return identifier(object(input, 'reel').setup, 'reel.setup');
}

function readSensorRow(input: unknown, field: string, camera: Camera,
  segment: ReelSegment, stride: number): SensorRow {
  const data = object(input, field);
  strict(data, field, ['tick', 'counts', 'hidden']);
  const width = camera.columns.length;
  const hidden = unique(
    sequence(data.hidden ?? [], field + '.hidden', 0, width, (v, f) => integer(v, f, 0, width - 1)),
    index => index,
    field + '.hidden',
  ).sort((a, b) => a - b);
  const tick = integer(data.tick, field + '.tick', -largestTick, largestTick);
  const rangeEnd = segment.firstTick + segment.rows * stride;
  if (tick < segment.firstTick || tick >= rangeEnd) {
    throw new InputError(field + '.tick', '读数 ' + tick + ' 落在卷段 ' + segment.id +
      ' 的计数范围 [' + segment.firstTick + ', ' + rangeEnd + ') 之外，不能自动归入最近的卷');
  }
  return {
    tick,
    counts: sequence(data.counts, field + '.counts', width, width, (v, f) => integer(v, f, 0, 65535)),
    hidden,
  };
}

function readReelScan(input: unknown, field: string, setup: Setup,
  segments: ReadonlyMap<string, ReelSegment>): ReelScan {
  const data = object(input, field);
  strict(data, field, ['segment', 'camera', 'exposure', 'rows']);
  if (data.segment === undefined || data.segment === null) {
    throw new InputError(field + '.segment', '缺少卷段标识，读数不能自动归入最近的卷');
  }
  const segmentId = identifier(data.segment, field + '.segment');
  const segment = segments.get(segmentId);
  if (!segment) {
    throw new InputError(field + '.segment', '没有登记这个卷段，读数不能自动归入最近的卷');
  }
  const cameraId = identifier(data.camera, field + '.camera');
  const camera = setup.cameras.find(value => value.id === cameraId);
  if (!camera) {
    throw new InputError(field + '.camera', '相机没有标定');
  }
  const rows = unique(
    sequence(data.rows, field + '.rows', 0, maxRows * 2,
      (v, f) => readSensorRow(v, f, camera, segment, setup.stride)),
    row => row.tick,
    field + '.rows',
  ).sort((a, b) => a.tick - b.tick);
  return { segment: segmentId, camera: cameraId, exposure: finite(data.exposure, field + '.exposure', 0.01, 100), rows };
}

function readReelTruth(input: unknown, field: string, setup: Setup,
  segments: ReadonlyMap<string, ReelSegment>): ReelTruth {
  const data = object(input, field);
  strict(data, field, ['segment', 'id', 'filter', 'x', 'y', 'minimumOverlap']);
  if (data.segment === undefined || data.segment === null) {
    throw new InputError(field + '.segment', '缺少卷段标识，标注不能自动归入最近的卷');
  }
  const segmentId = identifier(data.segment, field + '.segment');
  const segment = segments.get(segmentId);
  if (!segment) {
    throw new InputError(field + '.segment', '没有登记这个卷段，标注不能自动归入最近的卷');
  }
  const filter = identifier(data.filter, field + '.filter');
  if (!setup.filters.some(value => value.name === filter)) {
    throw new InputError(field + '.filter', '没有这一响应类型');
  }
  return {
    segment: segmentId,
    id: identifier(data.id, field + '.id'),
    filter,
    x: bounds(data.x, field + '.x', 0, setup.width),
    y: bounds(data.y, field + '.y', 0, segment.rows),
    minimumOverlap: finite(data.minimumOverlap, field + '.minimumOverlap', 0.01, 1),
  };
}

function readSegment(input: unknown, field: string, setup: Setup): ReelSegment {
  const data = object(input, field);
  strict(data, field, ['id', 'order', 'firstTick', 'rows']);
  const rows = integer(data.rows, field + '.rows', 1, setup.maximumRows);
  const firstTick = integer(data.firstTick, field + '.firstTick', -largestTick, largestTick);
  if (firstTick + rows * setup.stride > largestTick) {
    throw new InputError(field + '.rows', '最后一个网格边界超出编码计数范围');
  }
  return {
    id: identifier(data.id, field + '.id'),
    order: integer(data.order, field + '.order', 0, 1_000_000),
    firstTick,
    rows,
  };
}

export function readReel(input: unknown, setup: Setup): ReelRun {
  const data = object(input, 'reel');
  strict(data, 'reel', ['id', 'setup', 'segments', 'scans', 'truth']);
  if (data.setup !== setup.id) {
    throw new InputError('reel.setup', '检测与标定不匹配');
  }
  const segments = unique(
    sequence(data.segments, 'reel.segments', 1, reelMaxSegments, (value, field) => readSegment(value, field, setup)),
    segment => segment.id,
    'reel.segments',
  );
  unique(segments, segment => segment.order, 'reel.segments');
  const totalRows = segments.reduce((sum, segment) => sum + segment.rows, 0);
  if (setup.width * totalRows > 131_072) {
    throw new InputError('reel.segments', '整次检测的拼接网格超出计算容量');
  }
  const byId = new Map(segments.map(segment => [segment.id, segment]));
  // 生产次序只由登记的 order 决定；录入数组顺序不参与任何坐标或读数含义。
  segments.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id, 'en'));
  const scans = unique(
    sequence(data.scans, 'reel.scans', 1, reelMaxScans, (value, field) => readReelScan(value, field, setup, byId)),
    scan => scan.segment + '#' + scan.camera,
    'reel.scans',
  ).sort((a, b) =>
    byId.get(a.segment)!.order - byId.get(b.segment)!.order ||
    a.camera.localeCompare(b.camera, 'en'));
  const truth = unique(
    sequence(data.truth ?? [], 'reel.truth', 0, reelMaxTruth, (value, field) => readReelTruth(value, field, setup, byId)),
    mark => mark.segment + '#' + mark.id,
    'reel.truth',
  ).sort((a, b) =>
    byId.get(a.segment)!.order - byId.get(b.segment)!.order ||
    a.id.localeCompare(b.id, 'en'));
  return { id: identifier(data.id, 'reel.id'), setup: setup.id, segments, scans, truth };
}

/** 把一次检测的某个卷段还原成单段算子可消费的 Strip 形状。 */
export function segmentStrip(setup: Setup, reel: ReelRun, segment: ReelSegment) {
  return {
    id: reel.id + ':' + segment.id,
    setup: setup.id,
    firstTick: segment.firstTick,
    rows: segment.rows,
    scans: reel.scans.filter(scan => scan.segment === segment.id)
      .map(({ camera, exposure, rows }) => ({ camera, exposure, rows })),
    truth: reel.truth.filter(mark => mark.segment === segment.id)
      .map(({ id, filter, x, y, minimumOverlap }) => ({ id, filter, x, y, minimumOverlap })),
  };
}
