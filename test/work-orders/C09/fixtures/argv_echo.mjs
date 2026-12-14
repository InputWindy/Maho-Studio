// Argument vector probe for the C09 work order.
//
// The managed process launcher must pass every argument as one vector element
// with no command interpreter in between. This fixture prints exactly what it
// received, so a test can prove that a value such as `a && b` arrived as one
// argument and that no shell expanded it. It also reports two environment
// variables so the allow-list can be observed from inside the child.

import { writeSync } from 'node:fs';

const payload = JSON.stringify({
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  env: {
    MAHO_TEST_VALUE: process.env.MAHO_TEST_VALUE ?? null,
    MAHO_C09_SECRET: process.env.MAHO_C09_SECRET ?? null,
  },
});
writeSync(process.stdout.fd, `${payload}\n`);
