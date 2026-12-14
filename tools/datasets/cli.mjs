#!/usr/bin/env node
/**
 * Command line entry for the dataset verifier.
 *
 * Exit codes:
 *   0  the dataset passed (index-only or fully verified)
 *   1  the dataset failed; the report lists every blocking diagnostic
 *   2  the command line itself was unusable
 */

import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

import { OVERALL_STATUS_TYPE, verifyDataset } from './index.mjs';

const USAGE_TEXT = [
  '用法：node tools/datasets/cli.mjs [选项]',
  '',
  '选项：',
  '  --dataset-root <path>        数据集根目录（默认：仓库内 datasets/）',
  '  --materials-root <path>      本地原始材料根目录，内含 <groupId>/raw 与 <groupId>/local',
  '  --verify-full-inventory      对本地清单中的每个文件核验 SHA-256，并检查未登记文件',
  '  --json                       输出完整结构化报告',
  '  --help                       显示本说明',
  '',
  '退出码：0 通过；1 校验失败；2 命令行不可用。',
].join('\n');

class UsageProblem extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageProblem';
  }
}

function takeValue(argv, index, optionName) {
  const token = argv[index];
  const equalsIndex = token.indexOf('=');
  if (equalsIndex !== -1) {
    const value = token.slice(equalsIndex + 1);
    if (value.trim() === '') {
      throw new UsageProblem(`选项 ${optionName} 需要一个非空路径`);
    }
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
 * @returns {{datasetRoot: string|null, materialsRoot: string|null,
 *   verifyFullInventory: boolean, json: boolean, help: boolean}}
 */
export function parseArguments(argv) {
  const options = {
    datasetRoot: null,
    materialsRoot: null,
    verifyFullInventory: false,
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
    if (token === '--verify-full-inventory') {
      options.verifyFullInventory = true;
      continue;
    }
    if (token === '--dataset-root' || token.startsWith('--dataset-root=')) {
      const taken = takeValue(argv, index, '--dataset-root');
      options.datasetRoot = taken.value;
      index += taken.consumed;
      continue;
    }
    if (token === '--materials-root' || token.startsWith('--materials-root=')) {
      const taken = takeValue(argv, index, '--materials-root');
      options.materialsRoot = taken.value;
      index += taken.consumed;
      continue;
    }
    throw new UsageProblem(`无法识别的参数：${token}`);
  }

  return options;
}

function formatLocation(location) {
  if (location === undefined || location === null) {
    return '';
  }
  const parts = [];
  if (typeof location.file === 'string') {
    parts.push(path.normalize(location.file));
  }
  if (typeof location.line === 'number') {
    parts.push(`第 ${location.line} 行`);
  }
  if (typeof location.groupId === 'string') {
    parts.push(`组 ${location.groupId}`);
  }
  if (typeof location.taskType === 'string') {
    parts.push(`任务 ${location.taskType}`);
  }
  if (typeof location.sampleId === 'string') {
    parts.push(`样本 ${location.sampleId}`);
  }
  if (typeof location.path === 'string') {
    parts.push(`路径 ${location.path}`);
  }
  return parts.length === 0 ? '' : `（${parts.join(' · ')}）`;
}

function countEntries(counter) {
  return Object.keys(counter)
    .sort()
    .map((key) => `${key}=${counter[key]}`)
    .join(' ');
}

function formatHumanReport(report) {
  const lines = [];
  lines.push(`数据集根目录：${path.normalize(report.datasetRoot)}`);
  lines.push(
    `原始材料根目录：${report.materialsRoot === null ? '未提供（仅索引校验）' : path.normalize(report.materialsRoot)}`,
  );
  lines.push(`全量清单校验：${report.verifyFullInventory ? '开启' : '关闭'}`);
  lines.push('');
  lines.push(`总体状态：${report.overallStatusType}`);
  lines.push(
    `来源组 ${report.summary.groupCount} 个；样本 ${report.summary.sampleCount} 条；阻断 ${report.summary.blockingErrorCount} 项；警告 ${report.summary.warningCount} 项`,
  );
  lines.push('');
  lines.push('划分：');
  lines.push(
    `  trainCandidates=${report.splits.counts.trainCandidates} validation=${report.splits.counts.validation} test=${report.splits.counts.test} approvedForTraining=${report.splits.counts.approvedForTraining}`,
  );
  lines.push(`  互斥检查：${report.splits.ok ? '通过' : '未通过'}`);
  lines.push('');
  lines.push('样本统计：');
  lines.push(`  按组：${countEntries(report.samples.countsByGroup) || '（无）'}`);
  lines.push(`  按任务：${countEntries(report.samples.countsByTaskType) || '（无）'}`);
  lines.push(`  按审核状态：${countEntries(report.samples.countsByReviewType) || '（无）'}`);
  lines.push('');
  lines.push('来源组：');
  for (const group of report.groups) {
    lines.push(`  ${group.groupId}`);
    lines.push(`    原件校验：${group.rawVerificationType}`);
    lines.push(`    划分归属：${group.splits.length === 0 ? '（未登记）' : group.splits.join(', ')}`);
    lines.push(
      `    索引检查：${group.indexChecks.map((check) => `${check.checkType}=${check.statusType}`).join(' ') || '（无）'}`,
    );
    lines.push(
      `    材料检查：${group.materialChecks.map((check) => `${check.checkType}=${check.statusType}`).join(' ') || '（无）'}`,
    );
    if (group.unverifiedScope.length > 0) {
      lines.push(`    未核验范围：${group.unverifiedScope.join(', ')}`);
    }
    if (group.missingItems.length > 0) {
      lines.push(
        `    缺失项：${group.missingItems.map((item) => `${item.itemType}:${item.itemPath}`).join(', ')}`,
      );
    }
    if (group.conflicts.length > 0) {
      lines.push(`    冲突：${group.conflicts.map((conflict) => conflict.code).join(', ')}`);
    }
  }
  lines.push('');

  const blocking = report.diagnostics.filter((entry) => entry.severityType === 'BlockingError');
  const warnings = report.diagnostics.filter((entry) => entry.severityType === 'Warning');

  if (blocking.length > 0) {
    lines.push(`阻断诊断（${blocking.length}）：`);
    for (const entry of blocking) {
      lines.push(`  [${entry.code}] ${entry.message}${formatLocation(entry.location)}`);
    }
    lines.push('');
  }
  if (warnings.length > 0) {
    lines.push(`警告诊断（${warnings.length}）：`);
    for (const entry of warnings) {
      lines.push(`  [${entry.code}] ${entry.message}${formatLocation(entry.location)}`);
    }
    lines.push('');
  }
  if (blocking.length === 0) {
    lines.push(
      report.overallStatusType === OVERALL_STATUS_TYPE.PASS_FULL
        ? '结论：索引与原始材料均已核验。'
        : '结论：索引校验通过；原始材料未核验，本报告不构成原件真实性证明。',
    );
  } else {
    lines.push('结论：校验失败，逐条见上方阻断诊断。');
  }
  return `${lines.join('\n')}\n`;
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

  const report = await verifyDataset({
    datasetRoot: options.datasetRoot === null ? undefined : options.datasetRoot,
    materialsRoot: options.materialsRoot,
    verifyFullInventory: options.verifyFullInventory,
  });

  if (options.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(formatHumanReport(report));
  }

  return report.overallStatusType === OVERALL_STATUS_TYPE.FAILED ? 1 : 0;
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
