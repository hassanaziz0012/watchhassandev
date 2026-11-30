/**
 * Compress a video for the web (H.264 + faststart), on Google Colab by default.
 *
 * Colab mode drives Google's `colab` CLI (`uv tool install google-colab-cli`):
 * it starts a T4 GPU VM, streams the video up over `colab ssh`, encodes it with
 * NVENC, streams the result back and stops the VM. If no T4 can be allocated
 * (the free tier allows one GPU session, so Phantom's own `phantom-encode`
 * session blocks it), it falls back to a Colab CPU VM with x264. Nothing heavy
 * runs locally unless you ask for it with --local / VIDEO_COMPRESS=local.
 *
 * Files travel over `colab ssh` stdin/stdout rather than `colab upload`, which
 * goes through Jupyter's contents API and fails on large files. Colab allows
 * one ssh connection per runtime, so everything runs one step at a time.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, spawnSync } from 'child_process';

export type CompressMode = 'colab' | 'local';

const SESSION = 'whd-encode';
const GPU = 'T4';
const SSH_KEY = path.join(os.homedir(), '.ssh', 'colab_ed25519');
const REMOTE_INPUT = '/content/input.mp4';
const REMOTE_OUTPUT = '/content/video.mp4';
const UPLOAD_ATTEMPTS = 4;

// Local and Colab-CPU encode: the original settings.
const X264_ARGS = ['-c:v', 'libx264', '-crf', '18', '-preset', 'slow'];
// T4 encode. Decode on the GPU too: the VM has only 2 vCPUs.
// CQ 24 from a 2026-11-24 test on a Phantom final.mp4 (90 s clip): SSIM 0.9986 vs 0.9988
// for x264 crf 18 slow, at ~12% bigger files; CQ 26 dropped to 0.9970. ~13x faster than
// x264 on the Colab CPU VM (41 s vs 521 s for a 4:45 video).
const NVENC_INPUT_ARGS = ['-hwaccel', 'cuda'];
const NVENC_ARGS = [
  '-c:v', 'h264_nvenc', '-preset', 'p5', '-tune', 'hq', '-rc', 'vbr', '-cq', '24', '-b:v', '0',
  '-pix_fmt', 'yuv420p',
];
const COMMON_OUTPUT_ARGS = ['-c:a', 'copy', '-movflags', '+faststart'];

class ColabError extends Error {}

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function lastLine(text: string): string {
  const noise = ['A new version of Colab CLI', "Run 'colab update'", 'enable_update_check'];
  const lines = text.split('\n').filter((l) => l.trim() && !noise.some((n) => l.includes(n)));
  return lines.length ? lines[lines.length - 1].trim() : 'no error output';
}

/** Run a colab subcommand, capturing output; throws ColabError on failure. */
function colab(args: string[], timeoutMs = 120_000): string {
  const res = spawnSync('colab', args, { encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'] });
  if (res.error) throw new ColabError(`'colab ${args[0]}' failed: ${res.error.message}`);
  if (res.status !== 0) {
    const reason = lastLine(res.stderr || '') !== 'no error output' ? lastLine(res.stderr) : lastLine(res.stdout || '');
    throw new ColabError(`'colab ${args[0]}' failed: ${reason}`);
  }
  return res.stdout;
}

function sshArgs(...cmd: string[]): string[] {
  return ['ssh', '-s', SESSION, '-i', SSH_KEY, '--', ...cmd];
}

/** Run `colab ssh` with optional file streams for stdin/stdout. stderr is shown when `showStderr`. */
function sshStream(
  cmd: string[],
  opts: { stdin?: NodeJS.ReadableStream; stdout?: fs.WriteStream; showStderr?: boolean; label: string },
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('colab', sshArgs(...cmd), {
      stdio: [opts.stdin ? 'pipe' : 'ignore', opts.stdout ? 'pipe' : 'ignore', opts.showStderr ? 'inherit' : 'pipe'],
    });
    let err = '';
    child.stderr?.on('data', (d) => (err += d.toString()));
    if (opts.stdin && child.stdin) {
      opts.stdin.pipe(child.stdin);
      child.stdin.on('error', () => {}); // surfaced through the exit code instead
    }
    if (opts.stdout && child.stdout) child.stdout.pipe(opts.stdout);
    child.on('error', (e) => reject(new ColabError(`${opts.label} failed: ${e.message}`)));
    child.on('close', (code) => {
      const finish = () =>
        code === 0 ? resolve() : reject(new ColabError(`${opts.label} failed: ${lastLine(err) || `exit ${code}`}`));
      if (opts.stdout) opts.stdout.end(finish);
      else finish();
    });
  });
}

