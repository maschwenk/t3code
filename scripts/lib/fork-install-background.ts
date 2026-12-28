// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Host-side helper for install-fork-desktop.ts, which has no Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

/**
 * Starts `command` as a one-shot launchd job, appending its output to `log`, and returns its pid.
 *
 * T3 stops everything a Claude agent started once that agent's process closes, which happens a
 * couple of minutes after its turn ends. It finds detached processes too, by pid or by the marker
 * variable they inherit, so a step that must outlive the agent has to start outside its tree.
 */
export function startLaunchdJob(job: {
  readonly name: string;
  readonly command: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly log: string;
}): number {
  const { T3CODE_CLAUDE_CLI: _marker, ...env } = job.env;
  // An earlier job can still be checking its restart, so each one needs its own label.
  const label = `${job.name}.${Date.now()}`;
  const domain = `gui/${process.getuid!()}`;
  // The environment can hold secrets; mkdtemp keeps the file private until launchd has read it.
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-fork-job-"));
  const plist = NodePath.join(directory, `${label}.plist`);
  try {
    // XML can't hold every character an environment value can; a binary plist can.
    runTool(
      "plutil",
      ["-convert", "binary1", "-o", plist, "-"],
      JSON.stringify({
        Label: label,
        ProgramArguments: job.command,
        WorkingDirectory: job.cwd,
        EnvironmentVariables: env,
        StandardOutPath: job.log,
        StandardErrorPath: job.log,
        // Also removes the job from launchd as soon as it ends, however it ends.
        LaunchOnlyOnce: true,
        // The default slows a job's CPU and disk use, and T3 is closed while this one copies files.
        ProcessType: "Interactive",
      }),
    );
    runTool("launchctl", ["bootstrap", domain, plist]);
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
  try {
    const started = runTool("launchctl", ["kickstart", "-p", `${domain}/${label}`]);
    // Some macOS versions print "service spawned with pid: 123", others only the number.
    const pid = Number(/\d+$/.exec(started)?.[0]);
    if (!Number.isInteger(pid) || pid <= 0) throw new Error("launchctl kickstart gave no pid.");
    // launchd gives a pid even for a program it then can't start.
    NodeChildProcess.spawnSync("sleep", ["0.5"]);
    if (NodeChildProcess.spawnSync("ps", ["-p", String(pid)]).status !== 0) {
      throw new Error(
        `The background step (pid ${pid}) ended as soon as it started. Log: ${job.log}`,
      );
    }
    return pid;
  } catch (error) {
    NodeChildProcess.spawnSync("launchctl", ["bootout", `${domain}/${label}`]);
    throw error;
  }
}

function runTool(command: string, args: ReadonlyArray<string>, input = ""): string {
  const result = NodeChildProcess.spawnSync(command, args, { encoding: "utf8", input });
  if (result.status === 0) return result.stdout.trim();
  const detail = result.error?.message ?? (result.stderr.trim() || result.stdout.trim());
  throw new Error(`Could not start the background step: ${command} ${args[0]} failed. ${detail}`);
}
