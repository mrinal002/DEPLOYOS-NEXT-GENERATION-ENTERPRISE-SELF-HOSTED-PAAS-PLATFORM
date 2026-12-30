import { request, type IncomingMessage } from 'node:http';
import { TaskError } from './exec.js';

export class DockerError extends TaskError {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message, status >= 500);
  }
}
export type Inspect = {
  Id: string;
  Name: string;
  RestartCount: number;
  State: { Running: boolean; Restarting: boolean; ExitCode: number; OOMKilled: boolean };
  Config: { Env: string[]; Labels: Record<string, string> };
  HostConfig: { PortBindings: Record<string, { HostPort: string }[] | null> | null };
  NetworkSettings: { Networks: Record<string, { IPAddress: string }> };
};
export type Summary = { Id: string; Names: string[]; State: string; Labels: Record<string, string> };
type Stats = {
  cpu_stats: { cpu_usage: { total_usage: number }; system_cpu_usage?: number; online_cpus?: number };
  memory_stats: { usage?: number; stats?: Record<string, number> };
  networks?: Record<string, { rx_bytes: number; tx_bytes: number }>;
  blkio_stats?: { io_service_bytes_recursive?: { op: string; value: number }[] | null };
};

/** Small client for the Docker Engine API over its local socket. */
export class Docker {
  private previous = new Map<string, { cpu: number; at: number }>();
  constructor(private endpoint: string) {}
  raw(method: string, path: string, body?: unknown, timeout = 60000): Promise<IncomingMessage> {
    const target = this.endpoint.startsWith('http')
      ? { host: new URL(this.endpoint).hostname, port: new URL(this.endpoint).port }
      : { socketPath: this.endpoint };
    const data = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((ok, fail) => {
      const r = request(
        {
          ...target,
          method,
          path: `/v1.44${path}`,
          headers: data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {},
        },
        ok,
      );
      if (timeout) r.setTimeout(timeout, () => r.destroy(new TaskError('Docker did not respond in time', true)));
      r.on('error', (e) =>
        fail(e instanceof TaskError ? e : new TaskError(`Docker is not reachable: ${e.message}`, true)),
      );
      r.end(data);
    });
  }
  async call<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    allow: number[] = [],
    timeout?: number,
  ): Promise<T | null> {
    const res = await this.raw(method, path, body, timeout);
    let text = '';
    for await (const c of res.setEncoding('utf8')) text += c;
    const status = res.statusCode ?? 500;
    if (status >= 400 || status === 304) {
      if (allow.includes(status)) return null;
      let message = text;
      try {
        message = (JSON.parse(text) as { message: string }).message;
      } catch {
        /* plain text */
      }
      throw new DockerError(status, `Docker: ${message.trim().slice(0, 500)}`);
    }
    try {
      return text ? (JSON.parse(text) as T) : null;
    } catch {
      return null;
    }
  }
  info = () =>
    this.call<{
      ServerVersion: string;
      OperatingSystem: string;
      Architecture: string;
      NCPU: number;
      MemTotal: number;
      SecurityOptions?: string[];
    }>('GET', '/info');
  inspect = (name: string) =>
    this.call<Inspect>('GET', `/containers/${encodeURIComponent(name)}/json`, undefined, [404]);
  managed = async () =>
    (await this.call<Summary[]>(
      'GET',
      `/containers/json?all=1&filters=${encodeURIComponent(JSON.stringify({ label: ['deployos.managed=true'] }))}`,
    )) ?? [];
  create = async (name: string, spec: object) =>
    (await this.call<{ Id: string }>('POST', `/containers/create?name=${encodeURIComponent(name)}`, spec))!.Id;
  start = (name: string) => this.call('POST', `/containers/${encodeURIComponent(name)}/start`, undefined, [304]);
  stop = (name: string, grace: number) =>
    this.call(
      'POST',
      `/containers/${encodeURIComponent(name)}/stop?t=${grace}`,
      undefined,
      [304, 404],
      (grace + 30) * 1000,
    );
  restart = (name: string, grace: number) =>
    this.call('POST', `/containers/${encodeURIComponent(name)}/restart?t=${grace}`, undefined, [], (grace + 30) * 1000);
  remove = (name: string) => this.call('DELETE', `/containers/${encodeURIComponent(name)}?force=1`, undefined, [404]);
  async ensureNetwork(name: string) {
    if (await this.call('GET', `/networks/${encodeURIComponent(name)}`, undefined, [404])) return;
    await this.call(
      'POST',
      '/networks/create',
      { Name: name, Driver: 'bridge', CheckDuplicate: true, Labels: { 'deployos.managed': 'true' } },
      [409],
    );
  }
  imageUser = async (image: string) =>
    (await this.call<{ Config?: { User?: string } }>('GET', `/images/${encodeURIComponent(image)}/json`))?.Config
      ?.User ?? '';
  ensureVolume = (name: string) =>
    this.call('POST', '/volumes/create', { Name: name, Labels: { 'deployos.managed': 'true' } });
  removeVolume = (name: string) => this.call('DELETE', `/volumes/${encodeURIComponent(name)}`, undefined, [404]);
  /** The pull endpoint returns 200 and then reports errors inside the stream, so the body has to be read. */
  async pull(image: string) {
    const i = image.lastIndexOf(':'),
      tagged = i > image.lastIndexOf('/');
    const res = await this.raw(
      'POST',
      `/images/create?fromImage=${encodeURIComponent(tagged ? image.slice(0, i) : image)}&tag=${encodeURIComponent(tagged ? image.slice(i + 1) : 'latest')}`,
      undefined,
      600000,
    );
    let text = '';
    for await (const c of res.setEncoding('utf8')) text = (text + c).slice(-20000);
    const error = /"error":"((?:[^"\\]|\\.)*)"/.exec(text)?.[1] ?? (res.statusCode !== 200 ? text : null);
    if (error) throw new TaskError(`Could not pull ${image}: ${error.slice(0, 300)}`, true);
  }
  async pullIfMissing(image: string) {
    if (!(await this.call('GET', `/images/${encodeURIComponent(image)}/json`, undefined, [404])))
      await this.pull(image);
  }
  imageSize = async (tag: string) =>
    (await this.call<{ Size: number }>('GET', `/images/${encodeURIComponent(tag)}/json`))?.Size ?? 0;
  /** CPU is measured between this call and the previous one, so the first sample of a container reports zero. */
  async stats(id: string) {
    const s = await this.call<Stats>(
      'GET',
      `/containers/${id}/stats?stream=false&one-shot=true`,
      undefined,
      [404, 409],
      8000,
    );
    if (!s?.cpu_stats) return null;
    const cpu = s.cpu_stats.cpu_usage.total_usage,
      at = performance.now(),
      last = this.previous.get(id);
    this.previous.set(id, { cpu, at });
    const net = Object.values(s.networks ?? {}),
      io = s.blkio_stats?.io_service_bytes_recursive ?? [];
    const sum = (op: string) => io.filter((x) => x.op.toLowerCase() === op).reduce((n, x) => n + x.value, 0);
    return {
      cpuPercent: last && at > last.at && cpu >= last.cpu ? ((cpu - last.cpu) / 1e6 / (at - last.at)) * 100 : 0,
      memoryBytes: Math.max(0, (s.memory_stats.usage ?? 0) - (s.memory_stats.stats?.inactive_file ?? 0)),
      networkRxBytes: net.reduce((n, x) => n + x.rx_bytes, 0),
      networkTxBytes: net.reduce((n, x) => n + x.tx_bytes, 0),
      diskReadBytes: sum('read'),
      diskWriteBytes: sum('write'),
    };
  }
}
/** Splits Docker's multiplexed log stream into frames. Chunks can end anywhere, including inside a header. */
export function createDemuxer(onFrame: (stream: 'stdout' | 'stderr', text: string) => void) {
  let buffer: Buffer = Buffer.alloc(0);
  return (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 8) {
      const size = buffer.readUInt32BE(4);
      if (buffer.length < 8 + size) return;
      onFrame(buffer[0] === 2 ? 'stderr' : 'stdout', buffer.toString('utf8', 8, 8 + size));
      buffer = buffer.subarray(8 + size);
    }
  };
}
