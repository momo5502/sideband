import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const image = "sideband-reviewer:test";
const docker = args => execFileSync("docker", args, { cwd: root, stdio: "inherit", windowsHide: true, timeout: 45 * 60 * 1000 });
if (!process.argv.includes("--no-build")) docker(["build", "--load", "-f", "containers/reviewer/Dockerfile", "-t", image, "."]);
docker(["run", "--rm", "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
  "--pids-limit", "256", "--memory", "4g", "--cpus", "2",
  "--tmpfs", "/tmp:rw,exec,nosuid,nodev,size=256m,mode=1777",
  "--tmpfs", "/home/node:rw,exec,nosuid,nodev,size=512m,uid=1000,gid=1000,mode=0700",
  "--tmpfs", "/workspace:rw,exec,nosuid,nodev,size=512m,uid=1000,gid=1000,mode=0700",
  image, "node", "/usr/local/share/sideband-reviewer/smoke.mjs"]);
