import { createPrisma } from '@deployos/database';
import { randomToken, sha256 } from '@deployos/security';

/** Commands for the installer, run inside the control-plane container: `server-token <name> <roles>` prints a one-time registration token. */
async function main([command, name, roles]: string[]) {
  if (command !== 'server-token' || !name || !/^(build|runtime)(,(build|runtime))?$/.test(roles ?? ''))
    throw new Error('Usage: cli.js server-token <name> <build,runtime>');
  const db = createPrisma(),
    token = randomToken();
  await db.serverToken.create({
    data: { name, roles: roles!.split(','), tokenHash: sha256(token), expiresAt: new Date(Date.now() + 3600000) },
  });
  await db.$disconnect();
  process.stdout.write(`${token}\n`);
}
main(process.argv.slice(2)).catch((e: Error) => {
  process.stderr.write(`${e.message}\n`);
  process.exit(1);
});
