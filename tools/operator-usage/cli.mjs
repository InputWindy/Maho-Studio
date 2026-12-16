import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { isValidId } from '../../src/core/validators.mjs';
import { readCodexThread } from './codex.mjs';
import { buildReport } from './report.mjs';

const help = `用法
  npm run --silent profile:operators -- --parent <父线程 ID> [--assignments <映射.json>] [--json] <子线程.jsonl>...

只读指定的直接子线程。省略映射时列出待归属回合及其 threadId 和 turnId。
映射为 JSON 数组，每项含 threadId、turnId、runId、taskId、attemptId、operatorId。
--json 输出完整报告。占比以已归属且完整实测的尝试总 token 为分母。`;

function options() {
  const { values, positionals, tokens } = parseArgs({
    allowPositionals: true,
    tokens: true,
    options: {
      parent: { type: 'string' },
      assignments: { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return values;
  for (const key of Object.keys(values)) {
    if (tokens.filter((token) => token.name === key).length > 1) throw new Error(`重复指定 --${key}`);
  }
  if (!isValidId(values.parent) || !positionals.length) throw new Error(help);
  return { ...values, files: positionals };
}

function describeTurn(turn) {
  const { agentPath, threadId, turnId, startedAt, stateType, usage, reasonType } = turn;
  return `  ${agentPath ?? '未知'}  ${startedAt ?? '未知'}  ${stateType}  ${usage?.totalTokens ?? '未知'} token` +
    `${reasonType ? '  ' + reasonType : ''}  threadId=${threadId}  turnId=${turnId}`;
}

function format({ operators, attempts, unassigned, coverage: c }) {
  const decimal = value => value === null ? null : Number(value.toFixed(2));
  const lines = [
    `已读 ${c.threadCount} 个子线程，共 ${c.observed.turnCount} 回合，待归属 ${c.unassigned.turnCount} 回合`,
    `回合实测 ${c.observed.measuredCount}/${c.observed.turnCount}，中止 ${c.observed.abortedCount}，进行中 ${c.observed.openCount}，映射缺失日志 ${c.assigned.missingCount}`,
    `完整实测 ${c.measuredAttemptCount}/${c.attemptCount} 次尝试，占比分母 ${c.rankedTokens ?? '未知'} token`,
  ];
  if (operators.length) {
    lines.push('', '算子热点（按 token 总量降序）',
      '算子\t总量\t占比\t实测/尝试\t均值\t最高\t调用\t输入\t缓存输入\t输出\t非缓存输入+输出');
    for (const op of operators) {
      lines.push([op.operatorId, op.totalTokens, op.sharePercent === null ? null : `${decimal(op.sharePercent)}%`,
        `${op.measuredCount}/${op.attemptCount}`, decimal(op.meanTokens), op.maxTokens, op.calls, op.inputTokens,
        op.cachedInputTokens, op.outputTokens, op.uncachedPlusOutputTokens].map((v) => v ?? '未知').join('\t'));
    }
  }
  for (const attempt of attempts) {
    lines.push('', `${attempt.operatorId}  ${attempt.runId}/${attempt.taskId}/${attempt.attemptId}  ` +
      `${attempt.usage?.totalTokens ?? '未知'} token`);
    for (const turn of attempt.turns) lines.push(describeTurn(turn));
  }
  if (unassigned.length) {
    lines.push('', `待归属（实测合计 ${c.unassigned.totalTokens ?? '未知'} token）`);
    for (const turn of unassigned) lines.push(describeTurn(turn));
  }
  return lines.join('\n');
}

async function main() {
  const args = options();
  if (args.help) return help;
  const assignments = args.assignments === undefined ? [] : JSON.parse(await readFile(args.assignments, 'utf8'));
  const threads = [];
  for (const file of args.files) threads.push(await readCodexThread(file, args.parent));
  const report = { parentThreadId: args.parent, ...buildReport(threads, assignments) };
  return args.json ? JSON.stringify(report, null, 2) : format(report);
}

if (import.meta.main) {
  try {
    console.log(await main());
  } catch (error) {
    if (error instanceof SyntaxError) console.error('JSON 格式错误，请核对映射与子线程文件。');
    else if (error.path !== undefined) console.error(`读取输入文件失败（${error.code}）。`);
    else console.error(error.message);
    process.exitCode = 1;
  }
}
