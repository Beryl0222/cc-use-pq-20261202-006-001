import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { inspectReel, locateCell, tileReel, reelPipeline } from '../src/reelInspect.js';
import { readReel } from '../src/reel.js';
import type { ReelRun } from '../src/reel.js';
import { point, Reason } from '../src/field.js';
import { calibrate } from '../src/calibration.js';
import { registerScan } from '../src/projection.js';
import { regionEvidenceReel } from '../src/reelEvidence.js';
import { opticalDiagnosticsReel } from '../src/reelDiagnostics.js';
import { createInspectionServer } from '../src/http.js';
import { InspectionStore, IntegrityFailure } from '../src/store.js';
import { reelConfiguration, reelMaterial, reelSample } from './reelFixtures.js';
import { configuration, material } from './fixtures.js';

test('乱序录入被规范化：生产次序与同段读数含义不随登记顺序变化', () => {
  const setup = reelConfiguration();
  const shuffled = reelMaterial();
  const canonical = readReel(shuffled, setup);
  // 段按 order 排列，即使输入数组中 RollB 在前
  assert.deepEqual(canonical.segments.map(s => s.id), ['RollA', 'RollB']);
  assert.deepEqual(canonical.scans.map(s => [s.segment, s.camera]), [
    ['RollA', 'Direct'], ['RollA', 'Oblique'], ['RollB', 'Direct'], ['RollB', 'Oblique'],
  ]);
  const reversed = readReel({
    ...shuffled,
    segments: [...shuffled.segments].reverse(),
    scans: [...shuffled.scans].reverse().map(scan => ({
      ...scan, rows: [...scan.rows].reverse(),
    })),
    truth: [...shuffled.truth].reverse(),
  }, setup);
  assert.deepEqual(reversed, canonical);
});

test('缺少段标识、未知段或超出该段计数范围的读数一律拒绝，不自动归到最近的卷', () => {
  const setup = reelConfiguration();
  const raw: ReelRun = reelMaterial();
  const missing = structuredClone(raw);
  delete (missing.scans[0] as { segment?: string }).segment;
  assert.throws(() => readReel(missing, setup), /segment/);
  const unknown = structuredClone(raw);
  unknown.scans[0].segment = 'RollC';
  assert.throws(() => readReel(unknown, setup), /没有登记这个卷段/);
  const outOfRange = structuredClone(raw);
  outOfRange.scans.find(s => s.segment === 'RollA')!.rows[0].tick = 160;
  assert.throws(() => readReel(outOfRange, setup), /计数范围/);
  // RollB 自身的 160 是合法的，因为两段计数范围独立
  const inside = structuredClone(raw);
  inside.scans.find(s => s.segment === 'RollB')!.rows[0].tick = 100;
  assert.doesNotThrow(() => readReel(inside, setup));
  const unknownTruth = structuredClone(raw);
  unknownTruth.truth[0].segment = 'Ghost';
  assert.throws(() => readReel(unknownTruth, setup), /没有登记这个卷段/);
});

test('同一计数可分属两卷，但同段同相机重复计数仍被拒绝', () => {
  const setup = reelConfiguration();
  const raw: ReelRun = reelMaterial();
  assert.equal(raw.segments[0].firstTick, raw.segments[1].firstTick);
  const duplicate = structuredClone(raw);
  const scan = duplicate.scans.find(s => s.segment === 'RollA' && s.camera === 'Direct')!;
  scan.rows.push({ ...scan.rows[0] });
  assert.throws(() => readReel(duplicate, setup), /重复/);
  // 两段各有 tick=100 的读数，互不冲突
  assert.doesNotThrow(() => readReel(raw, setup));
});

