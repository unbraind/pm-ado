/** Portable process and environment setup for the tracker diagnostics. */
import { fork, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";

const windows = process.platform === "win32";

/** Invoke the selected package script without constructing a command from arbitrary arguments. */
function runPackageScript(manager: "npm" | "bun", script: "coverage" | "release:check", env: NodeJS.ProcessEnv): void {
  const result = spawnSync(`${manager} run ${script}`, { shell: true, stdio: "inherit", env });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

/** Match Windows' case-insensitive environment when clearing inherited options. */
function clearEnvironmentKey(env: NodeJS.ProcessEnv, name: string): void {
  for (const key of Object.keys(env)) if ((windows ? key.toUpperCase() : key) === name) delete env[key];
}

/** Give the historical release commands a clean home and no global Git configuration. */
function runIsolatedRelease(manager: string | undefined, discovery: string | undefined): void {
  if (manager !== "npm" && manager !== "bun") throw new Error("Expected npm or bun");
  const home = mkdtempSync(join(tmpdir(), "ado-linked-release-"));
  try {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      ...(windows ? { USERPROFILE: home } : {}),
      GIT_CONFIG_GLOBAL: devNull,
      GIT_CONFIG_NOSYSTEM: "1",
    };
    // The gated-sync diagnostics exercise ordinary discovery from the checkout.
    if (discovery === "project-discovery") clearEnvironmentKey(env, "PM_PATH");
    runPackageScript(manager, "release:check", env);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** Keep the deadline and its cleanup alive until the Node test process exits. */
function watchNodeTest(deadline: number, grace: number, args: string[]): void {
  const child = spawn(process.execPath, args, { stdio: "inherit", windowsHide: true });
  let timedOut = false;

  /** Stop the whole test tree, including workers spawned by the test runner. */
  const stop = (): void => {
    if (!windows) process.kill(-process.pid, "SIGKILL");
    if (child.pid !== undefined) {
      const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
      const result = spawnSync(taskkill, ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore", windowsHide: true, timeout: 5000,
      });
      if (result.status !== 0) child.kill("SIGKILL");
    }
    process.exit(timedOut ? 124 : 1);
  };

  const timer = setTimeout(() => {
    timedOut = true;
    // Tell the parent before terminating our own process group.
    process.send!("timeout", () => {
      if (!windows && grace > 0) {
        child.kill("SIGTERM");
        setTimeout(stop, grace);
      } else {
        stop();
      }
    });
  }, deadline);

  // The pinned PM host's outer timeout can kill our parent during preparation
  // or execution. IPC closure prevents a detached Unix group from surviving it.
  process.once("disconnect", stop);
  child.once("error", (error) => console.error(error.message));
  child.once("close", (status) => {
    if (timedOut) return;
    clearTimeout(timer);
    process.removeListener("disconnect", stop);
    process.disconnect!();
    process.exitCode = status ?? 1;
  });
}

/** Validate arguments and translate the watchdog's timeout into exit status 124. */
function runTimedNode(deadlineText: string | undefined, graceText: string | undefined, args: string[]): void {
  const deadline = Number(deadlineText) * 1000;
  const grace = Number(graceText) * 1000;
  if (!Number.isSafeInteger(deadline) || deadline <= 0 || deadline > 2 ** 31 - 1
      || !Number.isSafeInteger(grace) || grace < 0 || grace > 2 ** 31 - 1 || args.length === 0) {
    throw new Error("Expected a positive timeout in seconds, a nonnegative grace in seconds, and Node arguments");
  }
  const worker = fork(import.meta.filename, ["watch", String(deadline), String(grace), ...args], {
    execArgv: [],
    detached: !windows,
    stdio: ["ignore", "inherit", "inherit", "ipc"],
    windowsHide: true,
  });
  let timedOut = false;
  worker.on("message", (message) => { if (message === "timeout") timedOut = true; });
  worker.once("error", (error) => { console.error(error.message); process.exitCode = 1; });
  worker.once("close", (status) => { process.exitCode = timedOut ? 124 : status ?? 1; });
}

const [mode, first, second, ...args] = process.argv.slice(2);
if (mode === "coverage") {
  const env = { ...process.env };
  // The pinned host's metadata drops exact keys from a plain object. Clear
  // case aliases as well before npm and its coverage subprocesses start.
  clearEnvironmentKey(env, "NODE_OPTIONS");
  runPackageScript("npm", "coverage", env);
} else if (mode === "isolated-home") runIsolatedRelease(first, second);
else if (mode === "node-timeout") runTimedNode(first, second, args);
else if (mode === "watch" && process.connected && process.send && process.disconnect) {
  watchNodeTest(Number(first), Number(second), args);
} else throw new Error("Expected coverage, isolated-home or node-timeout");
