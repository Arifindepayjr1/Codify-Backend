'use strict';
/*
 * Sandboxed code execution service, for hosts without a Docker daemon.
 *
 *   GET  /health
 *   POST /execute  { language, code, inputs: string[], timeoutMs }
 *     -> { results: [{ status, output }] }   one result per input
 *
 * Each job runs as its own unprivileged uid, through ./sandbox.
 */
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { randomUUID, timingSafeEqual, createHash } = require('node:crypto');

const PORT = Number(process.env.PORT) || 4000;
const TOKEN = process.env.RUNNER_TOKEN;
const JOBS_DIR = process.env.JOBS_DIR || '/jobs';
const SANDBOX = process.env.SANDBOX_PATH || '/app/sandbox';

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_INPUTS = 100;
const MAX_TIMEOUT_MS = 10_000;
const COMPILE_TIMEOUT_MS = 20_000;

// One uid per concurrent job, so jobs cannot touch each other.
const freeUids = [20001, 20002];
const waiting = [];

const LANGUAGES = {
  c: {
    file: 'main.c',
    compile: ['gcc', 'main.c', '-o', 'main', '-lm'],
    run: ['./main'],
  },
  python: { file: 'main.py', run: ['python3', '-B', 'main.py'] },
};

function acquireUid() {
  if (freeUids.length) return Promise.resolve(freeUids.pop());
  return new Promise((resolve) => waiting.push(resolve));
}

function releaseUid(uid) {
  const next = waiting.shift();
  if (next) next(uid);
  else freeUids.push(uid);
}

/*
 * Kills everything the job's user is running. Sent as that user, because
 * hosting platforms may start containers without root's right to signal others.
 */
function killAll(uid) {
  spawnSync('/bin/sh', ['-c', 'kill -KILL -1'], { uid, gid: uid, env: {}, timeout: 5_000 });
}

async function hasProcesses(uid) {
  for (const pid of await fs.readdir('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    const status = await fs.readFile(`/proc/${pid}/status`, 'utf8').catch(() => '');
    if (status.includes(`\nUid:\t${uid}\t`)) return true;
  }
  return false;
}

/** Dead processes count towards the uid's limit until init has reaped them. */
async function clearProcesses(uid) {
  for (let attempt = 0; attempt < 50; attempt++) {
    killAll(uid);
    if (!(await hasProcesses(uid))) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  console.error(`Processes of uid ${uid} are still present`);
}

/** The host may mount its own world-writable directories over the image's. */
async function lockSharedDirs() {
  for (const dir of ['/tmp', '/var/tmp', '/dev/shm']) {
    await fs.chmod(dir, 0o755).catch((err) => console.error(`Cannot lock ${dir}: ${err.message}`));
  }
}

function execute(cmd, { uid, cwd, input = '', timeoutMs, memoryMb }) {
  return new Promise((resolve) => {
    const cpuSeconds = Math.ceil(timeoutMs / 1000) + 1;
    const child = spawn(SANDBOX, [String(memoryMb), String(cpuSeconds), ...cmd], {
      cwd,
      uid,
      gid: uid,
      // Never pass this process's environment on: it holds RUNNER_TOKEN.
      env: { PATH: '/usr/local/bin:/usr/bin:/bin', TMPDIR: cwd, LANG: 'C.UTF-8' },
    });

    const chunks = [];
    let size = 0;
    let stopped = null;

    const stop = (reason) => {
      if (stopped) return;
      stopped = reason;
      killAll(uid);
    };
    const collect = (chunk) => {
      const room = MAX_OUTPUT_BYTES - size;
      if (room > 0) chunks.push(chunk.subarray(0, room));
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) stop('output_limit');
    };

    const timer = setTimeout(() => stop('timeout'), timeoutMs);
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.stdin.on('error', () => {}); // The program may exit without reading.
    child.stdin.end(input);

    let spawnError = null;
    child.on('error', (err) => { spawnError = err; });
    // Background children would otherwise keep the output pipes open.
    child.on('exit', () => killAll(uid));
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const output = Buffer.concat(chunks).toString('utf8').trim();
      if (spawnError) return resolve({ status: 'internal_error', output: spawnError.message });
      if (stopped) return resolve({ status: stopped, output });
      if (signal === 'SIGXCPU') return resolve({ status: 'timeout', output });
      if (code === 0) return resolve({ status: 'success', output });
      return resolve({
        status: 'runtime_error',
        output: output || `Process ended with ${signal || `exit code ${code}`}`,
      });
    });
  });
}