test('每段独立检测：断带两侧同方向强响应是两个独立区域，互不提供卷积支持', () => {
  const { setup, reel } = reelSample();
  const result = inspectReel(setup, reel);
  const [group] = result.report.responses;
  const segmentOf = (globalRow: number) =>
    result.parts.find(p => globalRow >= p.offset && globalRow < p.offset + p.segment.rows)!.segment.id;
  const segments = new Set(group.regions.map(r => segmentOf(r.bounds.y[0])));
  // 两个卷段都有边缘划痕，且没有任何区域跨过断带（全局行 6）
  assert.deepEqual([...segments].sort(), ['RollA', 'RollB']);
  for (const region of group.regions) {
    assert.ok(region.bounds.y[1] <= 6 || region.bounds.y[0] >= 6, '区域跨越了断带');
    assert.match(region.id, /^Bright-(RollA|RollB)-\d+$/);
  }
  const seam = result.report.seams[0];
  assert.deepEqual(seam, { afterSegment: 'RollA', row: 6, tick: 100 });
  // 断带两侧各自最末/首行的响应都来自本段，强响应不会接上另一卷的弱响应
  const responseField = result.stages.get('response:Bright')!.field;
  assert.ok(point(responseField, 3, 5).value !== null);
  assert.ok(point(responseField, 5, 6).value !== null);

  // 量化隔离：把两卷的读数内容整体互换（段标识、相机配对与生产次序保持不变），
  // 每段在自己局部坐标上的响应必须等于互换前另一卷的局部响应，证明跨段样本不提供任何支持。
  const swappedMaterial = reelMaterial();
  const rowsOf = (segment: string, camera: string) =>
    swappedMaterial.scans.find(s => s.segment === segment && s.camera === camera)!.rows;
  const cameras = ['Direct', 'Oblique'];
  for (const camera of cameras) {
    const a = rowsOf('RollA', camera);
    const b = rowsOf('RollB', camera);
    const snapshotA = structuredClone(a);
    const snapshotB = structuredClone(b);
    a.splice(0, a.length, ...snapshotB);
    b.splice(0, b.length, ...snapshotA);
  }
  const swappedResult = inspectReel(setup, readReel(swappedMaterial, setup));
  const before = result.stages.get('response:Bright')!.field;
  const after = swappedResult.stages.get('response:Bright')!.field;
  const offsetA = result.parts[0].offset;
  const offsetB = result.parts[1].offset;
  let compared = 0;
  for (let y = 0; y < result.parts[0].segment.rows; y++) {
    for (let x = 0; x < setup.width; x++) {
      const originalB = (offsetB + y) * setup.width + x;
      const movedIntoA = (offsetA + y) * setup.width + x;
      assert.equal(before.available[originalB], after.available[movedIntoA]);
      if (before.available[originalB]) {
        assert.ok(Math.abs(before.values[originalB] - after.values[movedIntoA]) < 1e-12);
        compared++;
      }
    }
  }
  assert.ok(compared > 0);
});

test('相机纵向偏移越过段末边的足迹被截断，不投到下一卷，且覆盖、相机与原计数可查', () => {
  const setup = reelConfiguration();
  const camera = structuredClone(setup.cameras[0]);
  camera.yOffset = 7.5; // 最后一行 tick=150 的足迹起点变为 157.5，越过 160 的段末边
  const scan = calibrate(camera, {
    camera: camera.id, exposure: 1,
    rows: [{ tick: 150, counts: Array.from({ length: setup.width }, () => 1300), hidden: [] }],
  });
  const segmentA = { id: 'RollA', setup: setup.id, firstTick: 100, rows: 6, scans: [], truth: [] };
  const aligned = registerScan(scan, setup, segmentA, 1);
  // 段内最后一格只保留 157.5→160 的四分之一覆盖
  const edge = point(aligned.field, 0, 5);
  assert.ok(edge.coverage > 0 && edge.coverage < 1);
  assert.ok(Math.abs(edge.coverage - 0.25) < 1e-12);
  assert.equal(edge.cameraMask, 1);
  // 投影网格只覆盖本段六行，下一卷第一行不可能由这条足迹产生
  assert.equal(aligned.field.rows, 6);
  const beyond = point(aligned.field, 0, 0);
  assert.equal(beyond.value, null);
  assert.ok(beyond.reason & Reason.Gap);
});

test('跨断带窗口逐格指出所在卷段、局部行与原计数，并标出断带位置', () => {
  const { setup, reel } = reelSample();
  const result = inspectReel(setup, reel);
  const window = tileReel(result, 'consensus', { left: 0, top: 4, width: 2, height: 4 });
  assert.deepEqual(window.seams, [{ afterSegment: 'RollA', row: 6, tick: 100, stride: 10 }]);
  const located = window.rows.map(row => row.map(cell => [cell.segment, cell.localRow, cell.tick]));
  assert.deepEqual(located, [
    [['RollA', 4, 140], ['RollA', 4, 140]],
    [['RollA', 5, 150], ['RollA', 5, 150]],
    [['RollB', 0, 100], ['RollB', 0, 100]],
    [['RollB', 1, 110], ['RollB', 1, 110]],
  ]);
  // 同一计数 tick=150 与两卷各自的局部行可分别引用
  assert.equal(locateCell(result, 5).segment, 'RollA');
  assert.equal(locateCell(result, 6).tick, 100);
  assert.throws(() => tileReel(result, 'nope', { left: 0, top: 0, width: 1, height: 1 }), /没有这一/);
});

test('区域证据与诊断把人工标注和区域指回原卷段', () => {
  const { setup, reel } = reelSample();
  const result = inspectReel(setup, reel);
  const region = result.report.responses[0].regions.find(r => r.id.includes('RollB'))!;
  const evidence = regionEvidenceReel(result, 'Bright', region.id);
  assert.equal(evidence.segment, 'RollB');
  assert.ok(evidence.cameras.every(c => c.present));
  const localTop = region.bounds.y[0] - 6;
  assert.equal(evidence.firstTick, 100 + localTop * 10);
  assert.equal(evidence.localBounds.y[0], localTop);
  const diagnostics = opticalDiagnosticsReel(result, {
    window: { left: 0, top: 4, width: setup.width, height: 4 },
    minimumPairs: 1, minimumRun: 1, biasLimit: 1, dispersionFloor: 1e-9,
  });
  const ticks = diagnostics.rows.map(r => r.tick);
  assert.deepEqual(ticks, [140, 150, 100, 110]);
  // 真值按段匹配，两段各有标注且都能对应到本段区域
  const marks = result.report.responses[0].measurement.marks;
  assert.deepEqual([...new Set(marks.map(m => m.segment))].sort(), ['RollA', 'RollB']);
  assert.ok(marks.every(m => m.region === null || m.region.includes(m.segment)));
});

