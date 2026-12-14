// Long running fixture for the C09 work order.
//
// The second argument is the number of milliseconds to stay alive. It is passed
// through a declared argument template as a validated integer, never as part of a
// command line. On exit it prints one line so a test can prove the process ran to
// completion rather than being reaped by another attempt's cancellation.

import { writeSync } from 'node:fs';

const milliseconds = Number(process.argv[2] ?? 0);
setTimeout(() => {
  writeSync(process.stdout.fd, `slept ${milliseconds}\n`);
}, milliseconds);
