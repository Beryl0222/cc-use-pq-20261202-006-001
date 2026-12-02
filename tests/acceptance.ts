import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { material, configuration } from './fixtures.js';
import { reelMaterial, reelConfiguration } from './reelFixtures.js';

const app = spawn(process.execPath, ['dist/src/server.js'], {
  env: { ...process.env, PORT: '0', FILM_DB: ':memory:' },
  stdio: ['ignore', 'pipe', 'inherit'],
});
const closed = once(app, 'close');
const lines = createInterface({ input: app.stdout! });
const timeout = setTimeout(() => app.kill('SIGKILL'), 15_000);
try {
  const startup = await Promise.race([
    once(lines, 'line').then(([line]) => line as string),
    closed.then(() => { throw new Error('服务器提前退出'); }),
  ]);
  const url = startup.match(/http:\/\/127\.0\.0\.1:\d+$/)?.[0];
  assert.ok(url, startup);
  for (const [route, input] of [['setups', configuration()], ['runs', material()]] as const) {
    const response: Response = await fetch(url + '/' + route, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
    });
    assert.equal(response.status, 201);
    await response.json();
  }
  const report = await fetch(url + '/runs/Strip/replay');
  assert.equal(report.status, 200);
  const replay = await report.json() as {
    report: { responses: { measurement: { matched: number; unobservable: number } }[] };
  };
  assert.equal(replay.report.responses[0].measurement.matched, 1);
  assert.equal(replay.report.responses[0].measurement.unobservable, 1);
  assert.equal(replay.report.responses[1].measurement.matched, 1);
  console.log('已重放一段双光路合成线扫，确认亮划痕、暗划痕及眩光无法判定区。');

  // 多卷段：两卷计数相同、边缘都有划痕，且录入顺序打乱。
  const setupResponse = await fetch(url + '/setups', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(reelConfiguration()),
  });
  assert.equal(setupResponse.status, 201);
  const reelResponse = await fetch(url + '/reel-runs', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(reelMaterial()),
  });
  assert.equal(reelResponse.status, 201);
  const created = await reelResponse.json() as {
    reportHash: string;
    report: {
      seams: { afterSegment: string; row: number }[];
      responses: {
        regions: { id: string; bounds: { y: [number, number] } }[];
        measurement: { marks: { segment: string }[] };
      }[];
    };
  };
  assert.equal(created.report.seams[0].afterSegment, 'RollA');
  assert.equal(created.report.seams[0].row, 6);
  const regionSegments = created.report.responses[0].regions.map(region =>
    region.id.includes('RollA') ? 'RollA' : 'RollB');
  assert.deepEqual([...new Set(regionSegments)].sort(), ['RollA', 'RollB']);
  assert.ok(created.report.responses[0].regions.every(region =>
    region.bounds.y[1] <= 6 || region.bounds.y[0] >= 6));
  const reelReplayResponse = await fetch(url + '/reel-runs/ReelOne/replay');
  assert.equal(reelReplayResponse.status, 200);
  const reelReplay = await reelReplayResponse.json() as { reportHash: string };
  assert.equal(reelReplay.reportHash, created.reportHash);
  const tileResponse = await fetch(
    url + '/reel-runs/ReelOne/tile?stage=consensus&left=0&top=5&width=2&height=2');
  assert.equal(tileResponse.status, 200);
  const tile = await tileResponse.json() as {
    seams: { row: number }[];
    rows: { segment: string; tick: number }[][];
  };
  assert.equal(tile.seams[0].row, 6);
  assert.deepEqual(tile.rows.map(row => [row[0].segment, row[0].tick]),
    [['RollA', 150], ['RollB', 100]]);
  console.log('已重放两卷计数相同、边缘都有划痕的乱序补传检测，确认断带隔离、段归属与原计数可复核。');
} finally {
  lines.close();
  app.kill('SIGTERM');
  await closed;
  clearTimeout(timeout);
}
