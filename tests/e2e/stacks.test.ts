import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startPlatform, type Platform } from '../harness/platform';
import { REAL_DOCKER, until } from '../harness/stack';

const json = (o: object) => JSON.stringify(o, null, 2);
/** One small project per stack, with only the files its community would normally commit. Every app answers with "ok". */
const STACKS: Record<string, Record<string, string>> = {
  static: { 'index.html': 'ok' },
  dockerfile: {
    Dockerfile:
      'FROM nginxinc/nginx-unprivileged:1.29-alpine\nCOPY page.html /usr/share/nginx/html/index.html\nEXPOSE 8080\n',
    'page.html': 'ok',
  },
  'vite-pnpm': {
    'package.json': json({
      name: 'web',
      private: true,
      type: 'module',
      packageManager: 'pnpm@10.34.10',
      scripts: { build: 'vite build' },
      devDependencies: { vite: '7.3.8', vue: '3.5.48' },
    }),
    'index.html': '<!doctype html><title>ok</title><div id="app"></div><script type="module" src="/main.js"></script>',
    'main.js': "import { createApp } from 'vue';\ncreateApp({ render: () => 'ok' }).mount('#app');\n",
  },
  'next-npm': {
    'package.json': json({
      name: 'site',
      private: true,
      scripts: { build: 'next build', start: 'next start' },
      dependencies: { next: '15', react: '19', 'react-dom': '19' },
    }),
    'app/layout.js': 'export default function Layout({ children }) { return <html><body>{children}</body></html>; }\n',
    'app/page.js': 'export default function Page() { return <p>ok</p>; }\n',
  },
  'express-yarn': {
    'package.json': json({
      name: 'api',
      private: true,
      packageManager: 'yarn@1.22.22',
      scripts: { start: 'node index.js' },
      dependencies: { express: '4' },
    }),
    'index.js': "require('express')().get('/', (q, s) => s.send('ok')).listen(process.env.PORT);\n",
  },
  fastapi: {
    'requirements.txt': 'fastapi\nuvicorn\n',
    'main.py': "from fastapi import FastAPI\napp = FastAPI()\n@app.get('/')\ndef home():\n    return 'ok'\n",
  },
  'flask-poetry': {
    'pyproject.toml':
      '[tool.poetry]\nname = "web"\nversion = "0.1.0"\ndescription = ""\nauthors = []\npackage-mode = false\n\n[tool.poetry.dependencies]\npython = "^3.11"\nflask = "^3.0"\n\n[build-system]\nrequires = ["poetry-core"]\nbuild-backend = "poetry.core.masonry.api"\n',
    'app.py': "from flask import Flask\napp = Flask(__name__)\n@app.get('/')\ndef home():\n    return 'ok'\n",
  },
  'django-uv': {
    'pyproject.toml':
      '[project]\nname = "site"\nversion = "0.1.0"\nrequires-python = ">=3.11"\ndependencies = ["django>=5"]\n\n[tool.uv]\npackage = false\n',
    'manage.py':
      "import os, sys\nos.environ.setdefault('DJANGO_SETTINGS_MODULE', 'site_app.settings')\nfrom django.core.management import execute_from_command_line\nexecute_from_command_line(sys.argv)\n",
    'site_app/__init__.py': '',
    'site_app/settings.py':
      "SECRET_KEY = 'test'\nALLOWED_HOSTS = ['*']\nROOT_URLCONF = 'site_app.urls'\nWSGI_APPLICATION = 'site_app.wsgi.application'\n",
    'site_app/urls.py':
      "from django.http import HttpResponse\nfrom django.urls import path\nurlpatterns = [path('', lambda r: HttpResponse('ok'))]\n",
    'site_app/wsgi.py':
      "import os\nfrom django.core.wsgi import get_wsgi_application\nos.environ.setdefault('DJANGO_SETTINGS_MODULE', 'site_app.settings')\napplication = get_wsgi_application()\n",
  },
  php: { 'index.php': "<?php echo 'ok';\n" },
  go: {
    'go.mod': 'module example.com/web\n\ngo 1.23\n',
    'main.go':
      'package main\n\nimport (\n\t"net/http"\n\t"os"\n)\n\nfunc main() {\n\thttp.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("ok")) })\n\thttp.ListenAndServe(":"+os.Getenv("PORT"), nil)\n}\n',
  },
  rust: {
    'Cargo.toml':
      '[package]\nname = "web"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\ntiny_http = "0.12"\n',
    'src/main.rs':
      'fn main() {\n    let port = std::env::var("PORT").unwrap();\n    let server = tiny_http::Server::http(format!("0.0.0.0:{port}")).unwrap();\n    for r in server.incoming_requests() {\n        let _ = r.respond(tiny_http::Response::from_string("ok"));\n    }\n}\n',
  },
  'spring-maven': {
    'pom.xml':
      '<project xmlns="http://maven.apache.org/POM/4.0.0"><modelVersion>4.0.0</modelVersion><parent><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-parent</artifactId><version>3.4.1</version></parent><groupId>demo</groupId><artifactId>web</artifactId><version>1</version><properties><java.version>21</java.version></properties><dependencies><dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-web</artifactId></dependency></dependencies><build><plugins><plugin><groupId>org.springframework.boot</groupId><artifactId>spring-boot-maven-plugin</artifactId></plugin></plugins></build></project>',
    'src/main/java/demo/App.java':
      'package demo;\nimport org.springframework.boot.SpringApplication;\nimport org.springframework.boot.autoconfigure.SpringBootApplication;\nimport org.springframework.web.bind.annotation.*;\n@SpringBootApplication @RestController\npublic class App {\n  public static void main(String[] a) { SpringApplication.run(App.class, a); }\n  @GetMapping("/") String home() { return "ok"; }\n}\n',
  },
  'java-gradle': {
    'build.gradle':
      "plugins { id 'java' }\njava { toolchain { languageVersion = JavaLanguageVersion.of(21) } }\njar { manifest { attributes 'Main-Class': 'App' } }\n",
    'settings.gradle': "rootProject.name = 'web'\n",
    'src/main/java/App.java':
      'import com.sun.net.httpserver.HttpServer;\nimport java.net.InetSocketAddress;\npublic class App {\n  public static void main(String[] a) throws Exception {\n    var s = HttpServer.create(new InetSocketAddress(Integer.parseInt(System.getenv("PORT"))), 0);\n    s.createContext("/", e -> { e.sendResponseHeaders(200, 2); e.getResponseBody().write("ok".getBytes()); e.close(); });\n    s.start();\n  }\n}\n',
  },
  dotnet: {
    'web.csproj':
      '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net8.0</TargetFramework><Nullable>enable</Nullable><ImplicitUsings>enable</ImplicitUsings></PropertyGroup></Project>\n',
    'Program.cs': 'var app = WebApplication.CreateBuilder(args).Build();\napp.MapGet("/", () => "ok");\napp.Run();\n',
  },
  ruby: {
    Gemfile: "source 'https://rubygems.org'\ngem 'sinatra'\ngem 'puma'\ngem 'rackup'\n",
    'config.ru':
      "require 'sinatra'\nget('/') { 'ok' }\nset :host_authorization, { permitted_hosts: [] }\nrun Sinatra::Application\n",
  },
};

