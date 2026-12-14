#!/usr/bin/env node
/**
 * Command line entry for the learning-artifact verifier.
 *
 * The CLI is a thin shell: it loads manifests from disk, then calls the same
 * three read-only functions the library exposes. It never writes, never trains
 * and never selects an artifact.
 *
 * Exit codes:
 *   0  every verification passed and the aggregate/comparison was stated
 *   1  a verification was rejected, a manifest could not be read, or the
 *      aggregate/comparison was refused
 *   2  the command line itself was unusable
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

import {
  COMPARISON_STATUS_TYPE,
  COST_SUMMARY_STATUS_TYPE,
  OVERALL_STATUS_TYPE,
  aggregateMetrics,
  compareExperiments,
  verifyExperimentManifest,
} from './index.mjs';

/** Version of the combined command-line payload. */
export const CLI_PAYLOAD_SCHEMA_VERSION = 1;

const USAGE_TEXT = [
  '用法：node tools/learning-artifacts/cli.mjs --manifests <路径> [--manifests <路径> ...] [选项]',
  '',
  '选项：',
  '  --manifests <路径>       实验清单 JSON 文件，或只含清单 JSON 的目录（可重复）',
  '  --artifacts-root <路径>  本地工件根目录；提供时逐字节核验声明的摘要',
  '  --rules <路径>           聚合规则 JSON 文件（缺省用内置默认规则）',
  '  --compare                比较两份清单（需要恰好两份）',
  '  --json                   输出完整结构化结果',
  '  --help                   显示本说明',
  '',
  '退出码：0 通过；1 被拒绝或清单不可读；2 命令行不可用。',
].join('\n');

class UsageProblem extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageProblem';
  }
}

class ManifestLoadProblem extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ManifestLoadProblem';
    this.code = code;
  }
}

function takeValue(argv, index, optionName) {
  const token = argv[index];
  const equalsIndex = token.indexOf('=');
  if (equalsIndex !== -1) {
    const value = token.slice(equalsIndex + 1);
    if (value.trim() === '') throw new UsageProblem(`选项 ${optionName} 需要一个非空路径`);
    return { value, consumed: 0 };
  }
  const next = argv[index + 1];
  if (next === undefined || next.startsWith('--')) {
    throw new UsageProblem(`选项 ${optionName} 需要一个路径参数`);
  }
  return { value: next, consumed: 1 };
}

/**
 * Parse command line arguments.
 *
 * @param {string[]} argv
 * @returns {{manifestPaths: string[], artifactsRoot: string|null, rulesPath: string|null,
 *   compare: boolean, json: boolean, help: boolean}}
 */
export function parseArguments(argv) {
  const options = {
    manifestPaths: [],
    artifactsRoot: null,
    rulesPath: null,
    compare: false,
    json: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--help' || token === '-h') {
      options.help = true;
      continue;
    }
    if (token === '--json') {
      options.json = true;
      continue;
    }
    if (token === '--compare') {
      options.compare = true;
      continue;
    }
    if (token === '--manifests' || token.startsWith('--manifests=')) {
      const taken = takeValue(argv, index, '--manifests');
      options.manifestPaths.push(taken.value);
      index += taken.consumed;
      continue;
    }
    if (token === '--artifacts-root' || token.startsWith('--artifacts-root=')) {
      const taken = takeValue(argv, index, '--artifacts-root');
      options.artifactsRoot = taken.value;
      index += taken.consumed;
      continue;
    }
    if (token === '--rules' || token.startsWith('--rules=')) {
      const taken = takeValue(argv, index, '--rules');
      options.rulesPath = taken.value;
      index += taken.consumed;
      continue;
    }
    throw new UsageProblem(`无法识别的参数：${token}`);
  }
  return options;
}

