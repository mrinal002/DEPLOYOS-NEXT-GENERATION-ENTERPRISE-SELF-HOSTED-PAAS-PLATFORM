import { describe, expect, it } from 'vitest';
import { sixApps } from '../../../tests/harness/six-apps.js';
import { detect, findStack, type RepoFiles } from './index.js';

const repo = (f: Record<string, string>): RepoFiles => ({
  has: (p) => p in f,
  read: (p) => f[p] ?? null,
  list: () => Object.keys(f),
});
const pkg = (dependencies: object, scripts: object = {}, o: object = {}) =>
  JSON.stringify({ dependencies, scripts, ...o });
const site = pkg({ react: '1' }, { build: 'vite build' }, { devDependencies: { vite: '5' } });
const by = (r: ReturnType<typeof findStack>, n: string) => r!.services.find((s) => s.name === n)!;

describe('a repository with several apps and no Compose file', () => {
  const files = {
    'README.md':
      '```\nVITE_API_URL = https://x.vercel.app/api\nVITE_TOKEN_NAME = tok\nSALT_ROUNDS = 10\nJWT_SECRET = abc\n```',
    'client/package.json': site,
    'client/src/a.js':
      'fetch(import.meta.env.VITE_API_URL + import.meta.env.VITE_TOKEN_NAME); fetch("http://localhost:5000/x")',
    'server/package.json': pkg({ express: '4', mongoose: '8' }, {}, { main: 'index.js' }),
    'server/index.js':
      'mongoose.connect(process.env.MONGO_URI); const o = process.env.CLIENT_URL, r = process.env.SALT_ROUNDS, j = process.env.JWT_SECRET, s = process.env.STRIPE_SECRET_KEY;\n// process.env.OLD\napp.listen(5000)',
  };
  const r = findStack(repo(files))!;
  it('connects the apps, their database and one address', () => {
    expect(r.services.map((s) => [s.name, s.isPublic])).toEqual([
      ['client-web', true],
      ['mongo', false],
      ['client', false],
      ['server', false],
    ]);
    expect(by(r, 'server')).toMatchObject({ port: 5000, dependsOn: ['mongo'], rootDirectory: 'server' });
    expect(by(r, 'server').environment).toMatchObject({
      MONGO_URI: 'mongodb://mongo:27017/app',
      CLIENT_URL: 'http://localhost:40001',
    });
    expect(by(r, 'client').environment.VITE_API_URL).toBe('http://localhost:40001/_server/api');
    expect(r.hosts).toEqual([{ example: 'localhost:40001', service: 'client-web' }]);
    expect(by(r, 'client-web').command!.join()).toContain("sub_filter 'http://localhost:5000'");
  });
  it('creates its own secrets and never invents a key of another company', () => {
    const v = (k: string) => r.variables.find((x) => x.key === k);
    expect(v('JWT_SECRET')).toMatchObject({ value: '', generate: { format: 'hex' }, secret: true });
    expect(v('SALT_ROUNDS')).toMatchObject({ value: '10', generate: null });
    expect(v('STRIPE_SECRET_KEY')).toMatchObject({ value: '', generate: null });
    expect(v('OLD')).toBeUndefined();
    expect(r.warnings.join()).toContain('STRIPE_SECRET_KEY');
  });
  it('gives a single app its database, and is not used for a lone one', () => {
    const one = {
      'package.json': pkg({ express: '4', pg: '8' }, { start: 'node a.js' }),
      'a.js': 'process.env.DATABASE_URL; process.env.DB_HOST',
    };
    const s = findStack(repo(one));
    expect(s!.services.map((x) => [x.name, x.isPublic])).toEqual([
      ['postgres', false],
      ['app', true],
    ]);
    expect(by(s, 'app').environment).toEqual({
      DATABASE_URL: 'postgresql://app:${DEPLOYOS_DB_PASSWORD}@postgres:5432/app',
      DB_HOST: 'postgres',
    });
    expect(findStack(repo({ 'package.json': pkg({ express: '4' }, { start: 'node a.js' }) }))).toBeNull();
    expect(findStack(repo({ 'README.md': 'hi' }))).toBeNull();
  });
});
it('starts Node.js programs that only say how to develop them', () => {
  const start = (f: Record<string, string>) => detect(repo(f)).plan!;
  expect(
    start({
      'package.json': pkg({ express: '4' }, { dev: 'nodemon src/start.js' }),
      'src/start.js': 'const PORT = 4100; app.listen(PORT)',
    }),
  ).toMatchObject({ startCommand: 'node src/start.js', port: 4100 });
  expect(
    start({ 'package.json': pkg({ express: '4' }), 'src/server.ts': 'app.listen(process.env.PORT || 5000)' }),
  ).toMatchObject({ startCommand: 'npx --yes tsx src/server.ts', port: 3000 });
});
it('offers the images a repository publishes', () => {
  const c = (image: string) => `services:\n  db: { image: postgres }\n  api: { ${image} }`;
  const r = findStack(
    repo({
      'compose.yml': c('build: ./api'),
      'compose.hub.yml': c('image: "${NS}/shop:api-${IMAGE_TAG:?}"'),
      'api/Dockerfile': 'FROM x',
      '.env.example': 'NS=acme\nIMAGE_TAG=local',
    }),
  );
  expect([by(r, 'api').published, by(r, 'api').image, by(r, 'db').published]).toEqual([
    'acme/shop:api-latest',
    null,
    null,
  ]);
});

