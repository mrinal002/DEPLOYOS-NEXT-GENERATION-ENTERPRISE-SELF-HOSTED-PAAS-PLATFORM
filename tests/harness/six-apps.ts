/** Six apps in one workspace: two sites, two APIs, a background worker and a documentation page, with shared code. */
const pkg = (name: string, o: object = {}) => JSON.stringify({ name, version: '1.0.0', private: true, ...o });
const site = (name: string, code: string) => ({
  [`apps/${name}/package.json`]: pkg(`@six/${name}`, {
    type: 'module',
    scripts: { dev: 'vite', build: 'vite build' },
    dependencies: { '@six/shared': '*' },
    devDependencies: { vite: '^6.0.0' },
  }),
  [`apps/${name}/index.html`]: `<!doctype html><title>${name}</title><script type="module" src="/main.js"></script>`,
  [`apps/${name}/main.js`]: `import { word } from '@six/shared';\ndocument.title = word;\n${code}\n`,
});
export const sixApps = {
  'package.json': pkg('six', {
    workspaces: ['apps/*', 'packages/*'],
    scripts: { start: 'turbo run start', build: 'turbo run build' },
  }),
  'packages/shared/package.json': pkg('@six/shared', {
    main: 'dist/index.js',
    scripts: { build: 'mkdir -p dist && cp index.js dist/index.js' },
  }),
  'packages/shared/index.js': 'export const word = "shared-word";\n',
  ...site('web', "fetch(import.meta.env.VITE_API_URL + '/items');\nfetch('http://localhost:4002/ping');"),
  ...site('admin', "fetch('/api/items');"),
  'apps/docs/index.html': '<!doctype html><title>docs</title>',
  'apps/api/package.json': pkg('@six/api', {
    main: 'index.js',
    dependencies: { pg: '^8.0.0' },
    scripts: { dev: 'nodemon index.js' },
  }),
  'apps/api/.env.example':
    'PORT=4001\nDATABASE_URL=postgres://localhost:5432/x\nJWT_SECRET=change\nAUTH_SERVICE_URL=http://localhost:4002\n',
  'apps/api/index.js': `const { Pool } = require('pg');
const db = new Pool({ connectionString: process.env.DATABASE_URL });
require('http').createServer(async (q, s) => {
  if (q.url === '/api/items' || q.url === '/items') {
    await db.query('create table if not exists hits (n int)');
    await db.query('insert into hits values (1)');
    const auth = await (await fetch(process.env.AUTH_SERVICE_URL + '/ping')).text();
    const { rows } = await db.query('select count(*)::int n from hits');
    s.end(JSON.stringify({ hits: rows[0].n, auth, secret: (process.env.JWT_SECRET || '').length }));
  } else s.end('api');
}).listen(process.env.PORT || 4001);
`,
  'apps/auth/package.json': pkg('@six/auth', { scripts: { start: 'node index.js' } }),
  'apps/auth/index.js':
    "require('http').createServer((q, s) => s.end('auth ' + q.url)).listen(process.env.PORT || 4002);\n",
  'apps/worker/package.json': pkg('@six/worker', { scripts: { start: 'node index.js' } }),
  'apps/worker/index.js': "setInterval(() => console.log('working'), 1000);\n",
};
