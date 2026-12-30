import { describe, expect, it } from 'vitest';
import { detect, type RepoFiles } from './index';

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
