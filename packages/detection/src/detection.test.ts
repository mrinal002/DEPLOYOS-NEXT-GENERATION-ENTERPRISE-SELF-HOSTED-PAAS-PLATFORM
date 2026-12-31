import { describe, expect, it } from 'vitest';
import { detect, type DetectionError, type RepoFiles } from './index';

const repo = (f: Record<string, string>): RepoFiles => ({
  has: (p) => p in f,
  read: (p) => f[p] ?? null,
  list: () => Object.keys(f),
});
const pkg = (dependencies: Record<string, string>, scripts: Record<string, string> = {}, extra = {}) =>
  JSON.stringify({ dependencies, scripts, ...extra });
const plan = (f: Record<string, string>, root = '', o = {}) => detect(repo(f), root, { builder: 'auto', ...o }).plan!;

describe('detection', () => {
  it.each([
    [
      'Next.js',
      { 'package.json': pkg({ next: '15' }, { build: 'next build', start: 'next start' }), 'pnpm-lock.yaml': '' },
      'Node.js',
      'Next.js',
      'pnpm',
      3000,
    ],
    [
      'Nuxt',
      { 'package.json': pkg({ nuxt: '3' }, { build: 'nuxt build' }), 'yarn.lock': '' },
      'Node.js',
      'Nuxt',
      'yarn',
      3000,
    ],
    [
      'React/Vite',
      { 'package.json': pkg({ react: '19', vite: '7' }, { build: 'vite build' }) },
      'Node.js',
      'React',
      'npm',
      8080,
    ],
    [
      'Vue/Vite',
      { 'package.json': pkg({ vue: '3', vite: '7' }, { build: 'vite build' }) },
      'Node.js',
      'Vue',
      'npm',
      8080,
    ],
    [
      'Svelte',
      { 'package.json': pkg({ svelte: '5', vite: '7' }, { build: 'vite build' }) },
      'Node.js',
      'Svelte',
      'npm',
      8080,
    ],
    [
      'Angular',
      { 'package.json': pkg({ '@angular/core': '19' }, { build: 'ng build' }) },
      'Node.js',
      'Angular',
      'npm',
      8080,
    ],
    [
      'Express',
      { 'package.json': pkg({ express: '5' }, { start: 'node s.js' }), 'package-lock.json': '{}' },
      'Node.js',
      'Express',
      'npm',
      3000,
    ],
    [
      'Django',
      { 'requirements.txt': 'Django==5.0', 'manage.py': '', 'site1/wsgi.py': '' },
      'Python',
      'Django',
      'pip',
      8000,
    ],
    ['Flask', { 'requirements.txt': 'flask', 'app.py': '' }, 'Python', 'Flask', 'pip', 8000],
    [
      'FastAPI uv',
      {
        'pyproject.toml': '[project]\ndependencies = ["fastapi>=0.1"]\nrequires-python = ">=3.11"',
        'uv.lock': '',
        'main.py': '',
      },
      'Python',
      'FastAPI',
      'uv',
      8000,
    ],
    [
      'Poetry',
      { 'pyproject.toml': '[tool.poetry.dependencies]\npython = "^3.11"\nflask = "^3"', 'app.py': '' },
      'Python',
      'Flask',
      'poetry',
      8000,
    ],
    [
      'Laravel',
      { 'composer.json': '{"require":{"php":"^8.2","laravel/framework":"^11"}}', 'public/index.php': '' },
      'PHP',
      'Laravel',
      'composer',
      8080,
    ],
    ['Go', { 'go.mod': 'module x\ngo 1.23.1', 'cmd/web/main.go': '' }, 'Go', null, 'go modules', 8080],
    ['Rust', { 'Cargo.toml': '[package]\nname = "api"\n[dependencies]\naxum = "0.8"' }, 'Rust', 'axum', 'cargo', 8080],
    ['Maven', { 'pom.xml': '<java.version>17</java.version> spring-boot' }, 'Java', 'Spring Boot', 'maven', 8080],
    ['Gradle', { 'build.gradle.kts': 'languageVersion = of(21)' }, 'Java', null, 'gradle', 8080],
    [
      '.NET',
      { 'src/Web/Web.csproj': '<Project Sdk="Microsoft.NET.Sdk.Web"><TargetFramework>net9.0</TargetFramework>' },
      '.NET',
      'ASP.NET Core',
      'nuget',
      8080,
    ],
    ['Ruby', { Gemfile: 'gem "sinatra"', 'config.ru': '' }, 'Ruby', 'Sinatra', 'bundler', 3000],
    ['Static', { 'index.html': '' }, 'Static', null, null, 8080],
  ])('%s', (_n, files, language, framework, packageManager, port) => {
    const p = plan(files as Record<string, string>);
    expect(p).toMatchObject({ language, framework, packageManager, port });
    expect(p.dockerfile).toContain('FROM ');
    expect(p.dockerfile).not.toMatch(/undefined|(?<!\/dev\/)null/);
  });
  it('runs every generated image as a non-root user', () => {
    for (const f of [
      { 'package.json': pkg({}, { start: 'x' }) },
      { 'requirements.txt': 'flask', 'app.py': '' },
      { 'go.mod': '' },
      { 'pom.xml': '' },
      { Gemfile: '', 'config.ru': '' },
    ] as Record<string, string>[])
      expect(plan(f).dockerfile).toMatch(/^USER (?!root)/m);
    expect(plan({ 'index.html': '' }).dockerfile).toContain('nginx-unprivileged');
  });
  it('prefers a Dockerfile and reads its port', () => {
    const p = plan({ Dockerfile: 'FROM x\nEXPOSE 9000', 'package.json': pkg({}) });
    expect(p).toMatchObject({ dockerfile: null, dockerfilePath: 'Dockerfile', port: 9000, portSource: 'dockerfile' });
  });
  it('warns when a port is only a default', () => {
    const r = detect(repo({ Dockerfile: 'FROM x' }));
    expect(r.plan!.portSource).toBe('default');
    expect(r.warnings.join()).toContain('EXPOSE');
  });
  it('applies overrides', () => {
    const p = plan({ 'package.json': pkg({}, { start: 'x' }) }, '', {
      startCommand: 'node z.js',
      port: 5000,
      runtimeVersion: '20',
    });
    expect(p).toMatchObject({ startCommand: 'node z.js', port: 5000, portSource: 'override', runtimeVersion: '20' });
    expect(p.dockerfile).toContain('exec node z.js');
  });
  it('quotes commands so they cannot add Dockerfile instructions', () => {
    const p = plan({ 'package.json': pkg({}, { start: 'x' }) }, '', { buildCommand: 'echo "a" && b' });
    expect(p.dockerfile).toContain(String.raw`echo \"a\" && b`);
  });
  it('handles monorepos, compose files and environment examples', () => {
    const files = repo({
      'turbo.json': '{}',
      'package.json': '{}',
      'apps/web/package.json': pkg({}, { start: 'x' }),
      'apps/web/compose.yaml': 'services:\n  db: { image: "postgres:17" }\n  web: { build: . }',
      'apps/web/.env.example': 'API_KEY=\nPORT=1\n#X=1',
    });
    const r = detect(files, 'apps/web');
    expect(r.monorepo).toEqual({ tool: 'Turborepo', packages: ['apps/web'] });
    expect(r.composeServices).toEqual([
      { name: 'db', image: 'postgres:17', build: null },
      { name: 'web', image: null, build: '.' },
    ]);
    expect(r.plan!.requiredVariables).toEqual(['API_KEY']);
  });
  it('explains failures', () => {
    expect(() => detect(repo({ 'README.md': '' }))).toThrow('No supported language');
    expect(() => detect(repo({ 'package.json': '{}' }))).toThrow('start command');
    expect(() => detect(repo({ 'package.json': '{bad' }))).toThrow('No supported language');
    expect(() => detect(repo({}), '', { builder: 'dockerfile' })).toThrow('Dockerfile was not found');
  });
});

