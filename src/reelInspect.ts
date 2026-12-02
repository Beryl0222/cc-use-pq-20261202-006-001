import type { Setup, Strip } from './contract.js';
import { InputError } from './contract.js';
import type { Field } from './field.js';
import { createField } from './field.js';
import { inspect, readWindow } from './inspect.js';
import type { Inspection, Stage } from './inspect.js';
import type { Region } from './regions.js';
import type { MarkResult, Metrics } from './metrics.js';
import type { ReelRun, ReelSegment } from './reel.js';
import { segmentStrip } from './reel.js';

export const reelPipeline = 'optical-reel-v1';

interface SegmentInspection {
  segment: ReelSegment;
  offset: number;
  local: Inspection;
}

export interface ReelMarkResult extends MarkResult {
  segment: string;
}

export interface ReelMetrics extends Omit<Metrics, 'marks'> {
  marks: ReelMarkResult[];
}

export interface ReelResponse {
  name: string;
  direction: 'bright' | 'dark';
  regions: Region[];
  measurement: ReelMetrics;
}

export interface ReelReport {
  kind: 'reel';
  pipeline: string;
  setup: string;
  reel: string;
  grid: { width: number; rows: number; firstTick: number; stride: number };
  segments: {
    id: string;
    order: number;
    firstTick: number;
    rows: number;
    offset: number;
    tickRange: [number, number];
  }[];
  /** 卷段断带：row 是下一卷段首行在整次检测网格中的全局行号。 */
  seams: { afterSegment: string; row: number; tick: number }[];
  cameraBits: { id: string; view: 'direct' | 'oblique'; bit: number }[];
  cameras: { segment: string; id: string; calibration: unknown; registration: unknown }[];
  opticalAgreement: Inspection['report']['opticalAgreement'];
  stages: { name: string; total: number; available: number; fraction: number;
    meanCoverage: number; reasonCounts: Record<string, number> }[];
  responses: ReelResponse[];
}

export interface ReelInspection {
  report: ReelReport;
  stages: Map<string, Stage>;
  parts: SegmentInspection[];
  /** 每个全局行所属的卷段下标，行位置按生产次序稳定排列。 */
  segmentIndexOfRow: Int32Array;
}

function emptyStage(width: number, rows: number, template: Stage | undefined): Stage {
  const field = createField(width, rows);
  return {
    field,
    unit: template?.unit ?? 'intensity',
    score: template ? new Float64Array(field.values.length) : undefined,
    peers: template ? new Uint8Array(field.values.length) : undefined,
  };
}

/** 逐卷段拼接同一阶段；段与段之间不复制任何支持，断带天然隔离卷积与连通。 */
function stackStage(setup: Setup, totalRows: number, name: string, parts: SegmentInspection[]): Stage {
  const template = parts[0].local.stages.get(name);
  const stacked = emptyStage(setup.width, totalRows, template);
  for (const { offset, local } of parts) {
    const stage = local.stages.get(name);
    if (!stage) continue;
    const source = stage.field;
    for (let y = 0; y < source.rows; y++) {
      for (let x = 0; x < setup.width; x++) {
        const from = y * setup.width + x;
        const to = (offset + y) * setup.width + x;
        stacked.field.values[to] = source.values[from];
        stacked.field.variance[to] = source.variance[from];
        stacked.field.coverage[to] = source.coverage[from];
        stacked.field.available[to] = source.available[from];
        stacked.field.reason[to] = source.reason[from];
        stacked.field.cameras[to] = source.cameras[from];
        if (stage.score) stacked.score![to] = stage.score[from];
        if (stage.peers) stacked.peers![to] = stage.peers[from];
      }
    }
  }
  return stacked;
}

function globalizeRegion(region: Region, filter: string, part: SegmentInspection): Region {
  const localStart = Number(region.id.slice(filter.length + 1));
  const shift = (rect: Region['bounds']): Region['bounds'] => ({
    x: rect.x,
    y: [rect.y[0] + part.offset, rect.y[1] + part.offset],
  });
  return {
    ...region,
    id: filter + '-' + part.segment.id + '-' + localStart,
    bounds: shift(region.bounds),
    peak: { ...region.peak, y: region.peak.y + part.offset },
    center: { ...region.center, y: region.center.y + part.offset },
    spans: region.spans.map(span => ({ ...span, row: span.row + part.offset })),
  };
}

function emptyMetrics(): ReelMetrics {
  return {
    annotated: 0, observable: 0, matched: 0, missed: 0, unobservable: 0,
    unmatchedRegions: [], recall: null, marks: [],
  };
}

