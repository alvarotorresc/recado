// The real program in its own process, to start it, stop it and kill it.
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { text } from 'node:stream/consumers';

const PACKAGE = fileURLToPath(new URL('../../', import.meta.url));

function launch(args: string[], env: Record<string, string>): ChildProcess {
  return spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
    cwd: PACKAGE,
    env: { PATH: process.env.PATH, TSX_TSCONFIG_PATH: 'tsconfig.json', ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

export async function runCli(
  args: string[],
  env: Record<string, string> = {},
  input = '',
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = launch(args, env);
  const exit = new Promise<number | null>((resolve) => child.once('close', resolve));
  child.stdin!.end(input);
  const [stdout, stderr] = await Promise.all([text(child.stdout!), text(child.stderr!)]);
  return { code: await exit, stdout, stderr };
}

export interface RunningService {
  url: string;
  publicUrl: string;
  /** Lines written so far. */
  output: string[];
  /** Sends the signal and waits for the process to end. */
  end: (signal: NodeJS.Signals) => Promise<number | null>;
}

export async function startServer(env: Record<string, string>): Promise<RunningService> {
  const child = launch(['start'], { HOST: '127.0.0.1', PORT: '0', PUBLIC_PORT: '0', ...env });
  const output: string[] = [];
  const exited = new Promise<number | null>((resolve) => child.once('close', resolve));
  child.stderr!.on('data', (chunk: Buffer) => output.push(chunk.toString()));

  const ports = await new Promise<{ port: number; publicPort: number }>((resolve, reject) => {
    let rest = '';
    child.stdout!.on('data', (chunk: Buffer) => {
      const lines = (rest + chunk.toString()).split('\n');
      rest = lines.pop()!;
      for (const line of lines) {
        output.push(line);
        const entry = JSON.parse(line) as { message: string; port: number; publicPort: number };
        if (entry.message === 'Listening.') resolve(entry);
      }
    });
    void exited.then(() => reject(new Error(`The service ended:\n${output.join('\n')}`)));
  });

  return {
    url: `http://127.0.0.1:${ports.port}`,
    publicUrl: `http://127.0.0.1:${ports.publicPort}`,
    output,
    end(signal) {
      child.kill(signal);
      return exited;
    },
  };
}