describe('apps in subfolders', () => {
  const failing = (f: Record<string, string>, root = '') => {
    try {
      detect(repo(f), root);
    } catch (e) {
      return e as DetectionError;
    }
    throw new Error('It should not have found an app');
  };
  const stub = { 'package.json': pkg({ 'some-lib': '1' }), 'package-lock.json': '' };
  it('offers each app when the top folder starts nothing, with the settings that build it', () => {
    const e = failing({
      ...stub,
      'admin/package.json': pkg({ vue: '3', vite: '7' }, { build: 'vite build' }),
      'admin/Dockerfile':
        'FROM node AS build\nCOPY admin/package.json ./\nCOPY admin/ .\nFROM nginx\nCOPY --from=build /app/dist /x\nCOPY docker/nginx/admin.conf /etc/\nEXPOSE 80',
      'docker/nginx/Dockerfile': 'FROM nginx',
      'docker/nginx/admin.conf': '',
      'backend/Dockerfile': 'FROM sdk\nCOPY App.sln ./\nCOPY src/Api/Api.csproj ./src/Api/\nCOPY . .',
      'backend/App.sln': '',
      'backend/src/Api/Api.csproj': '<Project Sdk="Microsoft.NET.Sdk.Web">',
      'client/package.json': pkg({ nuxt: '4' }, { build: 'nuxt build' }),
      'docs/package.json': pkg({ express: '5' }, { start: 'node .' }),
      'tests/fake/package.json': pkg({ express: '5' }, { start: 'node .' }),
    });
    expect(e.report.apps).toEqual([
      { path: 'admin', rootDirectory: '', dockerfilePath: 'admin/Dockerfile', language: 'Node.js', framework: 'Vue' },
      {
        path: 'backend',
        rootDirectory: 'backend',
        dockerfilePath: 'Dockerfile',
        language: '.NET',
        framework: 'ASP.NET Core',
      },
      { path: 'client', rootDirectory: 'client', dockerfilePath: null, language: 'Node.js', framework: 'Nuxt' },
    ]);
    expect(e.message).toMatch(/3 apps in subfolders.*admin, backend, client/);
  });
  it('takes the port of the final image, not of a development stage', () => {
    const f = 'FROM node AS dev\nEXPOSE 5173\nFROM nginx AS prod\nEXPOSE 80\n';
    expect(plan({ Dockerfile: f }).port).toBe(80);
    expect(plan({ Dockerfile: 'FROM node AS base\nEXPOSE 3000\nFROM base\nCMD x' }).port).toBe(3000);
  });
  it('is not stopped by a package.json that only holds tooling', () => {
    const p = plan({ ...stub, 'requirements.txt': 'flask', 'app.py': '' });
    expect([p.language, p.framework]).toEqual(['Python', 'Flask']);
  });
  it('keeps the plain message when there is nothing below either', () => {
    expect(failing(stub).message).toMatch(/Set a start command/);
    expect(failing({ 'README.md': '' }).message).toMatch(/No supported language/);
  });
});
