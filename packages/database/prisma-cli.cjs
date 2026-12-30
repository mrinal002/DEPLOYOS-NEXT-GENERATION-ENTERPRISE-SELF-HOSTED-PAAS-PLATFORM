// Runs the Prisma command line from this package, wherever it was installed: `node prisma-cli.cjs migrate deploy`.
const { spawnSync } = require('node:child_process');
const { dirname, join } = require('node:path');
const cli = join(dirname(require.resolve('prisma/package.json')), 'build/index.js');
process.exit(
  spawnSync(process.execPath, [cli, ...process.argv.slice(2)], { cwd: __dirname, stdio: 'inherit' }).status ?? 1,
);