describe('a workspace with six apps', () => {
  const r = findStack(repo(sixApps))!;
  it('runs every app, and none of the shared packages', () => {
    expect(r.services.map((s) => s.name).sort()).toEqual([
      'admin',
      'admin-web',
      'api',
      'auth',
      'docs',
      'postgres',
      'web',
      'web-web',
      'worker',
    ]);
    expect(r.services.filter((s) => s.isPublic).map((s) => s.name)).toEqual(['web-web', 'docs', 'admin-web']);
    expect(by(r, 'worker')).toMatchObject({ portless: true, port: null });
    expect(by(r, 'api').environment).toMatchObject({ AUTH_SERVICE_URL: 'http://auth:3000' });
    expect(by(r, 'web-web').command!.join()).toContain(
      "sub_filter 'http://localhost:4002' '$$scheme_in://$$http_host/_server-auth'",
    );
  });
  it('builds an app with the packages it imports', () => {
    const p = detect(repo(sixApps), '', { builder: 'auto', workspace: 'apps/web' }).plan!;
    expect(p).toMatchObject({ installCommand: 'npm install', outputDirectory: 'apps/web/dist' });
    expect(p.buildCommand).toBe('(cd packages/shared && npm run build) && (cd apps/web && npm run build)');
    expect(detect(repo(sixApps), '', { builder: 'auto', workspace: 'apps/auth' }).plan!.startCommand).toBe(
      'sh -c "cd apps/auth && exec npm run start"',
    );
  });
});

it('is not fooled by a Compose file that only holds a developer database', () => {
  const app = {
    'package.json': pkg({ express: '4', pg: '8' }, { start: 'node a.js' }, { packageManager: 'bun@1.2.0' }),
    'a.js': 'process.env.DATABASE_URL',
  };
  const r = findStack(
    repo({ ...app, 'compose.yml': 'services:\n  db: { image: postgres }\n  ui: { image: dpage/pgadmin4 }' }),
  );
  expect(r!.services.map((s) => s.name)).toEqual(['postgres', 'app']);
  expect(detect(repo(app)).plan!.dockerfile).toContain('npm install -g bun@1');
});

const csproj = (sdk: string, body = '') =>
  `<Project Sdk="Microsoft.NET.Sdk${sdk}"><PropertyGroup><TargetFramework>net10.0</TargetFramework>${body}</PropertyGroup></Project>`;
describe('.NET and Java solutions', () => {
  const files = {
    'Shop.sln': '',
    'src/Web/Web.csproj': `${csproj('.Web')}<ProjectReference Include="..\\Data\\Data.csproj" />`,
    'src/Web/Program.cs': 'builder.Configuration.GetConnectionString("Shop")',
    'src/Orders.API/Orders.API.csproj': csproj('.Web'),
    'src/Data/Data.csproj': `${csproj('')}<PackageReference Include="Npgsql.EntityFrameworkCore.PostgreSQL" />`,
    'src/AppHost/AppHost.csproj': csproj('.Web', '<IsAspireHost>true</IsAspireHost>'),
    'tests/Web.Tests/Web.Tests.csproj': csproj(''),
  };
  it('runs the servers, not the libraries, and builds them inside the solution', () => {
    const r = findStack(repo(files))!;
    expect(r.services.map((s) => s.name).sort()).toEqual(['orders-api', 'postgres', 'web']);
    expect(by(r, 'web').environment).toMatchObject({
      ConnectionStrings__Shop: expect.stringContaining('Host=postgres;Port=5432'),
      'services__orders-api__http__0': 'http://orders-api:8080',
    });
    const p = detect(repo(files), '', { builder: 'auto', workspace: 'src/Web' }).plan!;
    expect(p.buildCommand).toBe('dotnet publish src/Web/Web.csproj -c Release -o /out');
    expect(p.dockerfile).toContain('dotnet/aspnet:10.0');
  });
  it('says so when a repository is not something a server can run', () => {
    const wpf = repo({ 'src/Ui/Ui.csproj': csproj('', '<UseWPF>true</UseWPF>') });
    expect(findStack(wpf)).toBeNull();
    expect(() => detect(wpf)).toThrow('program for Windows');
    expect(() => detect(repo({ 'src/Lib/Lib.csproj': csproj('') }))).toThrow('library or tool');
  });
  it('builds one Maven module with the ones it uses', () => {
    const boot = '<artifactId>spring-boot-maven-plugin</artifactId>';
    const maven = repo({
      'pom.xml': '<packaging>pom</packaging><modules><module>a</module><module>b</module></modules>',
      'a/pom.xml': boot,
      'b/pom.xml': boot,
      'common/pom.xml': '<project/>',
    });
    expect(findStack(maven)!.services.map((s) => s.name)).toEqual(['a', 'b']);
    expect(detect(maven, '', { builder: 'auto', workspace: 'a' }).plan!.buildCommand).toBe(
      'mvn -B -DskipTests -pl a -am package',
    );
  });
});

it('leaves out code for other programs and images that only carry files', () => {
  const crate = (name: string) => `[package]\nname = "${name}"\n`;
  const r = findStack(
    repo({
      'Cargo.toml': '[workspace]\nmembers = ["bin/core", "bin/agent", "lib/shared"]\n',
      'Cargo.lock': '',
      'bin/core/Cargo.toml': crate('core'),
      'bin/core/src/main.rs': '',
      'bin/agent/Cargo.toml': crate('agent'),
      'bin/agent/src/main.rs': '',
      'lib/shared/Cargo.toml': crate('shared'),
      'lib/shared/src/lib.rs': '',
      'ui/Dockerfile': 'FROM node AS b\nRUN x\nFROM scratch\nCOPY --from=b /dist /ui\n',
    }),
  )!;
  expect(r.services.map((s) => s.name).sort()).toEqual(['agent', 'core']);
  expect(by(r, 'core')).toMatchObject({ workspace: 'bin/core', rootDirectory: '' });
});
