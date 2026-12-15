import { parseArgs } from 'node:util';
import { runArtReview } from './index.mjs';

const usage = 'npm run studio:review -- --plan <file> --out <new-dir>';
try {
  const { values } = parseArgs({
    options: { plan: { type: 'string' }, out: { type: 'string' }, help: { type: 'boolean' } },
  });
  if (values.help) {
    console.log(usage);
  } else if (!values.plan || !values.out) {
    console.error(usage);
    process.exitCode = 2;
  } else {
    const result = await runArtReview({ planPath: values.plan, outputDirectory: values.out });
    console.log(JSON.stringify(result, null, 2));
    if (result.statusType !== 'Ok') process.exitCode = 1;
  }
} catch (error) {
  // Never print native diagnostics or project paths on the portable channel.
  const code = error.code ?? 'ReviewFailed';
  if (code.startsWith('ERR_PARSE_ARGS')) {
    console.error(usage);
    process.exitCode = 2;
  } else {
    console.error(JSON.stringify({ code, field: error.reviewField }));
    process.exitCode = 1;
  }
}
