import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { InputError, identifier, integer } from './contract.js';
import type { Setup, Strip } from './contract.js';
import { compare } from './compare.js';
import { inspect, tile } from './inspect.js';
import type { Report } from './inspect.js';
import { opticalDiagnostics } from './diagnostics.js';
import { regionEvidence } from './evidence.js';
import { readSetup } from './setup.js';
import { readStrip, setupReference } from './strip.js';
import { readReel, reelReference } from './reel.js';
import type { ReelRun } from './reel.js';
import { inspectReel, tileReel, reelPipeline } from './reelInspect.js';
import type { ReelInspection, ReelReport } from './reelInspect.js';
import { regionEvidenceReel } from './reelEvidence.js';
import { opticalDiagnosticsReel } from './reelDiagnostics.js';

export class Conflict extends Error {}
export class Missing extends Error {}
export class IntegrityFailure extends Error {}

const pipeline = 'optical-strip-v1';
const schema = 2;

const digest = (text: string) => createHash('sha256').update(text).digest('hex');

interface SavedSetup {
  id: string;
  payload: string;
  hash: string;
}

interface SavedRun {
  id: string;
  setup_id: string;
  setup_hash: string;
  input: string;
  input_hash: string;
  report: string;
  report_hash: string;
  pipeline: string;
}

function requireDigest(text: string, expected: string, field: string) {
  if (digest(text) !== expected) throw new IntegrityFailure(field + ' 的指纹无法核对');
}

function decodeSetup(row: SavedSetup): Setup {
  requireDigest(row.payload, row.hash, '标定');
  const value = JSON.parse(row.payload) as Setup;
  if (value.id !== row.id) throw new IntegrityFailure('标定身份不一致');
  return value;
}

function decodeRun(row: SavedRun): { strip: Strip; report: Report } {
  requireDigest(row.input, row.input_hash, '片段');
  requireDigest(row.report, row.report_hash, '报告');
  if (row.pipeline !== pipeline) throw new IntegrityFailure('没有与记录匹配的算子版本');
  const strip = JSON.parse(row.input) as Strip;
  const report = JSON.parse(row.report) as Report;
  if (strip.setup !== row.setup_id || report.setup !== row.setup_id ||
      strip.id !== row.id || report.strip !== row.id) {
    throw new IntegrityFailure('留存材料身份不一致');
  }
  return { strip, report };
}

function identity(row: SavedRun) {
  return {
    id: row.id,
    setup: row.setup_id,
    setupHash: row.setup_hash,
    inputHash: row.input_hash,
    reportHash: row.report_hash,
    pipeline: row.pipeline,
  };
}

interface SavedReelRun {
  id: string;
  setup_id: string;
  setup_hash: string;
  input: string;
  input_hash: string;
  report: string;
  report_hash: string;
  pipeline: string;
}

function decodeReelRun(row: SavedReelRun): { reel: ReelRun; report: ReelReport } {
  requireDigest(row.input, row.input_hash, '检测');
  requireDigest(row.report, row.report_hash, '报告');
  if (row.pipeline !== reelPipeline) throw new IntegrityFailure('没有与记录匹配的算子版本');
  const reel = JSON.parse(row.input) as ReelRun;
  const report = JSON.parse(row.report) as ReelReport;
  if (reel.setup !== row.setup_id || report.setup !== row.setup_id ||
      reel.id !== row.id || report.reel !== row.id) {
    throw new IntegrityFailure('留存检测身份不一致');
  }
  return { reel, report };
}

const createSchema = `
  CREATE TABLE IF NOT EXISTS setups (
    id TEXT PRIMARY KEY,
    payload TEXT NOT NULL,
    hash TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    setup_id TEXT NOT NULL REFERENCES setups(id),
    setup_hash TEXT NOT NULL,
    input TEXT NOT NULL,
    input_hash TEXT NOT NULL,
    report TEXT NOT NULL,
    report_hash TEXT NOT NULL,
    pipeline TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS runs_setup_id ON runs(setup_id, id);
  CREATE TABLE IF NOT EXISTS reel_runs (
    id TEXT PRIMARY KEY,
    setup_id TEXT NOT NULL REFERENCES setups(id),
    setup_hash TEXT NOT NULL,
    input TEXT NOT NULL,
    input_hash TEXT NOT NULL,
    report TEXT NOT NULL,
    report_hash TEXT NOT NULL,
    pipeline TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS reel_runs_setup_id ON reel_runs(setup_id, id);
`;

export class InspectionStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    try {
      this.db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000');
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const result = this.db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined;
        const current = result?.user_version ?? 0;
        // 版本 1 是单段报告库；升级只新增卷段表，旧表与封存报告原样保留并继续按旧算子重放。
        if (current !== 0 && current !== 1 && current !== schema) {
          throw new IntegrityFailure('无法打开不同版本的报告库');
        }
        this.db.exec(createSchema);
        this.db.exec('PRAGMA user_version = ' + schema);
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private getSetup(input: unknown): SavedSetup {
    const id = identifier(input, 'setup');
    const row = this.db.prepare('SELECT id, payload, hash FROM setups WHERE id = ?').get(id);
    if (!row) throw new Missing('找不到标定 ' + id);
    return row as unknown as SavedSetup;
  }

