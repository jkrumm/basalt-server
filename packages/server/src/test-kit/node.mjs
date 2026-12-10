// src/test-kit/cluster.ts
import { spawn, spawnSync } from "node:child_process";
import { once as once2 } from "node:events";
import { accessSync, constants, existsSync, rmSync } from "node:fs";
import { lstat, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { delimiter, join } from "node:path";

// src/test-kit/port.ts
import { once } from "node:events";
import { createServer } from "node:net";
var FIRST = 1e4;
var END = 32768;
var cursor = Math.floor(Math.random() * (END - FIRST));
var following = () => FIRST + cursor++ % (END - FIRST);
async function bindable(port) {
  const server = createServer();
  try {
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
  } catch {
    return false;
  }
  server.close();
  await once(server, "close");
  return true;
}
async function firstFree(candidate) {
  for (let tries = 0;tries < 100; tries++) {
    const port = candidate();
    if (await bindable(port))
      return port;
  }
  throw new Error("no free TCP port on 127.0.0.1 in 100 tries");
}
function freePort() {
  return firstFree(following);
}

// src/test-kit/cluster.ts
var ROOT = "/tmp";
var PREFIX = "basalt-pg-";
var SUPERUSER = "postgres";
var START_ATTEMPTS = 5;
var SETTINGS = [
  "listen_addresses=127.0.0.1",
  "unix_socket_directories=''",
  "fsync=off",
  "synchronous_commit=off",
  "full_page_writes=off"
];
var codeOf = (error) => error instanceof Error && ("code" in error) ? error.code : undefined;
var pgEnv = () => ({ ...process.env, LC_ALL: "C" });
var ownerPid = () => process.env["BUN_TEST_WORKER_ID"] ? process.ppid : process.pid;
async function run(command) {
  const [file = "", ...args] = command;
  const child = spawn(file, args, { stdio: ["ignore", "pipe", "pipe"], env: pgEnv() });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => stdout += chunk);
  child.stderr.setEncoding("utf8").on("data", (chunk) => stderr += chunk);
  const [code] = await once2(child, "close");
  return { ok: code === 0, output: `${stdout}${stderr}`.trim() };
}
async function readText(path) {
  try {
    return await readFile(path, "utf8");
  } catch {
    return "";
  }
}
async function entries(dir) {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}
var versionOf = (entry) => Number(entry.replace(/\D/g, ""));
var newestFirst = (names) => [...names].sort((a, b) => versionOf(b) - versionOf(a));
async function versionedBins(parent, name) {
  const names = (await entries(parent)).filter((entry) => name.test(entry));
  return newestFirst(names).map((entry) => join(parent, entry, "bin"));
}
var holdsServer = (dir) => existsSync(join(dir, "initdb")) && existsSync(join(dir, "pg_ctl"));
function dirOnPath(name) {
  return (process.env["PATH"] ?? "").split(delimiter).find((dir) => {
    try {
      accessSync(join(dir, name), constants.X_OK);
      return dir !== "";
    } catch {
      return false;
    }
  });
}
async function findBinDir(binDir, env = process.env) {
  const named = binDir ?? env["PG_BIN_DIR"];
  if (named) {
    if (holdsServer(named))
      return named;
    throw new Error(`no PostgreSQL server binaries: ${named} has no initdb and pg_ctl`);
  }
  const onPath = dirOnPath("initdb");
  const found = [
    ...onPath ? [onPath] : [],
    ...await versionedBins("/opt/homebrew/opt", /^postgresql(@\d+)?$/),
    ...await versionedBins("/usr/local/opt", /^postgresql(@\d+)?$/),
    ...await versionedBins("/usr/lib/postgresql", /^\d+$/)
  ].find(holdsServer);
  if (found)
    return found;
  throw new Error("no PostgreSQL server binaries: set PG_BIN_DIR to the directory that holds initdb and pg_ctl");
}
var stopArgs = (dir) => ["-D", join(dir, "data"), "-m", "immediate", "-w", "stop"];
var stopServer = (bin, dir) => run([join(bin, "pg_ctl"), ...stopArgs(dir)]);
async function removeCluster(bin, dir) {
  await stopServer(bin, dir);
  await rm(dir, { recursive: true, force: true });
}
async function watch(bin, owner, dir) {
  const script = `while kill -0 "$1" 2>/dev/null && [ -d "$3" ]; do sleep 0.2; done
"$2" -D "$3/data" -m immediate -w stop >/dev/null 2>&1
rm -rf "$3"`;
  const fork = 'sh -c "$0" watch "$@" </dev/null >/dev/null 2>&1 &';
  const args = [script, String(owner), join(bin, "pg_ctl"), dir];
  const shell = spawn("/bin/sh", ["-c", fork, ...args], {
    env: pgEnv(),
    stdio: "ignore",
    detached: true
  });
  await once2(shell, "exit");
}
function alive(pid) {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    return codeOf(error) === "EPERM";
  }
}
async function serves(data) {
  const [pid] = (await readText(join(data, "postmaster.pid"))).split(`
`);
  if (!pid)
    return false;
  return (await run(["ps", "-ww", "-o", "command=", "-p", pid])).output.includes(data);
}
async function ours(path) {
  const found = await lstat(path);
  return found.isDirectory() && found.uid === process.getuid?.();
}
async function sweep(bin) {
  for (const name of await entries(ROOT)) {
    const owner = new RegExp(`^${PREFIX}(\\d+)-`).exec(name)?.[1];
    if (!owner || alive(Number(owner)))
      continue;
    const dir = join(ROOT, name);
    try {
      if (!await ours(dir))
        continue;
      if (await serves(join(dir, "data")))
        await stopServer(bin, dir);
      await rm(dir, { recursive: true, force: true });
    } catch {}
  }
}
var serverOptions = (port, settings) => [`-p ${port}`, ...settings.map((setting) => `-c ${setting}`)].join(" ");
async function startServer(bin, dir, settings, pickPort) {
  const log = join(dir, "postgres.log");
  for (let attempt = 1;; attempt++) {
    const port = await pickPort();
    const data = ["-D", join(dir, "data"), "-l", log];
    const start = ["-o", serverOptions(port, settings), "-w", "-t", "60", "start"];
    const started = await run([join(bin, "pg_ctl"), ...data, ...start]);
    if (started.ok)
      return port;
    await stopServer(bin, dir);
    const text = await readText(log);
    if (!/could not bind|address already in use/i.test(text) || attempt === START_ATTEMPTS) {
      throw new Error(`postgres did not start: ${started.output}
${text}`);
    }
    await rm(log, { force: true });
  }
}
function clusterOf(bin, dir, port, settings) {
  const data = join(dir, "data");
  return {
    url: urlOf(port, SUPERUSER, SUPERUSER),
    dir,
    stop: () => removeCluster(bin, dir),
    stopSync: () => {
      spawnSync(join(bin, "pg_ctl"), stopArgs(dir), { stdio: "ignore", env: pgEnv() });
      rmSync(dir, { recursive: true, force: true });
    },
    halt: async () => {
      const halted = await run([join(bin, "pg_ctl"), "-D", data, "-m", "fast", "-w", "stop"]);
      if (!halted.ok)
        throw new Error(`postgres did not stop: ${halted.output}`);
    },
    resume: async () => {
      const started = await run([
        join(bin, "pg_ctl"),
        "-D",
        data,
        "-l",
        join(dir, "postgres.log"),
        "-o",
        serverOptions(port, settings),
        "-w",
        "-t",
        "60",
        "start"
      ]);
      if (!started.ok)
        throw new Error(`postgres did not start again: ${started.output}`);
    }
  };
}
async function initAndStart(launch) {
  const { bin, dir, settings = [], pickPort = freePort } = launch;
  const flags = ["--auth=trust", "--encoding=UTF8", "--locale=C", "--no-sync"];
  const init = await run([join(bin, "initdb"), "-D", join(dir, "data"), "-U", SUPERUSER, ...flags]);
  if (!init.ok)
    throw new Error(`initdb failed: ${init.output}`);
  return startServer(bin, dir, [...SETTINGS, ...settings], pickPort);
}
var urlOf = (port, role, database) => `postgres://${role}@127.0.0.1:${port}/${database}`;
async function launchCluster(options = {}) {
  const { binDir, owner = ownerPid(), watched = true, pickPort = freePort } = options;
  const bin = await findBinDir(binDir);
  await sweep(bin);
  const dir = await mkdtemp(join(ROOT, `${PREFIX}${owner}-`));
  try {
    if (watched)
      await watch(bin, owner, dir);
    const port = await initAndStart({ bin, dir, pickPort });
    return clusterOf(bin, dir, port, SETTINGS);
  } catch (error) {
    await removeCluster(bin, dir);
    throw error;
  }
}
function startTestCluster(options = {}) {
  return launchCluster({ binDir: options.binDir });
}
export {
  freePort,
  startTestCluster
};