async function runJob({ language, code, inputs, timeoutMs }) {
  const lang = LANGUAGES[language];
  const uid = await acquireUid();
  const cwd = path.join(JOBS_DIR, randomUUID());
  try {
    await fs.mkdir(cwd, { mode: 0o700 });
    await fs.writeFile(path.join(cwd, lang.file), code);
    await fs.chown(cwd, uid, uid);

    if (lang.compile) {
      const built = await execute(lang.compile, {
        uid, cwd, timeoutMs: COMPILE_TIMEOUT_MS, memoryMb: 512,
      });
      if (built.status !== 'success') {
        const status = built.status === 'runtime_error' ? 'compile_error' : built.status;
        return inputs.map(() => ({ status, output: built.output }));
      }
    }

    // Read-only from here on, so one test case cannot affect the next.
    await fs.chown(cwd, 0, uid);
    await fs.chmod(cwd, 0o750);

    const results = [];
    for (const input of inputs) {
      results.push(await execute(lang.run, { uid, cwd, input, timeoutMs, memoryMb: 256 }));
    }
    return results;
  } finally {
    await clearProcesses(uid).catch((err) => console.error(err));
    await fs.rm(cwd, { recursive: true, force: true }).catch(() => {});
    releaseUid(uid);
  }
}

function validate(body) {
  if (!body || typeof body !== 'object') return 'Body must be a JSON object';
  if (!Object.hasOwn(LANGUAGES, body.language)) return 'Unsupported language';
  if (typeof body.code !== 'string' || !body.code) return 'code is required';
  if (
    !Array.isArray(body.inputs) || body.inputs.length < 1 ||
    body.inputs.length > MAX_INPUTS || body.inputs.some((i) => typeof i !== 'string')
  ) return `inputs must be 1-${MAX_INPUTS} strings`;
  if (!(body.timeoutMs > 0 && body.timeoutMs <= MAX_TIMEOUT_MS)) {
    return `timeoutMs must be between 1 and ${MAX_TIMEOUT_MS}`;
  }
  return null;
}

function authorized(req) {
  const digest = (value) => createHash('sha256').update(value).digest();
  return timingSafeEqual(
    digest(req.headers.authorization || ''),
    digest(`Bearer ${TOKEN}`),
  );
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error('Body too large'), { code: 413 });
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('Invalid JSON'), { code: 400 });
  }
}

const server = http.createServer(async (req, res) => {
  const send = (status, data) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  };
  try {
    if (req.method === 'GET' && req.url === '/health') return send(200, { status: 'ok' });
    if (req.method !== 'POST' || req.url !== '/execute') return send(404, { error: 'Not found' });
    if (!authorized(req)) return send(401, { error: 'Unauthorized' });

    const body = await readBody(req);
    const problem = validate(body);
    if (problem) return send(400, { error: problem });
    return send(200, { results: await runJob(body) });
  } catch (err) {
    if (Number.isInteger(err.code)) return send(err.code, { error: err.message });
    console.error('Execution failed:', err);
    return send(500, { error: 'Execution failed' });
  }
});

if (!TOKEN) {
  console.error('RUNNER_TOKEN is required');
  process.exit(1);
}
lockSharedDirs().then(() => {
  server.listen(PORT, '0.0.0.0', () => console.log(`Code runner listening on ${PORT}`));
});
