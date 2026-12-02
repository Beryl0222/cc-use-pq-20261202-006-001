import { identifier, InputError } from './contract.js';
import { buildRegionEvidence } from './evidence.js';
import type { Region } from './regions.js';
import { locateCell } from './reelInspect.js';
import type { ReelInspection } from './reelInspect.js';

export function regionEvidenceReel(result: ReelInspection, filterValue: unknown, regionValue: unknown) {
  const filter = identifier(filterValue, 'filter');
  if (typeof regionValue !== 'string' || !/^[-A-Za-z0-9_]{3,140}$/.test(regionValue)) {
    throw new InputError('region', '区域标识无效');
  }
  const group = result.report.responses.find(item => item.name === filter);
  const region: Region | undefined = group?.regions.find(item => item.id === regionValue);
  if (!region) throw new InputError('region', '当前记录没有这个响应区域');
  const consensus = result.stages.get('consensus')!.field;
  const direct = result.stages.get('direct')!.field;
  const oblique = result.stages.get('oblique')!.field;
  const locate = (row: number) => locateCell(result, row).tick;
  const evidence = buildRegionEvidence(
    region, consensus, direct, oblique,
    new Map([...result.stages].filter(([name]) => name.startsWith('camera:'))
      .map(([name, stage]) => [name.slice('camera:'.length), stage.field])),
    result.report.cameraBits, locate,
  );
  const start = locateCell(result, region.bounds.y[0]);
  const endRow = region.bounds.y[1] - 1;
  const end = locateCell(result, endRow);
  return {
    ...evidence,
    segment: start.segment,
    localBounds: { x: region.bounds.x, y: [start.localRow, end.localRow + 1] },
    firstTick: start.tick,
    endTick: end.tick + result.report.grid.stride,
  };
}