function remoteSize(remote: string): number {
  const out = colab(sshArgs(`stat -c %s ${shQuote(remote)} 2>/dev/null || echo 0`));
  const n = parseInt(out.trim().split('\n').pop() || '', 10);
  if (Number.isNaN(n)) throw new ColabError(`could not read the size of ${remote} on the VM`);
  return n;
}

/** Stream a local file to the VM, resuming from the bytes already there if the connection drops. */
async function upload(local: string, remote: string): Promise<void> {
  const size = fs.statSync(local).size;
  let offset = 0;
  let lastError = '';
  for (let attempt = 1; attempt <= UPLOAD_ATTEMPTS; attempt++) {
    if (attempt > 1) {
      console.log(`   Upload dropped (${lastError}); resuming at ${(offset / 1e6).toFixed(0)} of ${(size / 1e6).toFixed(0)} MB (attempt ${attempt}/${UPLOAD_ATTEMPTS})...`);
      // Kill a writer that outlived its connection so it can't append after the size check.
      try { colab(sshArgs(`pkill -f -- ${shQuote(`[d]d of=${remote}`)}; true`)); } catch { /* best effort */ }
    }
    const writer = `dd of=${remote} bs=1M status=none${offset ? ' oflag=append conv=notrunc' : ''}`;
    try {
      await sshStream([writer], { stdin: fs.createReadStream(local, { start: offset }), label: 'upload' });
    } catch (e) {
      lastError = (e as Error).message;
    }
    let got: number;
    try {
      got = remoteSize(remote);
    } catch (e) {
      lastError = (e as Error).message;
      continue;
    }
    if (got === size) return;
    if (got > size) break;
    if (!lastError) lastError = `only ${got} of ${size} bytes arrived`;
    offset = got;
  }
  throw new ColabError(`upload failed after ${UPLOAD_ATTEMPTS} attempts: ${lastError}`);
}

async function download(remote: string, local: string): Promise<void> {
  const size = remoteSize(remote);
  const partial = path.join(path.dirname(local), `.${path.basename(local)}.colab-part`);
  try {
    await sshStream([`cat ${remote}`], { stdout: fs.createWriteStream(partial), label: 'download' });
    const got = fs.statSync(partial).size;
    if (got !== size) throw new ColabError(`download is incomplete (${got} of ${size} bytes)`);
    fs.renameSync(partial, local);
  } finally {
    fs.rmSync(partial, { force: true });
  }
}

function ensureSshKey(): void {
  if (fs.existsSync(SSH_KEY)) return;
  fs.mkdirSync(path.dirname(SSH_KEY), { recursive: true, mode: 0o700 });
  const res = spawnSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-C', 'colab-cli', '-q', '-f', SSH_KEY], { stdio: 'inherit' });
  if (res.status !== 0) throw new ColabError('could not create the Colab ssh key');
}

