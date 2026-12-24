// Imported only by the local CLI. No hosted request or discovery document
// can supply this command. The executable still runs with the user's rights.
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { dirname, join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { isRecord } from './doctor-tools.ts';

export class StdioFailure extends Error {
  incomplete: boolean;
  constructor(message: string, incomplete = false) {
    super(message);
    this.incomplete = incomplete;
  }
}

type Reply = { result: Record<string, unknown> } | { code: number; supported?: unknown };
type Pending = {
  id: number;
  resolve: (response: Reply | undefined) => void;
  reject: (error: StdioFailure) => void;
};

const windows = process.platform === 'win32';
const defaultNames = windows
  ? ['APPDATA', 'COMSPEC', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA', 'PATH', 'PATHEXT', 'PROGRAMFILES',
    'SYSTEMROOT', 'TEMP', 'TMP', 'USERPROFILE', 'WINDIR']
  : ['HOME', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'TMPDIR', 'USER'];

function serverEnvironment(names: string[]) {
  const env: NodeJS.ProcessEnv = Object.create(null);
  for (const key of [...defaultNames, ...names]) {
    const value = process.env[key];
    if (value !== undefined && !value.startsWith('()')) env[key] = value;
  }
  return env;
}

// npm's .cmd shims require a shell on Windows. Use the adjacent JS entry
// instead, so metacharacters in arguments never become command syntax.
function executable(command: string, args: string[]): [string, string[]] {
  if (windows && /^npx(?:\.cmd)?$/i.test(command)) {
    return [process.execPath, [join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js'), ...args]];
  }
  return [command, args];
}

const lineLimit = 1024 * 1024;
const badFrame = () => new StdioFailure('Expected one UTF-8 JSON-RPC message per line. Send server logs to stderr.');
const interrupted = () => new StdioFailure('The server closed before completing the exchange. For strict older servers try --legacy.', true);

// One in-flight operation. Consume stdout incrementally, even if there is no
// newline or the server fills the pipe with unrelated notifications.
export class StdioTransport {
  private child: ChildProcessByStdio<Writable, Readable, null>;
  private line = Buffer.allocUnsafe(lineLimit);
  private used = 0;
  private bytes = 0;
  private frames = 0;
  private sequence = 0;
  private expiredProbe?: number;
  private pending?: Pending;
  private failed?: StdioFailure;
  private timeout: number;
  private deadline: number;
  private closed: Promise<void>;
  private legacy = false;
  private closing = false;
  private calls = 0;

  /** Count submitted requests even if the server disconnects or times out. */
  get toolCalls() { return this.calls; }

  constructor(command: string, args: string[], names: string[], timeout: number) {
    this.timeout = timeout;
    this.deadline = performance.now() + Math.max(30_000, timeout * 2);
    const [file, argv] = executable(command, args);
    const child = this.child = spawn(file, argv, {
      shell: false, windowsHide: true, detached: !windows,
      env: serverEnvironment(names), stdio: ['pipe', 'pipe', 'ignore'],
    });
    this.closed = new Promise(resolve => child.once('close', () => resolve()));
    child.on('error', () => this.fail(new StdioFailure('Could not launch the server. Check the executable and permissions.', true)));
    child.stdin.on('error', () => this.fail(interrupted()));
    child.stdout.on('error', () => this.fail(interrupted()));
    child.stdout.on('end', () => {
      if (this.used || this.pending) this.fail(this.used ? badFrame() : interrupted());
    });
    child.on('exit', () => {
      // A grandchild may still hold stdout open. Drain any last frames first.
      setImmediate(() => { if (this.pending) this.fail(interrupted()); });
    });
    child.stdout.on('data', (data: Buffer) => {
      if (this.failed || this.closing) return;
      try { this.consume(data); }
      catch (error) { this.fail(error instanceof StdioFailure ? error : badFrame()); }
    });
    process.once('SIGINT', this.cancel);
    process.once('SIGTERM', this.cancel);
  }

  private cancel = () => this.fail(new StdioFailure('Local check interrupted.', true));

  private fail(error: StdioFailure) {
    this.failed ??= error;
    this.pending?.reject(this.failed);
    this.pending = undefined;
  }

  private consume(data: Buffer) {
    this.bytes += data.length;
    if (this.bytes > 8 * lineLimit) throw new StdioFailure('Server stdout exceeded 8 MiB.');
    for (let offset = 0; offset < data.length;) {
      const end = data.indexOf(10, offset);
      const until = end < 0 ? data.length : end;
      if (this.used + until - offset > lineLimit) throw new StdioFailure('One stdout message exceeded 1 MiB.');
      this.used += data.copy(this.line, this.used, offset, until);
      if (end < 0) break;
      if (++this.frames > 2048) throw new StdioFailure('Too many messages on stdout.');
      const text = new TextDecoder('utf-8', { fatal: true }).decode(this.line.subarray(0, this.used));
      this.used = 0;
      this.receive(JSON.parse(text));
      offset = end + 1;
    }
  }

  private receive(value: unknown) {
    if (!isRecord(value) || value.jsonrpc !== '2.0') throw badFrame();
    if ('method' in value) {
      if (typeof value.method !== 'string' || !value.method || 'result' in value || 'error' in value ||
          ('params' in value && !isRecord(value.params))) throw badFrame();
      if (!('id' in value)) return; // Never render notifications or follow their contents.
      if (!this.legacy || !(Number.isSafeInteger(value.id) || (typeof value.id === 'string' && value.id.length <= 256))) {
        throw new StdioFailure('Unexpected server request during MCP discovery.');
      }
      // Legacy peers can ping. Never supply roots, sampling, credentials or user input.
      this.send({ id: value.id, ...(value.method === 'ping' ? { result: {} }
        : { error: { code: -32601, message: 'Method not found' } }) });
      return;
    }
    if (this.expiredProbe !== undefined && value.id === this.expiredProbe) {
      this.expiredProbe = undefined;
      return;
    }
    const current = this.pending;
    if (!current || value.id !== current.id) throw new StdioFailure('Unexpected JSON-RPC response ID.');
    if (('result' in value) === ('error' in value)) throw badFrame();
    if (isRecord(value.result)) current.resolve({ result: value.result });
    else if (isRecord(value.error) && Number.isSafeInteger(value.error.code) && typeof value.error.message === 'string') {
      current.resolve({ code: value.error.code as number,
        supported: isRecord(value.error.data) ? value.error.data.supported : undefined });
    } else throw badFrame();
    this.pending = undefined;
  }

  private send(message: object) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }

  initialized() {
    this.send({ method: 'notifications/initialized' });
  }

  async request(method: 'server/discover' | 'initialize' | 'tools/list' | 'tools/call', params: object): Promise<Reply | undefined> {
    if (this.failed) throw this.failed;
    if (this.child.stdout.readableEnded || this.child.exitCode !== null) throw interrupted();
    const budget = Math.min(this.deadline - performance.now(), this.timeout);
    if (budget <= 0) throw new StdioFailure('Local check exceeded its time budget.', true);
    const id = ++this.sequence;
    if (method === 'initialize') this.legacy = true;
    const timer = setTimeout(() => {
      if (this.pending?.id !== id) return;
      if (method === 'server/discover') {
        this.expiredProbe = id;
        this.pending.resolve(undefined);
        this.pending = undefined;
      } else this.fail(new StdioFailure(method + ' timed out.', true));
    }, budget);
    try {
      const reply = await new Promise<Reply | undefined>((resolve, reject) => {
        this.pending = { id, resolve, reject };
        this.send({ id, method, params });
        if (method === 'tools/call') this.calls++;
      });
      if (this.failed) throw this.failed;
      return reply;
    } finally {
      clearTimeout(timer);
    }
  }

  async close() {
    this.closing = true;
    this.child.stdin.end();
    const wait = async (ms: number) => {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), ms); });
      try { return await Promise.race([this.closed.then(() => true), timeout]); }
      finally { clearTimeout(timer); }
    };
    try {
      if (await wait(350)) return;
      const pid = this.child.pid;
      if (!pid) return;
      if (windows) {
        // On Windows a package runner can own the actual MCP process.
        if (this.child.exitCode === null && this.child.signalCode === null && process.env.SystemRoot) {
          const kill = spawn(join(process.env.SystemRoot, 'System32', 'taskkill.exe'), ['/pid', String(pid), '/t', '/f'],
            { windowsHide: true, shell: false, stdio: 'ignore' });
          kill.on('error', () => {});
          kill.unref();
          if (await wait(500)) return;
        }
        this.child.kill();
      } else {
        try { process.kill(-pid, 'SIGTERM'); } catch { /* already closed */ }
        if (await wait(350)) return;
        try { process.kill(-pid, 'SIGKILL'); } catch { /* already closed */ }
      }
    } finally {
      process.off('SIGINT', this.cancel);
      process.off('SIGTERM', this.cancel);
      this.child.stdin.destroy();
      this.child.stdout.destroy();
      this.child.unref();
    }
  }
}
