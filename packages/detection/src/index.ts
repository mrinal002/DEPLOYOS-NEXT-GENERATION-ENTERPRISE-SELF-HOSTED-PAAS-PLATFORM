import type { BuildOverrides, BuildPlan, DetectionReport, StackReport } from '@deployos/contracts';
import { parse as parseYaml } from 'yaml';
import { appsStack, type App } from './apps.js';
import { composeStack, isInfrastructure } from './compose.js';
import { renderDockerfile } from './dockerfile.js';

/** Read-only view of a repository. `read` returns null for missing files and must not follow links outside it. */
export interface RepoFiles {
  has(path: string): boolean;
  read(path: string): string | null;
  list(): string[];
}
export class DetectionError extends Error {
  constructor(
    message: string,
    public report: DetectionReport,
  ) {
    super(message);
  }
}

export type Draft = Omit<BuildPlan, 'dockerfile' | 'dockerfilePath' | 'port' | 'portSource'> & {
  base: 'node' | 'python' | 'php' | 'go' | 'rust' | 'java' | 'dotnet' | 'ruby' | 'static';
  frameworkPort: number | null;
  hasLockfile: boolean;
  extra: Record<string, string>;
};
type Ctx = {
  files: RepoFiles;
  root: string;
  note: (file: string, finding: string) => void;
  warn: (m: string) => void;
  read: (p: string) => string | null;
  has: (p: string) => boolean;
};
type PackageJson = {
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  engines?: { node?: string };
  packageManager?: string;
  main?: string;
  workspaces?: unknown;
};

const version = (text: string | null | undefined, fallback: string, parts = 1) => {
  const m = /(\d+(?:\.\d+){0,2})/.exec(text ?? '');
  return m ? m[1]!.split('.').slice(0, parts).join('.') : fallback;
};
const json = <T>(text: string | null): T | null => {
  try {
    return text ? (JSON.parse(text) as T) : null;
  } catch {
    return null;
  }
};
const draft = (d: Partial<Draft> & Pick<Draft, 'base' | 'language'>): Draft => ({
  framework: null,
  runtimeVersion: null,
  packageManager: null,
  installCommand: null,
  buildCommand: null,
  startCommand: null,
  outputDirectory: null,
  healthCheckPath: null,
  requiredVariables: [],
  recommended: { cpu: 0.5, memoryMb: 512 },
  frameworkPort: null,
  hasLockfile: false,
  extra: {},
  ...d,
});