/** Start a VM: T4 first, a CPU VM if no T4 can be allocated. Returns whether it has the GPU. */
function startVm(): boolean {
  // A session left over from a crashed run would hold the VM slot.
  try { colab(['stop', '-s', SESSION]); } catch { /* none running */ }
  console.log(`☁️  Starting a Colab ${GPU} GPU VM (session ${SESSION})...`);
  try {
    colab(['new', '-s', SESSION, '--gpu', GPU], 600_000);
    return true;
  } catch (e) {
    console.log(`   No ${GPU} available (${(e as ColabError).message}).`);
    console.log('   Falling back to a Colab CPU VM (x264; slower, but still off this machine)...');
    colab(['new', '-s', SESSION], 600_000);
    return false;
  }
}

async function compressOnColab(input: string, output: string): Promise<void> {
  if (spawnSync('colab', ['version'], { stdio: 'ignore' }).status !== 0) {
    throw new ColabError("the 'colab' CLI is not installed (uv tool install google-colab-cli), or pass --local");
  }
  ensureSshKey();
  let started = false;
  try {
    started = true;
    const gpu = startVm();

    const sizeMb = (fs.statSync(input).size / 1024 / 1024).toFixed(1);
    console.log(`⬆️  Uploading ${path.basename(input)} to Colab (${sizeMb} MB)...`);
    const t0 = Date.now();
    await upload(input, REMOTE_INPUT);
    console.log(`   Uploaded in ${((Date.now() - t0) / 1000).toFixed(0)}s.`);

    console.log(`🗜️  Encoding on Colab ${gpu ? `${GPU} (h264_nvenc)` : 'CPU (libx264)'}...`);
    const t1 = Date.now();
    const ffmpeg = [
      'ffmpeg', '-nostdin', '-y', '-hide_banner', '-loglevel', 'error', '-stats',
      ...(gpu ? NVENC_INPUT_ARGS : []), '-i', REMOTE_INPUT,
      ...(gpu ? NVENC_ARGS : X264_ARGS), ...COMMON_OUTPUT_ARGS, REMOTE_OUTPUT,
    ];
    // Several args after `--` run as an exact argv on the VM; ffmpeg's -stats come back on stderr.
    await sshStream(ffmpeg, { showStderr: true, label: 'remote ffmpeg' });
    console.log(`\n   Encoded in ${((Date.now() - t1) / 1000).toFixed(0)}s.`);

    console.log('⬇️  Downloading the compressed video...');
    await download(REMOTE_OUTPUT, output);
  } finally {
    if (started) {
      try {
        colab(['stop', '-s', SESSION]);
        console.log('🛑 Colab VM stopped.');
      } catch (e) {
        console.warn(`⚠️  Could not stop the Colab VM (${(e as Error).message}). Run: colab stop -s ${SESSION}`);
      }
    }
  }
}

function compressLocally(input: string, output: string): void {
  const res = spawnSync('ffmpeg', ['-y', '-i', input, ...X264_ARGS, ...COMMON_OUTPUT_ARGS, output], { stdio: 'inherit' });
  if (res.status !== 0) throw new Error(`ffmpeg exited with code ${res.status}`);
}

/** Pick the mode from the --local flag, then VIDEO_COMPRESS (colab | local), default colab. */
export function resolveCompressMode(localFlag: boolean): CompressMode {
  if (localFlag) return 'local';
  const env = (process.env.VIDEO_COMPRESS || 'colab').toLowerCase();
  if (env !== 'colab' && env !== 'local') {
    throw new Error(`VIDEO_COMPRESS must be 'colab' or 'local', got '${process.env.VIDEO_COMPRESS}'.`);
  }
  return env;
}

/** Compress `input` to `output` (H.264, audio copied, +faststart). Colab failures are fatal: no silent local fallback. */
export async function compressVideo(input: string, output: string, mode: CompressMode): Promise<void> {
  if (mode === 'local') {
    compressLocally(input, output);
    return;
  }
  try {
    await compressOnColab(input, output);
  } catch (e) {
    if (e instanceof ColabError) {
      throw new Error(`Colab compression failed: ${e.message}\n   Re-run to retry, or pass --local to compress on this machine.`);
    }
    throw e;
  }
}