/** Needs real Docker (E2E_ENGINE=docker). Builds and opens one app for every supported stack. */
describe.skipIf(!REAL_DOCKER)('supported stacks on real Docker', () => {
  let p: Platform;
  const started: Record<string, { service: string; deployment: string }> = {};
  beforeAll(async () => {
    p = await startPlatform();
    for (const [name, files] of Object.entries(STACKS)) {
      p.github.commit(`acme/${name}`, files);
      const s = await p.service(name, `acme/${name}`, {
        memoryMb: name === 'spring-maven' ? 512 : 256,
        healthCheck: { path: null, timeoutSeconds: 90 },
      });
      started[name] = { service: s.id, deployment: await p.deploy(s.id) };
    }
  }, 120000);
  afterAll(() => p?.end());
  it.concurrent.each(Object.keys(STACKS))(
    '%s',
    async (name) => {
      const { service, deployment } = started[name]!;
      await p.settled(deployment, 'ACTIVE', 1500000).catch(async (e) => {
        const log = [await p.logs(deployment), await p.logs(deployment, 'DEPLOYMENT').catch(() => '')].join('\n');
        throw new Error(`${name}: ${e.message}\n${log.slice(-2500)}`);
      });
      const host = await p.host(service);
      const body = await until('a response', async () => {
        const r = await p.edge.get(host, '/');
        return r.status === 200 ? r.body : null;
      });
      expect(body).toContain('ok');
    },
    1600000,
  );
});