/** The port of a program that always listens on the same one, whatever PORT says. */
function fixedPort(source: string | null) {
  if (!source || /env\.PORT|env\[['"]PORT/.test(source)) return null;
  const m = /\.listen\(\s*(\d{4,5})\b/.exec(source) ?? /\bport\s*[:=]\s*(\d{4,5})\b/i.exec(source);
  return m && Number(m[1]) < 65536 ? Number(m[1]) : null;
}
function node(c: Ctx): Draft | null {
  const raw = c.read('package.json');
  if (raw === null) return null;
  const pkg = json<PackageJson>(raw);
  if (!pkg) {
    c.warn('package.json is not valid JSON');
    return null;
  }
  const deps = { ...pkg.devDependencies, ...pkg.dependencies };
  const scripts = pkg.scripts ?? {};
  c.note('package.json', 'Node.js project');
  const lock = (
    ['pnpm-lock.yaml', 'yarn.lock', 'package-lock.json', 'npm-shrinkwrap.json', 'bun.lock', 'bun.lockb'] as const
  ).find((f) => c.has(f));
  const declared = /^(pnpm|yarn|npm|bun)@/.exec(pkg.packageManager ?? '')?.[1];
  const pm =
    declared ??
    (lock?.startsWith('pnpm') ? 'pnpm' : lock?.startsWith('yarn') ? 'yarn' : lock?.startsWith('bun') ? 'bun' : 'npm');
  if (lock) c.note(lock, `${pm} lockfile`);
  else c.warn('No lockfile found, so dependency versions may change between builds');
  const berry = pm === 'yarn' && (/^yarn@[2-9]/.test(pkg.packageManager ?? '') || c.has('.yarnrc.yml'));
  const installCommand =
    pm === 'bun'
      ? `bun install${lock ? ' --frozen-lockfile' : ''}`
      : pm === 'pnpm'
        ? `pnpm install${lock ? ' --frozen-lockfile' : ''}`
        : pm === 'yarn'
          ? `yarn install${lock ? (berry ? ' --immutable' : ' --frozen-lockfile') : ''}`
          : lock
            ? 'npm ci'
            : 'npm install';
  const run = (s: string) => (pm === 'npm' ? `npm run ${s}` : `${pm} ${s === 'start' ? 'start' : `run ${s}`}`);
  const base = {
    base: 'node' as const,
    language: 'Node.js',
    packageManager: pm,
    installCommand,
    hasLockfile: !!lock,
    runtimeVersion: version(c.read('.nvmrc') ?? c.read('.node-version') ?? pkg.engines?.node, '22'),
    buildCommand:
      [
        // Its client is code that has to be generated, and installing a workspace does not do that.
        c.has('prisma/schema.prisma') &&
          !/prisma generate/.test(Object.values(scripts).join('\n')) &&
          'npx prisma generate',
        scripts.build && run('build'),
      ]
        .filter(Boolean)
        .join(' && ') || null,
    startCommand: scripts.start ? run('start') : null,
  };
  const is = (framework: string, dep: string) => c.note('package.json', `${framework} (${dep})`);
  const spa = (framework: string, dep: string, outputDirectory: string) => {
    is(framework, dep);
    return draft({
      ...base,
      framework,
      outputDirectory,
      startCommand: null,
      frameworkPort: 8080,
      extra: { serve: 'static' },
      recommended: { cpu: 0.25, memoryMb: 256 },
    });
  };

  if (deps.next) {
    is('Next.js', 'next');
    const cfg =
      ['next.config.js', 'next.config.mjs', 'next.config.ts'].map((f) => c.read(f)).find((v) => v !== null) ?? '';
    if (/output\s*:\s*['"]export['"]/.test(cfg)) return spa('Next.js', 'static export', 'out');
    return draft({
      ...base,
      framework: 'Next.js',
      frameworkPort: 3000,
      startCommand: base.startCommand ?? 'npx next start',
      recommended: { cpu: 1, memoryMb: 1024 },
    });
  }
  if (deps.nuxt) {
    is('Nuxt', 'nuxt');
    return draft({
      ...base,
      framework: 'Nuxt',
      frameworkPort: 3000,
      startCommand: 'node .output/server/index.mjs',
      recommended: { cpu: 0.5, memoryMb: 768 },
    });
  }
  if (deps['@sveltejs/kit']) {
    if (deps['@sveltejs/adapter-node']) {
      is('SvelteKit', '@sveltejs/adapter-node');
      return draft({
        ...base,
        framework: 'SvelteKit',
        frameworkPort: 3000,
        startCommand: base.startCommand ?? 'node build',
      });
    }
    if (deps['@sveltejs/adapter-static']) return spa('SvelteKit', '@sveltejs/adapter-static', 'build');
    c.warn('SvelteKit needs @sveltejs/adapter-node or @sveltejs/adapter-static to run here');
  }
  if (deps['@angular/core'] && !scripts['serve:ssr']) {
    const ng = json<{
      projects?: Record<
        string,
        { architect?: { build?: { builder?: string; options?: { outputPath?: string | { base: string } } } } }
      >;
    }>(c.read('angular.json'));
    const [name, project] = Object.entries(ng?.projects ?? {})[0] ?? ['app', undefined];
    const out = project?.architect?.build?.options?.outputPath;
    const dir = (typeof out === 'string' ? out : out?.base) ?? `dist/${name}`;
    return spa(
      'Angular',
      '@angular/core',
      /:application$/.test(project?.architect?.build?.builder ?? '') ? `${dir}/browser` : dir,
    );
  }
  if (deps['@nestjs/core']) {
    is('NestJS', '@nestjs/core');
    return draft({
      ...base,
      framework: 'NestJS',
      frameworkPort: 3000,
      startCommand: scripts['start:prod'] ? run('start:prod') : (base.startCommand ?? 'node dist/main'),
    });
  }
  const server = ['express', 'fastify', 'koa', '@hapi/hapi', 'hono'].find((d) => pkg.dependencies?.[d]);
  if (!server && deps['react-scripts']) return spa('React', 'react-scripts', 'build');
  if (!server && deps.vite && base.buildCommand && !(scripts.start && !/vite/.test(scripts.start))) {
    const framework = deps.react ? 'React' : deps.vue ? 'Vue' : deps.svelte ? 'Svelte' : 'Vite';
    return spa(framework, 'vite', 'dist');
  }
  if (server) is(server, server);
  const file = [
    pkg.main,
    // What developers start is the same program, only with a watcher around it.
    /(?:nodemon|node|tsx|ts-node(?:-dev)?)\s+(?:watch\s+|--?[\w-]+(?:=\S+)?\s+)*([\w./-]+\.[cm]?[jt]s)\b/.exec(
      `${scripts.start ?? ''}\n${scripts.dev ?? ''}\n${scripts.serve ?? ''}`,
    )?.[1],
    ...['server', 'index', 'app', 'main'].flatMap((f) => [`${f}.js`, `src/${f}.js`, `${f}.mjs`, `src/${f}.mjs`]),
    ...['server', 'index', 'app', 'main'].flatMap((f) => [`src/${f}.ts`, `${f}.ts`]),
  ]
    .map((f) => f?.replace(/^\.\//, ''))
    .find((f): f is string => !!f && /^[\w./-]+$/.test(f) && c.has(f));
  const entry = base.startCommand ?? (file ? (/ts$/.test(file) ? `npx --yes tsx ${file}` : `node ${file}`) : null);
  return draft({
    ...base,
    framework: server ? server[0]!.toUpperCase() + server.slice(1) : null,
    frameworkPort: fixedPort(file ? c.read(file) : null) ?? 3000,
    startCommand: entry,
  });
}

function python(c: Ctx): Draft | null {
  const marker = ['pyproject.toml', 'requirements.txt', 'Pipfile', 'setup.py'].find(c.has);
  if (!marker) return null;
  const pyproject = c.read('pyproject.toml') ?? '';
  const text = `${pyproject}\n${c.read('requirements.txt') ?? ''}\n${c.read('Pipfile') ?? ''}`.toLowerCase();
  const needs = (n: string) => new RegExp(`(^|["'\\s])${n}(\\[|["'\\s=<>~!;,]|$)`, 'm').test(text);
  c.note(marker, 'Python project');
  const pm = c.has('uv.lock') ? 'uv' : /\[tool\.poetry/.test(pyproject) || c.has('poetry.lock') ? 'poetry' : 'pip';
  if (pm !== 'pip') c.note(c.has(`${pm}.lock`) ? `${pm}.lock` : 'pyproject.toml', `Uses ${pm}`);
  const installCommand =
    pm === 'uv'
      ? 'uv sync --frozen --no-dev'
      : pm === 'poetry'
        ? 'poetry install --only main --no-root'
        : c.has('requirements.txt')
          ? 'pip install -r requirements.txt'
          : 'pip install .';
  const base = {
    base: 'python' as const,
    language: 'Python',
    packageManager: pm,
    installCommand,
    hasLockfile: pm !== 'pip',
    runtimeVersion: version(
      c.read('.python-version') ??
        c.read('runtime.txt') ??
        /requires-python\s*=\s*"([^"]+)"/.exec(pyproject)?.[1] ??
        /^python\s*=\s*"([^"]+)"/m.exec(pyproject)?.[1],
      '3.12',
      2,
    ),
    frameworkPort: 8000,
  };
  const module = (...names: string[]) =>
    names
      .find((n) => c.has(n))
      ?.replace(/\.py$/, '')
      .replace(/\//g, '.');
  if (needs('django') || c.has('manage.py')) {
    c.note(c.has('manage.py') ? 'manage.py' : marker, 'Django');
    const wsgi = c.files
      .list()
      .filter((f) => inRoot(f, c.root))
      .map((f) => f.slice(c.root ? c.root.length + 1 : 0))
      .find((f) => /^[^/]+\/wsgi\.py$/.test(f));
    if (!needs('gunicorn')) c.warn('gunicorn is not in the dependencies, so DeployOS installs it');
    return draft({
      ...base,
      framework: 'Django',
      extra: { ensure: 'gunicorn' },
      buildCommand: /STATIC_ROOT/.test(c.read(`${wsgi?.split('/')[0]}/settings.py`) ?? '')
        ? 'python manage.py collectstatic --noinput'
        : null,
      startCommand: wsgi ? `gunicorn ${wsgi.split('/')[0]}.wsgi --bind 0.0.0.0:$PORT` : null,
    });
  }
  if (needs('fastapi')) {
    c.note(marker, 'FastAPI');
    const m = module('main.py', 'app.py', 'app/main.py', 'src/main.py');
    return draft({
      ...base,
      framework: 'FastAPI',
      extra: { ensure: 'uvicorn' },
      startCommand: m ? `uvicorn ${m}:app --host 0.0.0.0 --port $PORT` : null,
    });
  }
  if (needs('flask')) {
    c.note(marker, 'Flask');
    const m = module('app.py', 'main.py', 'wsgi.py', 'app/__init__.py')?.replace(/\.__init__$/, '');
    return draft({
      ...base,
      framework: 'Flask',
      extra: { ensure: 'gunicorn' },
      startCommand: m ? `gunicorn ${m}:app --bind 0.0.0.0:$PORT` : null,
    });
  }
  const m = ['main.py', 'app.py', 'server.py'].find(c.has);
  return draft({ ...base, startCommand: m ? `python ${m}` : null });
}

function php(c: Ctx): Draft | null {
  const composer = json<{ require?: Record<string, string> }>(c.read('composer.json'));
  if (!composer && !c.has('index.php')) return null;
  c.note(composer ? 'composer.json' : 'index.php', 'PHP project');
  const laravel = !!composer?.require?.['laravel/framework'];
  if (laravel) c.note('composer.json', 'Laravel');
  const front = c.has('public/index.php') ? 'public' : '.';
  return draft({
    base: 'php',
    language: 'PHP',
    framework: laravel ? 'Laravel' : null,
    runtimeVersion: version(composer?.require?.php, '8.3', 2),
    packageManager: composer ? 'composer' : null,
    hasLockfile: c.has('composer.lock'),
    installCommand: composer ? 'composer install --no-dev --optimize-autoloader --no-interaction --no-scripts' : null,
    startCommand: 'apache2-foreground',
    outputDirectory: front,
    frameworkPort: 8080,
    requiredVariables: laravel ? ['APP_KEY'] : [],
  });
}
function go(c: Ctx): Draft | null {
  const mod = c.read('go.mod');
  if (mod === null) return null;
  c.note('go.mod', 'Go module');
  const cmd = c.files
    .list()
    .filter((f) => inRoot(f, c.root))
    .map((f) => f.slice(c.root ? c.root.length + 1 : 0))
    .find((f) => /^cmd\/[^/]+\/main\.go$/.test(f));
  const pkg = c.has('main.go') ? '.' : cmd ? `./${cmd.replace(/\/main\.go$/, '')}` : '.';
  const framework =
    ['gin-gonic/gin', 'labstack/echo', 'gofiber/fiber', 'go-chi/chi'].find((f) => mod.includes(f))?.split('/')[1] ??
    null;
  return draft({
    base: 'go',
    language: 'Go',
    framework,
    runtimeVersion: version(/^go\s+(\S+)/m.exec(mod)?.[1], '1.24', 2),
    packageManager: 'go modules',
    hasLockfile: c.has('go.sum'),
    installCommand: 'go mod download',
    buildCommand: `CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/app ${pkg}`,
    startCommand: '/app/app',
    frameworkPort: 8080,
    recommended: { cpu: 0.25, memoryMb: 256 },
  });
}
function rust(c: Ctx): Draft | null {
  const cargo = c.read('Cargo.toml');
  if (cargo === null) return null;
  c.note('Cargo.toml', 'Rust crate');
  const bin =
    /\[\[bin\]\][^[]*?name\s*=\s*"([^"]+)"/s.exec(cargo)?.[1] ??
    /\[package\][^[]*?name\s*=\s*"([^"]+)"/s.exec(cargo)?.[1];
  if (!bin) c.warn('Could not find a binary name in Cargo.toml');
  return draft({
    base: 'rust',
    language: 'Rust',
    framework: ['axum', 'actix-web', 'rocket', 'warp'].find((f) => new RegExp(`^${f}\\s*=`, 'm').test(cargo)) ?? null,
    runtimeVersion: '1',
    packageManager: 'cargo',
    hasLockfile: c.has('Cargo.lock'),
    installCommand: null,
    buildCommand: `cargo build --release${c.has('Cargo.lock') ? ' --locked' : ''}`,
    startCommand: bin ? `/app/${bin}` : null,
    extra: { bin: bin ?? '' },
    frameworkPort: 8080,
    recommended: { cpu: 0.25, memoryMb: 256 },
  });
}
const at = (root: string, p: string) => (root ? `${root}/${p}` : p);
function java(c: Ctx): Draft | null {
  const maven = c.read('pom.xml');
  const gradleFile = ['build.gradle.kts', 'build.gradle'].find(c.has);
  if (maven === null && !gradleFile) return null;
  const text = maven ?? c.read(gradleFile!) ?? '';
  // A parent that only lists its modules builds nothing to start.
  if (/<packaging>\s*pom\s*</.test(text)) return null;
  const modules = /\binclude\b/.test(c.read('settings.gradle') ?? c.read('settings.gradle.kts') ?? '');
  if (maven === null && modules && !c.files.list().some((f) => f.startsWith(at(c.root, 'src/main/')))) return null;
  c.note(maven !== null ? 'pom.xml' : gradleFile!, maven !== null ? 'Maven project' : 'Gradle project');
  const spring = /spring-boot|org\.springframework\.boot/.test(text);
  const v =
    /<java\.version>([^<]+)|<maven\.compiler\.release>([^<]+)|languageVersion\D+(\d+)|sourceCompatibility\D+(\d+)/
      .exec(text)
      ?.slice(1)
      .find(Boolean);
  return draft({
    base: 'java',
    language: 'Java',
    framework: spring ? 'Spring Boot' : null,
    runtimeVersion: version(v, '21'),
    packageManager: maven !== null ? 'maven' : 'gradle',
    buildCommand:
      maven !== null
        ? c.has('mvnw')
          ? 'sh ./mvnw -B -DskipTests package'
          : 'mvn -B -DskipTests package'
        : c.has('gradlew')
          ? 'sh ./gradlew --no-daemon build -x test'
          : 'gradle --no-daemon build -x test',
    startCommand: 'java -jar /app/app.jar',
    outputDirectory: maven !== null ? 'target' : 'build/libs',
    frameworkPort: 8080,
    recommended: { cpu: 1, memoryMb: 1024 },
  });
}
/** What a .NET project is for. Only servers and background services can run here. */
export function dotnetKind(text: string): 'web' | 'worker' | 'desktop' | 'library' {
  if (
    /<UseWPF>\s*true|<UseWindowsForms>\s*true|<UseMaui>\s*true|-(windows|android|ios|maccatalyst)|WinExe|VSSDK/i.test(
      text,
    )
  )
    return 'desktop';
  if (/IsAspireHost|Aspire\.AppHost|IsTestProject|Microsoft\.NET\.Test\.Sdk|<OutputType>\s*Library/i.test(text))
    return 'library';
  if (/Sdk="Microsoft\.NET\.Sdk\.Web"/.test(text)) return 'web';
  if (/Sdk="Microsoft\.NET\.Sdk\.Worker"/.test(text)) return 'worker';
  return /<OutputType>\s*Exe/i.test(text) && /Microsoft\.Extensions\.Hosting|Quartz|Hangfire|MassTransit/.test(text)
    ? 'worker'
    : 'library';
}
function dotnet(c: Ctx): Draft | null {
  const rank = { web: 0, worker: 1, desktop: 9, library: 9 };
  const proj = c.files
    .list()
    .filter((f) => inRoot(f, c.root))
    .map((f) => f.slice(c.root ? c.root.length + 1 : 0))
    .filter(
      (f) =>
        /\.csproj$/.test(f) &&
        f.split('/').length <= 3 &&
        /^[\w.\-/]+$/.test(f) &&
        !/(^|[/._-])tests?([/._-]|$)/i.test(f) &&
        !f
          .split('/')
          .slice(0, -1)
          .some((x) => NOT_AN_APP.test(x)),
    )
    .map((f) => ({ f, rank: rank[dotnetKind(c.read(f) ?? '')] }))
    .filter((x) => x.rank < 9)
    .sort((a, b) => a.rank - b.rank || a.f.length - b.f.length)[0]?.f;
  if (!proj) return null;
  c.note(proj, '.NET project');
  const text = c.read(proj) ?? '';
  const name =
    /<AssemblyName>([\w.-]+)</.exec(text)?.[1] ??
    proj
      .split('/')
      .pop()!
      .replace(/\.csproj$/, '');
  return draft({
    base: 'dotnet',
    language: '.NET',
    framework: dotnetKind(text) === 'web' ? 'ASP.NET Core' : null,
    runtimeVersion: version(
      (/<TargetFrameworks?>net(\d[^<;]*)/.exec(text) ??
        /<TargetFrameworks?>net(\d[^<;]*)/.exec(c.files.read('Directory.Build.props') ?? '') ??
        /"version"\s*:\s*"(\d+\.\d+)/.exec(c.files.read('global.json') ?? ''))?.[1],
      '8.0',
      2,
    ),
    packageManager: 'nuget',
    installCommand: `dotnet restore ${proj}`,
    buildCommand: `dotnet publish ${proj} -c Release -o /out`,
    startCommand: `dotnet /app/${name}.dll`,
    frameworkPort: 8080,
  });
}
function ruby(c: Ctx): Draft | null {
  const gemfile = c.read('Gemfile');
  if (gemfile === null) return null;
  c.note('Gemfile', 'Ruby project');
  const rails = /gem ['"]rails['"]/.test(gemfile);
  return draft({
    base: 'ruby',
    language: 'Ruby',
    framework: rails ? 'Rails' : /gem ['"]sinatra['"]/.test(gemfile) ? 'Sinatra' : null,
    runtimeVersion: version(c.read('.ruby-version') ?? /^ruby ['"]([^'"]+)/m.exec(gemfile)?.[1], '3.3', 2),
    packageManager: 'bundler',
    hasLockfile: c.has('Gemfile.lock'),
    installCommand: 'bundle install',
    startCommand: rails
      ? 'bundle exec rails server -b 0.0.0.0 -p $PORT'
      : c.has('config.ru')
        ? 'bundle exec rackup -o 0.0.0.0 -p $PORT'
        : null,
    frameworkPort: 3000,
    requiredVariables: rails ? ['SECRET_KEY_BASE'] : [],
  });
}
function staticSite(c: Ctx): Draft | null {
  const dir = ['index.html', 'public/index.html', 'dist/index.html'].find(c.has);
  if (!dir) return null;
  c.note(dir, 'Static website');
  return draft({
    base: 'static',
    language: 'Static',
    outputDirectory: dir.includes('/') ? dir.split('/')[0]! : '.',
    frameworkPort: 8080,
    extra: { serve: 'static' },
    recommended: { cpu: 0.1, memoryMb: 64 },
  });
}
const DETECTORS = [node, python, php, go, rust, java, dotnet, ruby, staticSite];
const runnable = (d: Draft) => !!d.startCommand || d.extra.serve === 'static';
/** The first stack that can be started wins, so a package.json that only holds tooling does not hide the real app. */
function detectStack(c: Ctx, evidence: DetectionReport['evidence'], warnings: string[]): Draft | null {
  let first: { draft: Draft; evidence: typeof evidence; warnings: string[] } | null = null;
  const from = [evidence.length, warnings.length] as const;
  for (const detector of DETECTORS) {
    const d = detector(c);
    if (d && runnable(d)) return d;
    const found = { evidence: evidence.splice(from[0]), warnings: warnings.splice(from[1]) };
    if (d) first ??= { draft: d, ...found };
  }
  if (!first) return null;
  evidence.push(...first.evidence);
  warnings.push(...first.warnings);
  return first.draft;
}

const MARKER =
  /^(package\.json|Dockerfile|pyproject\.toml|requirements\.txt|Pipfile|manage\.py|composer\.json|index\.php|go\.mod|Cargo\.toml|pom\.xml|build\.gradle(\.kts)?|Gemfile|index\.html|[^/]+\.csproj)$/;
/** Folders that hold tooling, samples or infrastructure rather than something a visitor opens. */
const NOT_AN_APP =
  /^(\..*|node_modules|vendor|tests?|__tests__|e2e|examples?|samples?|fixtures|docs?|docker|deploy|deployment|infra|infrastructure|scripts|tools|packages?-lock|dist|build|out|target|public|static|assets|benchmarks?|playgrounds?|templates?|extra|contrib|src-tauri|cli|sdks?|wwwroot|.*[-_.](tests?|e2e|examples?|samples?))$/i;
/** Whether a Dockerfile was written to be built from the repository's top folder instead of its own. */
function needsTopContext(files: RepoFiles, dir: string, dockerfile: string) {
  const all = files.list();
  const exists = (p: string) => all.some((f) => f === p || f.startsWith(`${p}/`));
  let own = 0,
    top = 0;
  for (const [, args] of dockerfile.replace(/\\\r?\n/g, ' ').matchAll(/^\s*(?:COPY|ADD)\s+(.+)$/gim)) {
    if (/--from=|<<|^\s*\[/.test(args!)) continue;
    for (const s of args!
      .split(/\s+/)
      .filter((a) => a && !a.startsWith('--'))
      .slice(0, -1)) {
      const path = s.replace(/^\.?\//, '').replace(/\/$/, '');
      if (!path || path === '.' || /[*?$[]|^https?:/.test(path)) continue;
      if (exists(`${dir}/${path}`)) own++;
      else if (exists(path)) top++;
    }
  }
  return top > own;
}
/** Looks for apps below `root`, nearest first. Folders inside an app already found belong to that app. */
function findApps(files: RepoFiles, root: string): DetectionReport['apps'] {
  const dirs = new Set<string>();
  for (const f of files.list()) {
    if (!inRoot(f, root)) continue;
    const parts = f.slice(root ? root.length + 1 : 0).split('/'),
      name = parts.pop()!;
    if (
      parts.length >= 1 &&
      parts.length <= 3 &&
      MARKER.test(name) &&
      !parts.some((p, i) => NOT_AN_APP.test(p) && !(/^docs?$/i.test(p) && parts[i - 1] === 'apps'))
    )
      dirs.add([...(root ? [root] : []), ...parts].join('/'));
  }
  const apps: DetectionReport['apps'] = [];
  for (const dir of [...dirs].sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))) {
    if (apps.length >= 20) break;
    if (!/^[A-Za-z0-9._\-/@+]+$/.test(dir) || apps.some((a) => dir.startsWith(`${a.path}/`))) continue;
    const at = (p: string) => `${dir}/${p}`;
    const c: Ctx = {
      files,
      root: dir,
      has: (p) => files.has(at(p)),
      read: (p) => files.read(at(p)),
      note: () => {},
      warn: () => {},
    };
    const d = detectStack(c, [], []),
      dockerfile = c.read('Dockerfile');
    if (dockerfile === null && (!(d && runnable(d)) || notHosted(c, isWorkspace(files)))) continue;
    // An image that only carries files for another image. It has nothing to run.
    const last = dockerfile?.split(/^(?=\s*FROM\s)/im).at(-1) ?? '';
    if (/^\s*FROM\s+scratch\b/i.test(last) && !/^\s*(CMD|ENTRYPOINT)\b/im.test(last)) continue;
    const top = dockerfile !== null && needsTopContext(files, dir, dockerfile);
    apps.push({
      path: dir,
      rootDirectory: top ? '' : dir,
      dockerfilePath: dockerfile === null ? null : top ? at('Dockerfile') : 'Dockerfile',
      language: d?.language ?? 'Docker',
      framework: d?.framework ?? null,
    });
  }
  return apps;
}
/** Why a repository cannot run on a server, when that is clear from what is in it. */
export function unsuitable(files: RepoFiles): string | null {
  const all = files.list();
  const projects = all.filter((f) => f.endsWith('.csproj')).slice(0, 200);
  const kinds = projects
    .filter((f) => !f.split('/').some((x) => NOT_AN_APP.test(x)))
    .map((f) => dotnetKind(files.read(f) ?? ''));
  if (kinds.includes('desktop') && !kinds.includes('web'))
    return 'This is a program for Windows, not a website or server. It needs a Windows desktop, so it cannot run on this server.';
  if (projects.length && !kinds.some((k) => k === 'web' || k === 'worker'))
    return 'This is a .NET library or tool. It has no website or server to start.';
  const p = json<PackageJson>(files.read('package.json')),
    deps = { ...p?.dependencies, ...p?.devDependencies };
  if (
    deps.expo ||
    deps['react-native'] ||
    all.some((f) => /(^|\/)(AndroidManifest\.xml|Podfile|pubspec\.yaml)$/.test(f))
  )
    return 'This is an app for phones. It runs on a phone, not on a server.';
  if (deps.electron || all.some((f) => /(^|\/)tauri\.conf\.json$/.test(f)))
    return 'This is a desktop program. It runs on a computer with a screen, not on a server.';
  return null;
}
/** A package that others import, or an app for phones and desktops. Neither can be opened on a server. */
function notHosted(c: Ctx, workspace: boolean) {
  const cargo = c.read('Cargo.toml');
  if (cargo !== null) return !c.has('src/main.rs') && !/\[\[bin\]\]/.test(cargo);
  if (/^module\s+\S*(terraform-provider|\/sdk|-client)/m.test(c.read('go.mod') ?? '')) return true;
  const build = c.read('pom.xml') ?? c.read('build.gradle.kts') ?? c.read('build.gradle');
  // A module that others use. Something that starts has a plugin that packs it with all it needs.
  if (build !== null)
    return !/spring-boot-maven-plugin|org\.springframework\.boot|quarkus|micronaut|shade|jib|shadow|application|assembly|war</.test(
      build,
    );
  const p = json<PackageJson & { module?: string; exports?: unknown }>(c.read('package.json'));
  if (!p) return false;
  const deps = { ...p.dependencies, ...p.devDependencies };
  if (deps.expo || deps['react-native'] || deps.electron) return true;
  const imported = !!(p.main || p.module || p.exports);
  if (deps.vite && imported && !c.has('index.html')) return true;
  const server = ['express', 'fastify', 'koa', '@hapi/hapi', 'hono', '@nestjs/core', 'next', 'nuxt'].some(
    (d) => p.dependencies?.[d],
  );
  if (workspace && /(^|\/)(packages|libs?)\//.test(`${c.root}/`) && !p.scripts?.start) return true;
  return workspace && !server && !p.scripts?.start && !p.scripts?.dev && !c.has('index.html');
}
const isWorkspace = (files: RepoFiles) =>
  files.has('pnpm-workspace.yaml') || !!json<PackageJson>(files.read('package.json'))?.workspaces;
/** Installs the whole workspace, builds the packages this app imports and then the app, and starts it in its own folder. */
function inWorkspace(c: Ctx, app: Draft, dir: string): Draft {
  const top = node({ ...c, note: () => {}, warn: () => {} });
  if (!top) return app;
  const packages = new Map<string, { dir: string; pkg: PackageJson }>();
  for (const f of c.files
    .list()
    .filter((f) => /^(?!.*node_modules)[\w.@/+-]+\/package\.json$/.test(f))
    .slice(0, 500)) {
    const pkg = json<PackageJson & { name?: string }>(c.files.read(f));
    if (pkg?.name) packages.set(pkg.name, { dir: f.slice(0, -'/package.json'.length), pkg });
  }
  const steps: string[] = [],
    seen = new Set<string>();
  const run = (at: string, command: string) => `(cd ${at} && ${command})`;
  const visit = (pkg: PackageJson | null) => {
    for (const n of Object.keys({ ...pkg?.dependencies, ...pkg?.devDependencies })) {
      const p = packages.get(n);
      if (!p || seen.has(n)) continue;
      seen.add(n);
      visit(p.pkg);
      const made = node({
        ...c,
        root: p.dir,
        has: (x) => c.files.has(`${p.dir}/${x}`),
        read: (x) => c.files.read(`${p.dir}/${x}`),
        note: () => {},
        warn: () => {},
      });
      if (made?.buildCommand)
        steps.push(run(p.dir, made.buildCommand.replace(/\b(npm|yarn|pnpm|bun) run\b/g, `${top.packageManager} run`)));
    }
  };
  visit(json<PackageJson>(c.files.read(`${dir}/package.json`)));
  const own = (command: string) =>
    command.replace(
      /\b(npm|yarn|pnpm|bun) (run|start)\b/g,
      (_m, _p, verb: string) =>
        `${top.packageManager} ${verb === 'start' && top.packageManager === 'bun' ? 'run start' : verb}`,
    );
  if (app.buildCommand) steps.push(run(dir, own(app.buildCommand)));
  return {
    ...app,
    packageManager: top.packageManager,
    hasLockfile: top.hasLockfile,
    installCommand: top.installCommand,
    runtimeVersion: c.files.has(`${dir}/.nvmrc`) ? app.runtimeVersion : top.runtimeVersion,
    buildCommand: steps.join(' && ') || null,
    startCommand: app.startCommand && `sh -c ${JSON.stringify(`cd ${dir} && exec ${own(app.startCommand)}`)}`,
    outputDirectory: app.outputDirectory && `${dir}/${app.outputDirectory}`,
  };
}
const inRoot = (f: string, root: string) => !root || f.startsWith(`${root}/`);

export function detect(files: RepoFiles, rootDirectory = '', o: BuildOverrides = { builder: 'auto' }): DetectionReport {
  const root = rootDirectory.replace(/^\.?\/+|\/+$/g, '').replace(/^\.$/, '');
  const at = (p: string) => (root ? `${root}/${p}` : p);
  const evidence: DetectionReport['evidence'] = [];
  const warnings: string[] = [];
  const c: Ctx = {
    files,
    root,
    has: (p) => files.has(at(p)),
    read: (p) => files.read(at(p)),
    note: (file, finding) => evidence.push({ file: at(file), finding }),
    warn: (m) => warnings.push(m),
  };

  let monorepo: DetectionReport['monorepo'] = null;
  const tool = files.has('nx.json')
    ? 'Nx'
    : files.has('turbo.json')
      ? 'Turborepo'
      : files.has('pnpm-workspace.yaml')
        ? 'pnpm workspaces'
        : json<PackageJson>(files.read('package.json'))?.workspaces
          ? 'npm/Yarn workspaces'
          : null;
  if (tool) {
    monorepo = {
      tool,
      packages: files
        .list()
        .filter((f) => /^(?!.*node_modules)[^/]+(\/[^/]+){1,2}\/package\.json$/.test(f))
        .map((f) => f.replace(/\/package\.json$/, ''))
        .slice(0, 100),
    };
    evidence.push({ file: '.', finding: `Monorepo (${tool})` });
    if (!root) warnings.push('This is a monorepo. Set the root directory to the package you want to deploy.');
    else if (!c.has('pnpm-lock.yaml') && !c.has('yarn.lock') && !c.has('package-lock.json'))
      warnings.push(
        'The build only sees the root directory. Packages that import workspace siblings need a Dockerfile at the repository root.',
      );
  }
  const composeServices: DetectionReport['composeServices'] = [];
  const composeFile = ['compose.yaml', 'compose.yml', 'docker-compose.yml', 'docker-compose.yaml'].find(c.has);
  if (composeFile) {
    try {
      const doc = parseYaml(c.read(composeFile) ?? '', { maxAliasCount: 50 }) as {
        services?: Record<string, { image?: string; build?: string | { context?: string } }>;
      } | null;
      for (const [name, s] of Object.entries(doc?.services ?? {}))
        composeServices.push({
          name,
          image: s?.image ?? null,
          build: typeof s?.build === 'string' ? s.build : (s?.build?.context ?? null),
        });
      c.note(composeFile, `Docker Compose with ${composeServices.length} service(s)`);
      warnings.push(
        'This deploys one app. To run everything in the Compose file together, deploy the whole project instead.',
      );
    } catch {
      warnings.push(`${composeFile} could not be parsed`);
    }
  }
  const envExample = ['.env.example', '.env.sample', '.env.template'].map(c.read).find((v) => v !== null);
  const envKeys = [...(envExample ?? '').matchAll(/^\s*([A-Z][A-Z0-9_]*)\s*=/gm)]
    .map((m) => m[1]!)
    .filter((k) => k !== 'PORT');
  const report = (plan: BuildPlan | null, apps: DetectionReport['apps'] = []): DetectionReport => ({
    plan,
    evidence,
    warnings,
    monorepo,
    composeServices,
    apps,
  });
  /** Nothing starts in this folder. The apps below it are the answer when there are any. */
  const nothingHere = (message: string) => {
    const apps = findApps(files, root);
    if (!apps.length) message = unsuitable(files) ?? message;
    return new DetectionError(
      apps.length
        ? `This repository keeps its ${apps.length === 1 ? 'app' : `${apps.length} apps`} in ${apps.length === 1 ? 'a subfolder' : 'subfolders'}. Set the root directory: ${apps
            .map((a) => a.path)
            .slice(0, 10)
            .join(', ')}`
        : message,
      report(null, apps),
    );
  };

  const dockerfilePath = o.dockerfilePath ?? 'Dockerfile';
  const dockerfile = c.read(dockerfilePath);
  if (o.builder === 'dockerfile' && dockerfile === null)
    throw new DetectionError(`${at(dockerfilePath)} was not found`, report(null));
  let d: Draft | null;
  if (o.workspace) {
    const dir = o.workspace;
    d = detectStack(
      { ...c, root: dir, has: (p) => files.has(`${dir}/${p}`), read: (p) => files.read(`${dir}/${p}`) },
      evidence,
      warnings,
    );
    if (d?.base === 'node') d = inWorkspace(c, d, dir);
    if (d?.base === 'dotnet') {
      const from = (command: string | null) => command && command.replace(/(dotnet \w+ )(\S+\.csproj)/, `$1${dir}/$2`);
      d = { ...d, installCommand: from(d.installCommand), buildCommand: from(d.buildCommand) };
    }
    if (d?.base === 'rust') {
      const name = /\[package\][^[]*?name\s*=\s*"([\w-]+)"/s.exec(files.read(`${dir}/Cargo.toml`) ?? '')?.[1];
      const locked = files.has('Cargo.lock');
      d = { ...d, hasLockfile: locked, buildCommand: `cargo build --release${locked ? ' --locked' : ''} -p ${name}` };
    }
    if (d?.base === 'java')
      d =
        d.packageManager === 'maven'
          ? {
              ...d,
              buildCommand: `${c.has('mvnw') ? 'sh ./mvnw' : 'mvn'} -B -DskipTests -pl ${dir} -am package`,
              outputDirectory: `${dir}/target`,
            }
          : {
              ...d,
              buildCommand: `${c.has('gradlew') ? 'sh ./gradlew' : 'gradle'} --no-daemon :${dir.replace(/\//g, ':')}:build -x test`,
              outputDirectory: `${dir}/build/libs`,
            };
  } else d = detectStack(c, evidence, warnings);

  if (dockerfile !== null && (o.builder === 'dockerfile' || !hasBuildOverrides(o))) {
    c.note(dockerfilePath, 'Dockerfile');
    // Only the last stage becomes the image. Earlier ones often expose a development server.
    const expose = /^\s*EXPOSE\s+(\d+)/im;
    const exposed = (expose.exec(dockerfile.split(/^\s*FROM\s/im).at(-1)!) ?? expose.exec(dockerfile))?.[1];
    if (!exposed && !o.port)
      warnings.push(
        'The Dockerfile has no EXPOSE line, so DeployOS passes PORT and assumes the default. Set the port if this is wrong.',
      );
    return report({
      language: d?.language ?? 'Docker',
      framework: d?.framework ?? null,
      runtimeVersion: null,
      packageManager: d?.packageManager ?? null,
      installCommand: null,
      buildCommand: null,
      startCommand: o.startCommand ?? null,
      outputDirectory: null,
      port: o.port ?? (exposed ? Number(exposed) : 8080),
      portSource: o.port ? 'override' : exposed ? 'dockerfile' : 'default',
      healthCheckPath: null,
      requiredVariables: envKeys,
      dockerfile: null,
      dockerfilePath: dockerfilePath,
      recommended: d?.recommended ?? { cpu: 0.5, memoryMb: 512 },
    });
  }
  if (!d) throw nothingHere('No supported language was found. Check the root directory or add a Dockerfile.');
  for (const k of ['installCommand', 'buildCommand', 'startCommand', 'outputDirectory', 'runtimeVersion'] as const)
    if (o[k] !== undefined) d[k] = o[k] || null;
  if (o.startCommand && d.extra.serve) d.extra.serve = '';
  if (!d.startCommand && d.extra.serve !== 'static')
    throw nothingHere(`Could not work out how to start this ${d.language} app. Set a start command.`);
  const { base: _b, frameworkPort, hasLockfile: _h, extra: _e, ...plan } = d;
  const port = o.port ?? frameworkPort ?? 8080;
  return report({
    ...plan,
    requiredVariables: [...new Set([...plan.requiredVariables, ...envKeys])],
    port,
    portSource: o.port ? 'override' : frameworkPort ? 'framework' : 'default',
    dockerfile: renderDockerfile(d, port),
    dockerfilePath: null,
  });
}
const hasBuildOverrides = (o: BuildOverrides) =>
  !!(o.workspace || o.installCommand || o.buildCommand || o.outputDirectory || o.runtimeVersion);

/** Everything a repository needs to run as one project: from its Compose files, or put together from its apps. */
export function findStack(files: RepoFiles): StackReport | null {
  const compose = composeStack(files);
  // Many repositories only keep the developer's database in a Compose file, and not the project itself.
  const whole = !!compose?.services.some((s) => s.dockerfilePath !== null || !isInfrastructure(s.image ?? ''));
  if (compose && whole) return compose;
  const plan = (root: string, o: BuildOverrides) => {
    try {
      return detect(files, root, o).plan;
    } catch {
      return null;
    }
  };
  const auto = { builder: 'auto' } as const,
    workspace = isWorkspace(files),
    top = plan('', auto),
    scripts = json<PackageJson>(files.read('package.json'))?.scripts ?? {};
  const below = findApps(files, '');
  // A top folder that only starts the apps below it is not an app itself.
  const starts =
    /\b(turbo|nx|lerna|concurrently|npm-run-all|run-p|wsrun)\b|--(prefix|filter|workspace|cwd)\b|\bcd /.test(
      scripts.start ?? '',
    );
  // The first web project of a .NET solution is also in the list below.
  const root =
    top && !(below.length && (workspace || starts || (top.language === '.NET' && !top.dockerfilePath)))
      ? [
          {
            path: '',
            rootDirectory: '',
            dockerfilePath: top.dockerfilePath,
            language: top.language,
            framework: top.framework,
          },
        ]
      : [];
  // An app at the top often builds and serves the one below it. Otherwise that one is an app of its own.
  const served = (dir: string) =>
    Object.values(scripts).some((x) => new RegExp(`(^|[\\s/="'])${dir.replace(/[^\w/-]/g, '.')}([\\s/"']|$)`).test(x));
  const found = !root.length
    ? below
    : root[0]!.dockerfilePath
      ? root
      : [...root, ...below.filter((a) => (a.language !== 'Static' || a.dockerfilePath) && !served(a.path))];
  const lost: string[] = [];
  const apps = found.flatMap((a): App[] => {
    const own = ['pnpm-lock.yaml', 'yarn.lock', 'package-lock.json', 'bun.lock', 'bun.lockb'].some((f) =>
      files.has(`${a.path}/${f}`),
    );
    // .NET projects and Java modules use code and settings from the folders next to them.
    const solution =
      a.language === '.NET' ||
      (a.language === 'Rust' && /^\[workspace\]/m.test(files.read('Cargo.toml') ?? '')) ||
      (a.language === 'Java' &&
        (/<modules>/.test(files.read('pom.xml') ?? '') ||
          ['settings.gradle', 'settings.gradle.kts'].some((f) => files.has(f))));
    const member = solution
      ? a.dockerfilePath || !a.path
        ? null
        : a.path
      : workspace && a.path && !a.dockerfilePath && !own && files.has(`${a.path}/package.json`)
        ? a.path
        : null;
    const p = member
      ? plan('', { ...auto, workspace: member })
      : plan(a.rootDirectory, a.dockerfilePath ? { builder: 'dockerfile', dockerfilePath: a.dockerfilePath } : auto);
    if (!p) {
      lost.push(a.path);
      return [];
    }
    return [
      {
        ...a,
        rootDirectory: member ? '' : a.rootDirectory,
        workspace: member,
        port: p.port,
        startCommand: p.dockerfile ? p.startCommand : null,
        memoryMb: p.recommended.memoryMb,
        cpu: p.recommended.cpu,
      },
    ];
  });
  return appsStack(files, apps, lost);
}