test('多卷段报告可封存、重放并跨重启保持指纹，旧单段报告仍按原算子重放', t => {
  const root = mkdtempSync(join(tmpdir(), 'film-reel-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'reel.db');
  const store = new InspectionStore(path);
  store.register(reelConfiguration());
  const inserted = store.insertReel(reelMaterial());
  assert.equal(inserted.created, true);
  assert.equal(inserted.pipeline, reelPipeline);
  const retry = store.insertReel({ ...reelMaterial(), scans: [...reelMaterial().scans].reverse() });
  assert.equal(retry.created, false);
  assert.equal(retry.reportHash, inserted.reportHash);
  store.close();

  const resumed = new InspectionStore(path);
  const replayed = resumed.replayReel('ReelOne');
  assert.deepEqual(replayed.report, inserted.report);
  assert.equal(replayed.reportHash, inserted.reportHash);
  const tile = resumed.reelWindow('ReelOne', 'consensus', { left: 0, top: 5, width: 2, height: 2 });
  assert.equal(tile.seams.length, 1);
  assert.throws(() => resumed.replayReel('Missing'), /找不到/);
  resumed.close();
});

test('篡改封存的多卷段报告会在重放时失败关闭', t => {
  const root = mkdtempSync(join(tmpdir(), 'film-reel-integrity-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'reel.db');
  const store = new InspectionStore(path);
  store.register(reelConfiguration());
  store.insertReel(reelMaterial());
  store.close();
  const external = new DatabaseSync(path);
  external.prepare('UPDATE reel_runs SET report = ? WHERE id = ?').run('{}', 'ReelOne');
  external.close();
  const reopened = new InspectionStore(path);
  assert.throws(() => reopened.replayReel('ReelOne'), IntegrityFailure);
  reopened.close();
});

test('HTTP 端到端：登记、检测、跨段窗口、证据与分页目录', async t => {
  const db = new InspectionStore(':memory:');
  const server = createInspectionServer(db);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    await once(server, 'close');
    db.close();
  });
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  const post = (path: string, value: unknown) => fetch(base + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value),
  });
  const get = (path: string) => fetch(base + path);
  assert.equal((await post('/setups', reelConfiguration())).status, 201);
  const created = await post('/reel-runs', reelMaterial());
  assert.equal(created.status, 201);
  const body = await created.json() as { reportHash: string; report: { responses: { measurement: { matched: number } }[] } };
  // 乱序重发得到同一份指纹
  const again = await post('/reel-runs', { ...reelMaterial(), scans: [...reelMaterial().scans].reverse() });
  assert.equal(again.status, 200);
  assert.equal((await again.json() as { reportHash: string }).reportHash, body.reportHash);
  const replay = await get('/reel-runs/ReelOne/replay');
  assert.equal(replay.status, 200);
  const tile = await get('/reel-runs/ReelOne/tile?stage=consensus&left=0&top=5&width=2&height=2');
  assert.equal(tile.status, 200);
  const tileBody = await tile.json() as { seams: { row: number }[]; rows: { segment: string }[][] };
  assert.equal(tileBody.seams[0].row, 6);
  assert.deepEqual(tileBody.rows.map(r => r[0].segment), ['RollA', 'RollB']);
  const listing = await get('/setups/ReelFilm/reel-runs?limit=5');
  assert.equal(listing.status, 200);
  assert.deepEqual((await listing.json() as { items: { id: string }[] }).items.map(i => i.id), ['ReelOne']);
  assert.equal((await get('/reel-runs/Ghost/replay')).status, 404);
});

test('旧版单段报告库升级到 v2 后，封存的单段报告仍按原坐标与指纹重放', t => {
  const root = mkdtempSync(join(tmpdir(), 'film-migrate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'migrate.db');
  const legacy = new InspectionStore(path);
  legacy.register(configuration());
  const inserted = legacy.insert(material());
  legacy.close();
  // 模拟历史 v1 库：仅含单段 runs 表
  const sqlite = new DatabaseSync(path);
  sqlite.exec('PRAGMA user_version = 1');
  sqlite.close();
  const migrated = new InspectionStore(path);
  const replayed = migrated.replay('Strip');
  assert.equal(replayed.reportHash, inserted.reportHash);
  assert.deepEqual(replayed.report, inserted.report);
  // 同库可继续写入新的多卷段检测
  migrated.register(reelConfiguration());
  const reel = migrated.insertReel(reelMaterial());
  assert.equal(reel.created, true);
  assert.equal(reel.pipeline, reelPipeline);
  migrated.close();
  const reopened = new InspectionStore(path);
  assert.equal(reopened.replay('Strip').reportHash, inserted.reportHash);
  assert.equal(reopened.replayReel('ReelOne').reportHash, reel.reportHash);
  reopened.close();
});