  register(input: unknown) {
    const setup = readSetup(input);
    const payload = JSON.stringify(setup);
    const hash = digest(payload);
    return this.transaction(() => {
      const result = this.db.prepare('INSERT INTO setups VALUES (?, ?, ?) ON CONFLICT DO NOTHING')
        .run(setup.id, payload, hash);
      const row = this.getSetup(setup.id);
      decodeSetup(row);
      if (row.hash !== hash) throw new Conflict('同一标定标识对应不同内容');
      return { id: setup.id, hash, created: result.changes === 1 };
    });
  }

  setupInfo(id: unknown) {
    const row = this.getSetup(id);
    return { config: decodeSetup(row), hash: row.hash };
  }

  private findRun(id: string): SavedRun | undefined {
    return this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as unknown as SavedRun | undefined;
  }

  private getRun(input: unknown): SavedRun {
    const id = identifier(input, 'strip.id');
    const row = this.findRun(id);
    if (!row) throw new Missing('找不到片段 ' + id);
    return row;
  }

  private validateSetup(row: SavedRun): Setup {
    const setup = this.getSetup(row.setup_id);
    if (setup.hash !== row.setup_hash) throw new IntegrityFailure('报告引用的标定已变更');
    return decodeSetup(setup);
  }

  private existing(row: SavedRun, expectedInputHash: string, expectedSetupHash: string) {
    const { report } = decodeRun(row);
    this.validateSetup(row);
    if (row.input_hash !== expectedInputHash || row.setup_hash !== expectedSetupHash) {
      throw new Conflict('同一片段标识对应不同原始数据或标定');
    }
    return { ...identity(row), report, created: false };
  }

