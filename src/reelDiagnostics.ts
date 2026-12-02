import { opticalDiagnostics } from './diagnostics.js';
import { locateCell } from './reelInspect.js';
import type { ReelInspection } from './reelInspect.js';

/** 复用单段诊断算子，但编码位置按每个全局行所在卷段各自的 firstTick 解析。 */
export function opticalDiagnosticsReel(result: ReelInspection, config: unknown) {
  return opticalDiagnostics(result, config, row => locateCell(result, row).tick);
}