function readJsonFileStrict(filePath) {
  let bytes;
  try {
    bytes = readFileSync(filePath);
  } catch (error) {
    const code = error && typeof error.code === 'string' ? error.code : 'EUNKNOWN';
    throw new ManifestLoadProblem('ManifestUnreadable', `无法读取清单文件（${code}）：${filePath}`);
  }
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    throw new ManifestLoadProblem('ManifestHasBom', `清单文件不得带 UTF-8 BOM：${filePath}`);
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new ManifestLoadProblem('ManifestNotUtf8', `清单文件不是合法 UTF-8：${filePath}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new ManifestLoadProblem('ManifestInvalidJson', `清单文件不是合法 JSON（${error.message}）：${filePath}`);
  }
}

function expandManifestPath(argument) {
  const absolute = path.resolve(argument);
  let stats;
  try {
    stats = statSync(absolute);
  } catch {
    throw new ManifestLoadProblem('ManifestPathMissing', `清单路径不存在：${argument}`);
  }
  if (stats.isDirectory()) {
    let names;
    try {
      names = readdirSync(absolute, { withFileTypes: true });
    } catch {
      throw new ManifestLoadProblem('ManifestPathUnreadable', `清单目录不可读：${argument}`);
    }
    return names
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => path.join(absolute, entry.name))
      .sort();
  }
  return [absolute];
}

/**
 * Load every manifest named on the command line, in a stable order.
 *
 * @param {string[]} arguments_ manifest paths or directories
 * @returns {Array<{filePath: string, manifest: unknown}>}
 */
export function loadManifests(arguments_) {
  const files = [];
  const seen = new Set();
  for (const argument of arguments_) {
    for (const filePath of expandManifestPath(argument)) {
      if (seen.has(filePath)) continue;
      seen.add(filePath);
      files.push(filePath);
    }
  }
  if (files.length === 0) {
    throw new ManifestLoadProblem('NoManifestFiles', '选定路径下没有任何清单 JSON 文件');
  }
  files.sort();
  return files.map((filePath) => ({ filePath, manifest: readJsonFileStrict(filePath) }));
}

function formatCounts(denominators) {
  return (
    `total=${denominators.totalCount} success=${denominators.successCount} ` +
    `failed=${denominators.failedCount} timeout=${denominators.timeoutCount} ` +
    `refused=${denominators.refusedCount} error=${denominators.errorCount}`
  );
}

function formatLocation(location) {
  const parts = [];
  if (location.experimentId !== undefined) parts.push(`实验 ${location.experimentId}`);
  if (location.reportId !== undefined) parts.push(`报告 ${location.reportId}`);
  if (location.artifactId !== undefined) parts.push(`工件 ${location.artifactId}`);
  if (location.filePath !== undefined) parts.push(`文件 ${location.filePath}`);
  if (location.sampleId !== undefined) parts.push(`样本 ${location.sampleId}`);
  if (location.fieldName !== undefined) parts.push(`字段 ${location.fieldName}`);
  if (location.metricName !== undefined) parts.push(`指标 ${location.metricName}`);
  if (location.groupId !== undefined) parts.push(`组 ${location.groupId}`);
  return parts.length === 0 ? '' : `（${parts.join(' · ')}）`;
}

function formatDiagnostic(entry) {
  const label = entry.severityType === 'Warning' ? '警告' : '阻断';
  return `  [${label}] ${entry.code}：${entry.message}${formatLocation(entry.location ?? {})}`;
}

function formatCost(cost) {
  if (cost.costStatusType === COST_SUMMARY_STATUS_TYPE.COMPLETE_MEASURED) {
    return `CompleteMeasured ${cost.knownCostMicros} micros (${cost.currencyCode ?? 'n/a'})`;
  }
  return (
    `IncompleteUnknownCost known=${cost.knownCostMicros} micros ` +
    `unknownRecords=${cost.unknownCostCount} total=null`
  );
}

function formatVerification(verification) {
  const lines = [];
  lines.push(`清单 ${verification.experimentId ?? '(未命名)'}`);
  lines.push(`  校验结果：${verification.statusType}`);
  lines.push(`  工件文件：${verification.fileVerificationType}`);
  if (verification.unverifiedScope.length > 0) {
    lines.push(`  未核验范围：${verification.unverifiedScope.join(', ')}`);
  }
  for (const artifact of verification.artifacts) {
    lines.push(
      `  ${artifact.artifactRoleType} ${artifact.artifactId}：` +
        `${artifact.verificationType}（${artifact.verifiedFileCount}/${artifact.fileCount} 文件）`,
    );
  }
  if (verification.missingItems.length > 0) {
    lines.push(
      `  缺失项：${verification.missingItems.map((item) => `${item.itemType}:${item.itemPath}`).join(', ')}`,
    );
  }
  if (verification.mismatchItems.length > 0) {
    lines.push(
      `  不符项：${verification.mismatchItems
        .map((item) => `${item.itemType}:${item.itemPath}#${item.fieldName}`)
        .join(', ')}`,
    );
  }
  const blocking = verification.diagnostics.filter((entry) => entry.severityType === 'BlockingError');
  const warnings = verification.diagnostics.filter((entry) => entry.severityType === 'Warning');
  for (const entry of blocking) lines.push(formatDiagnostic(entry));
  for (const entry of warnings) lines.push(formatDiagnostic(entry));
  lines.push(`  reportDigest：${verification.reportDigest}`);
  return lines;
}

function formatAggregation(aggregation) {
  const lines = [];
  lines.push(`聚合结果：${aggregation.statusType}（实验 ${aggregation.experimentIds.length} 个）`);
  for (const experiment of aggregation.experiments) {
    lines.push(`  ${experiment.experimentId ?? '(未命名)'}：${experiment.statusType}`);
    lines.push(`    分母：${formatCounts(experiment.denominators)}`);
    lines.push(`    成本：${formatCost(experiment.cost)}`);
    if (experiment.rejectionCodes.length > 0) {
      lines.push(`    拒绝码：${experiment.rejectionCodes.join(', ')}`);
    }
  }
  if (aggregation.aggregate !== null) {
    lines.push('  合计分母：');
    lines.push(`    ${formatCounts(aggregation.aggregate.denominators)}`);
    for (const share of aggregation.aggregate.outcomeShares) {
      const shareText = share.share === null ? 'n/a' : share.share.toFixed(4);
      lines.push(`    ${share.outcomeType}：${share.count}/${share.denominatorCount} = ${shareText}`);
    }
    lines.push('  指标（分母为全部记录）：');
    for (const metric of aggregation.aggregate.metrics) {
      const meanText = metric.mean === null ? 'null' : String(metric.mean);
      lines.push(
        `    ${metric.metricName}：mean=${meanText} ` +
          `values=${metric.sampleCount}/${metric.denominatorCount} missing=${metric.missingCount} ` +
          `status=${metric.metricStatusType}`,
      );
    }
    lines.push(`  成本：${formatCost(aggregation.aggregate.cost)}`);
  }
  const blocking = aggregation.diagnostics.filter((entry) => entry.severityType === 'BlockingError');
  const warnings = aggregation.diagnostics.filter((entry) => entry.severityType === 'Warning');
  for (const entry of blocking) lines.push(formatDiagnostic(entry));
  for (const entry of warnings) lines.push(formatDiagnostic(entry));
  lines.push(`  reportDigest：${aggregation.reportDigest}`);
  return lines;
}

function formatComparison(comparison) {
  const lines = [];
  lines.push(`比较结果：${comparison.statusType}`);
  lines.push(`结论类型：${comparison.conclusionType}`);
  lines.push(`两侧实验：${comparison.experimentIds.map((id) => id ?? '(未命名)').join(' / ')}`);
  for (const check of comparison.comparability.checks) {
    lines.push(`  可比性检查 ${check.checkType}：${check.statusType}`);
  }
  for (const reason of comparison.comparability.incomparabilityReasons) {
    lines.push(`  不可比原因 ${reason.reasonType}（${reason.fieldName}）：${reason.message}`);
  }
  if (comparison.metrics !== null) {
    lines.push('  指标差异（右减左，按下标字典序排列两侧）：');
    for (const metric of comparison.metrics) {
      lines.push(
        `    ${metric.metricName}：left=${metric.leftMean === null ? 'null' : metric.leftMean} ` +
          `right=${metric.rightMean === null ? 'null' : metric.rightMean} ` +
          `delta=${metric.delta === null ? 'null' : metric.delta} ` +
          `denominators=${metric.leftDenominatorCount}/${metric.rightDenominatorCount}`,
      );
    }
  }
  if (comparison.cost !== null) {
    lines.push(
      `  成本差异：${comparison.cost.costComparisonType} ` +
        `delta=${comparison.cost.deltaCostMicros === null ? 'null' : comparison.cost.deltaCostMicros} ` +
        `unknown=${comparison.cost.leftUnknownCostCount}/${comparison.cost.rightUnknownCostCount}`,
    );
  }
  lines.push(`  reportDigest：${comparison.reportDigest}`);
  return lines;
}

/**
 * Run the CLI.
 *
 * @param {string[]} argv
 * @returns {Promise<number>} process exit code
 */
export async function main(argv) {
  let options;
  try {
    options = parseArguments(argv);
  } catch (error) {
    if (error instanceof UsageProblem) {
      process.stderr.write(`${error.message}\n\n${USAGE_TEXT}\n`);
      return 2;
    }
    throw error;
  }

  if (options.help) {
    process.stdout.write(`${USAGE_TEXT}\n`);
    return 0;
  }

  if (options.manifestPaths.length === 0) {
    process.stderr.write(`至少需要一个 --manifests 路径。\n\n${USAGE_TEXT}\n`);
    return 2;
  }

  try {
    const loaded = loadManifests(options.manifestPaths);
    if (options.compare && loaded.length !== 2) {
      throw new UsageProblem(`--compare 需要恰好两份清单，实际读入 ${loaded.length} 份`);
    }

    const rules = options.rulesPath === null ? {} : readJsonFileStrict(path.resolve(options.rulesPath));
    const artifactsRoot = options.artifactsRoot === null ? null : path.resolve(options.artifactsRoot);

    const verifications = [];
    for (const entry of loaded) {
      verifications.push(await verifyExperimentManifest(entry.manifest, { artifactsRoot }));
    }

    const aggregation = options.compare
      ? null
      : aggregateMetrics(
          loaded.map((entry) => entry.manifest),
          rules,
        );
    const comparison = options.compare
      ? compareExperiments(loaded[0].manifest, loaded[1].manifest, { rules })
      : null;

    const payload = {
      payloadSchemaVersion: CLI_PAYLOAD_SCHEMA_VERSION,
      artifactsRoot,
      verifyModeType: verifications[0]?.verifyModeType ?? null,
      manifestFiles: loaded.map((entry) => entry.filePath),
      verifications,
      aggregation,
      comparison,
    };

    if (options.json) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      const lines = [];
      lines.push(`工件根目录：${artifactsRoot === null ? '未提供（仅索引校验）' : artifactsRoot}`);
      for (const verification of verifications) {
        lines.push('');
        lines.push(...formatVerification(verification));
      }
      if (aggregation !== null) {
        lines.push('');
        lines.push(...formatAggregation(aggregation));
      }
      if (comparison !== null) {
        lines.push('');
        lines.push(...formatComparison(comparison));
      }
      process.stdout.write(`${lines.join('\n')}\n`);
    }

    const anyVerificationRejected = verifications.some(
      (verification) => verification.statusType === OVERALL_STATUS_TYPE.REJECTED,
    );
    const aggregationRejected =
      aggregation !== null && aggregation.statusType === OVERALL_STATUS_TYPE.REJECTED;
    const comparisonRefused =
      comparison !== null && comparison.statusType !== COMPARISON_STATUS_TYPE.COMPARABLE;
    return anyVerificationRejected || aggregationRejected || comparisonRefused ? 1 : 0;
  } catch (error) {
    if (error instanceof ManifestLoadProblem) {
      process.stderr.write(`${error.code}: ${error.message}\n`);
      return 1;
    }
    if (error instanceof UsageProblem) {
      process.stderr.write(`${error.message}\n\n${USAGE_TEXT}\n`);
      return 2;
    }
    throw error;
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main(process.argv.slice(2))
    .then((exitCode) => {
      process.exitCode = exitCode;
    })
    .catch((error) => {
      process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
      process.exitCode = 2;
    });
}