  insert(input: unknown) {
    const setupRow = this.getSetup(setupReference(input));
    const setup = decodeSetup(setupRow);
    const decoded = readStrip(input, setup);
    const payload = JSON.stringify(decoded);
    const hash = digest(payload);
    const initial = this.findRun(decoded.id);
    if (initial) return this.existing(initial, hash, setupRow.hash);
    const result = inspect(setup, decoded).report;
    const report = JSON.stringify(result);
    const reportHash = digest(report);
    return this.transaction(() => {
      const row = this.findRun(decoded.id);
      if (row) return this.existing(row, hash, setupRow.hash);
      const currentSetup = this.getSetup(setup.id);
      decodeSetup(currentSetup);
      if (currentSetup.hash !== setupRow.hash) throw new IntegrityFailure('计算期间标定发生变化');
      this.db.prepare('INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(decoded.id, setup.id, setupRow.hash, payload, hash, report, reportHash, pipeline);
      return { ...identity(this.getRun(decoded.id)), report: result, created: true };
    });
  }

  report(input: unknown) {
    const row = this.getRun(input);
    this.validateSetup(row);
    return { ...identity(row), report: decodeRun(row).report };
  }

  private findReel(id: string): SavedReelRun | undefined {
    return this.db.prepare('SELECT * FROM reel_runs WHERE id = ?').get(id) as unknown as SavedReelRun | undefined;
  }

  private getReel(input: unknown): SavedReelRun {
    const id = identifier(input, 'reel.id');
    const row = this.findReel(id);
    if (!row) throw new Missing('找不到检测 ' + id);
    return row;
  }

  private existingReel(row: SavedReelRun, expectedInputHash: string, expectedSetupHash: string) {
    const { report } = decodeReelRun(row);
    this.validateSetup(row);
    if (row.input_hash !== expectedInputHash || row.setup_hash !== expectedSetupHash) {
      throw new Conflict('同一检测标识对应不同原始数据或标定');
    }
    return { ...identity(row), report, created: false };
  }

  insertReel(input: unknown) {
    const setupRow = this.getSetup(reelReference(input));
    const setup = decodeSetup(setupRow);
    const decoded = readReel(input, setup);
    const payload = JSON.stringify(decoded);
    const hash = digest(payload);
    const initial = this.findReel(decoded.id);
    if (initial) return this.existingReel(initial, hash, setupRow.hash);
    const result = inspectReel(setup, decoded).report;
    const report = JSON.stringify(result);
    const reportHash = digest(report);
    return this.transaction(() => {
      const row = this.findReel(decoded.id);
      if (row) return this.existingReel(row, hash, setupRow.hash);
      const currentSetup = this.getSetup(setup.id);
      decodeSetup(currentSetup);
      if (currentSetup.hash !== setupRow.hash) throw new IntegrityFailure('计算期间标定发生变化');
      this.db.prepare('INSERT INTO reel_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(decoded.id, setup.id, setupRow.hash, payload, hash, report, reportHash, reelPipeline);
      return { ...identity(this.getReel(decoded.id)), report: result, created: true };
    });
  }

  reelReport(input: unknown) {
    const row = this.getReel(input);
    this.validateSetup(row);
    return { ...identity(row), report: decodeReelRun(row).report };
  }

  private recheckReel(input: unknown) {
    const row = this.getReel(input);
    const setup = this.validateSetup(row);
    const { reel } = decodeReelRun(row);
    const result = inspectReel(setup, reel);
    requireDigest(JSON.stringify(result.report), row.report_hash, '重放报告');
    return { row, setup, reel, result };
  }

  replayReel(input: unknown) {
    const { row, result } = this.recheckReel(input);
    return { ...identity(row), report: result.report };
  }

  reelWindow(input: unknown, stage: string, bounds: unknown) {
    const { row, result } = this.recheckReel(input);
    return { ...identity(row), ...tileReel(result, stage, bounds) };
  }

  reelDiagnostics(input: unknown, config: unknown) {
    const { row, result } = this.recheckReel(input);
    return { ...identity(row), ...opticalDiagnosticsReel(result, config) };
  }

  reelEvidence(input: unknown, filter: unknown, region: unknown) {
    const { row, result } = this.recheckReel(input);
    return { ...identity(row), ...regionEvidenceReel(result, filter, region) };
  }

  listReels(setupValue: unknown, cursorValue: unknown, limitValue: unknown) {
    const setup = this.getSetup(setupValue);
    decodeSetup(setup);
    const cursor = cursorValue === undefined ? '' : identifier(cursorValue, 'cursor');
    const limit = integer(limitValue, 'limit', 1, 100);
    const rows = this.db.prepare(`
      SELECT id, setup_id, setup_hash, input_hash, report_hash, pipeline FROM reel_runs
      WHERE setup_id = ? AND id > ? ORDER BY id LIMIT ?
    `).all(setup.id, cursor, limit + 1) as unknown as SavedReelRun[];
    const visible = rows.slice(0, limit);
    for (const row of visible) {
      if (row.setup_hash !== setup.hash) throw new IntegrityFailure('目录存在未对应的标定');
    }
    return { items: visible.map(identity), next: rows.length > limit ? visible.at(-1)!.id : null };
  }

  private recheck(input: unknown) {
    const row = this.getRun(input);
    const setup = this.validateSetup(row);
    const { strip } = decodeRun(row);
    const result = inspect(setup, strip);
    requireDigest(JSON.stringify(result.report), row.report_hash, '重放报告');
    return { row, setup, strip, result };
  }

  replay(input: unknown) {
    const { row, result } = this.recheck(input);
    return { ...identity(row), report: result.report };
  }

  window(input: unknown, stage: string, bounds: unknown) {
    const { row, result } = this.recheck(input);
    return { ...identity(row), ...tile(result, stage, bounds) };
  }

  diagnostics(input: unknown, config: unknown) {
    const { row, result } = this.recheck(input);
    const { firstTick, stride } = result.report.grid;
    return {
      ...identity(row),
      ...opticalDiagnostics(result, config, globalRow => firstTick + globalRow * stride),
    };
  }

  evidence(input: unknown, filter: unknown, region: unknown) {
    const { row, result } = this.recheck(input);
    return { ...identity(row), ...regionEvidence(result, filter, region) };
  }

  review(input: unknown, candidate: unknown, limits: unknown) {
    const { row, setup, strip } = this.recheck(input);
    const proposal = this.getSetup(candidate);
    return { ...identity(row), candidateHash: proposal.hash, ...compare(setup, decodeSetup(proposal), strip, limits) };
  }

  list(setupValue: unknown, cursorValue: unknown, limitValue: unknown) {
    const setup = this.getSetup(setupValue);
    decodeSetup(setup);
    const cursor = cursorValue === undefined ? '' : identifier(cursorValue, 'cursor');
    const limit = integer(limitValue, 'limit', 1, 100);
    const rows = this.db.prepare(`
      SELECT id, setup_id, setup_hash, input_hash, report_hash, pipeline FROM runs
      WHERE setup_id = ? AND id > ? ORDER BY id LIMIT ?
    `).all(setup.id, cursor, limit + 1) as unknown as SavedRun[];
    const visible = rows.slice(0, limit);
    for (const row of visible) {
      if (row.setup_hash !== setup.hash) throw new IntegrityFailure('目录存在未对应的标定');
    }
    return { items: visible.map(identity), next: rows.length > limit ? visible.at(-1)!.id : null };
  }

  close() {
    this.db.close();
  }
}

export function portNumber(value: string) {
  if (!/^\d+$/.test(value)) throw new InputError('PORT', '端口格式错误');
  return integer(Number(value), 'PORT', 0, 65535);
}