export function inspectReel(setup: Setup, reel: ReelRun): ReelInspection {
  if (setup.id !== reel.setup) throw new InputError('reel.setup', '检测与标定不匹配');
  const parts: SegmentInspection[] = [];
  let offset = 0;
  for (const segment of reel.segments) {
    const strip = segmentStrip(setup, reel, segment) as Strip;
    const local = inspect(setup, strip);
    parts.push({ segment, offset, local });
    offset += segment.rows;
  }
  const totalRows = offset;
  const stageNames = [...new Set(parts.flatMap(part => [...part.local.stages.keys()]))];
  const stages = new Map<string, Stage>(
    stageNames.map(name => [name, stackStage(setup, totalRows, name, parts)]),
  );
  const segmentIndexOfRow = new Int32Array(totalRows);
  for (const [index, part] of parts.entries()) {
    segmentIndexOfRow.fill(index, part.offset, part.offset + part.segment.rows);
  }
  const responses: ReelResponse[] = setup.filters.map((filter, filterIndex) => {
    const regions: Region[] = [];
    const measurement = emptyMetrics();
    for (const part of parts) {
      const local = part.local.report.responses[filterIndex];
      const idMap = new Map<string, string>();
      for (const region of local.regions) {
        const globalized = globalizeRegion(region, filter.name, part);
        idMap.set(region.id, globalized.id);
        regions.push(globalized);
      }
      const localMetrics = local.measurement;
      measurement.annotated += localMetrics.annotated;
      measurement.observable += localMetrics.observable;
      measurement.matched += localMetrics.matched;
      measurement.missed += localMetrics.missed;
      measurement.unobservable += localMetrics.unobservable;
      measurement.unmatchedRegions.push(
        ...localMetrics.unmatchedRegions.map(id => idMap.get(id) ?? id),
      );
      for (const mark of localMetrics.marks) {
        measurement.marks.push({
          ...mark,
          segment: part.segment.id,
          region: mark.region ? idMap.get(mark.region) ?? null : null,
        });
      }
    }
    measurement.recall = measurement.observable === 0 ? null
      : measurement.matched / measurement.observable;
    return { name: filter.name, direction: filter.direction, regions, measurement };
  });
  const firstSegment = reel.segments[0];
  const seams: ReelReport['seams'] = [];
  for (let i = 0; i < parts.length - 1; i++) {
    const row = parts[i + 1].offset;
    seams.push({ afterSegment: parts[i].segment.id, row, tick: parts[i + 1].segment.firstTick });
  }
  const report: ReelReport = {
    kind: 'reel',
    pipeline: reelPipeline,
    setup: setup.id,
    reel: reel.id,
    grid: { width: setup.width, rows: totalRows, firstTick: firstSegment.firstTick, stride: setup.stride },
    segments: parts.map(part => ({
      id: part.segment.id,
      order: part.segment.order,
      firstTick: part.segment.firstTick,
      rows: part.segment.rows,
      offset: part.offset,
      tickRange: [part.segment.firstTick, part.segment.firstTick + part.segment.rows * setup.stride],
    })),
    seams,
    cameraBits: parts[0].local.report.cameraBits,
    cameras: parts.flatMap(part => part.local.report.cameras.map(entry => ({
      segment: part.segment.id, ...entry,
    }))),
    opticalAgreement: {
      paired: parts.reduce((sum, part) => sum + part.local.report.opticalAgreement.paired, 0),
      disputed: parts.reduce((sum, part) => sum + part.local.report.opticalAgreement.disputed, 0),
      columns: parts[0].local.report.opticalAgreement.columns.map((column, x) => {
        const merge = (key: keyof typeof column) =>
          parts.reduce((sum, part) => sum + part.local.report.opticalAgreement.columns[x][key], 0);
        return {
          x,
          directOnly: merge('directOnly'),
          obliqueOnly: merge('obliqueOnly'),
          agreed: merge('agreed'),
          disputed: merge('disputed'),
          unavailable: merge('unavailable'),
          changes: merge('changes'),
          longestGap: Math.max(...parts.map(part => part.local.report.opticalAgreement.columns[x].longestGap)),
        };
      }),
    },
    stages: [...stages].map(([name, entry]) => {
      const { field } = entry;
      const total = field.values.length;
      let available = 0;
      let coverage = 0;
      for (let i = 0; i < total; i++) {
        available += field.available[i];
        coverage += field.coverage[i];
      }
      return {
        name, total, available, fraction: available / total,
        meanCoverage: coverage / total,
        reasonCounts: summarizeReasons(field),
      };
    }),
    responses,
  };
  return { report, stages, parts, segmentIndexOfRow };
}

function summarizeReasons(field: Field): Record<string, number> {
  const names = ['disabled', 'hidden', 'tooDark', 'saturated', 'gap', 'coverage',
    'disagreement', 'background', 'filter'];
  const counts = Object.fromEntries(names.map(name => [name, 0]));
  for (let i = 0; i < field.values.length; i++) {
    const reason = field.reason[i];
    names.forEach((name, bit) => {
      if (reason & (1 << bit)) counts[name]++;
    });
  }
  return counts;
}

export interface CellLocator {
  segment: string;
  localRow: number;
  tick: number;
}

export function locateCell(result: ReelInspection, globalRow: number): CellLocator {
  const index = result.segmentIndexOfRow[globalRow];
  const part = result.parts[index];
  const localRow = globalRow - part.offset;
  return {
    segment: part.segment.id,
    localRow,
    tick: part.segment.firstTick + localRow * result.report.grid.stride,
  };
}

export function tileReel(result: ReelInspection, name: string, rawWindow: unknown) {
  const stage = result.stages.get(name);
  if (!stage) throw new InputError('stage', '没有这一计算阶段');
  const { field } = stage;
  const window = readWindow(rawWindow, field);
  const { stride } = result.report.grid;
  const rows = [];
  for (let y = window.top; y < window.top + window.height; y++) {
    const cells = [];
    const locator = locateCell(result, y);
    for (let x = window.left; x < window.left + window.width; x++) {
      const i = y * field.width + x;
      cells.push({
        x,
        y,
        segment: locator.segment,
        localRow: locator.localRow,
        tick: locator.tick,
        value: field.available[i] ? field.values[i] : null,
        variance: field.available[i] ? field.variance[i] : null,
        coverage: field.coverage[i],
        cameraMask: field.cameras[i],
        reason: field.reason[i],
        score: field.available[i] ? stage.score?.[i] ?? null : null,
        backgroundPeers: stage.peers?.[i] ?? null,
      });
    }
    rows.push(cells);
  }
  const seams = result.report.seams
    .filter(seam => seam.row > window.top && seam.row <= window.top + window.height)
    .map(seam => ({ ...seam, stride }));
  return { stage: name, unit: stage.unit, window, seams, rows };
}
