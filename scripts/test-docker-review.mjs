import {execFileSync} from "node:child_process";
import {fileURLToPath} from "node:url";
const root=fileURLToPath(new URL("../",import.meta.url)),image="sideband-reviewer:test";
const run=(command,args,env=process.env)=>execFileSync(command,args,{cwd:root,env,stdio:"inherit",windowsHide:true,timeout:45*60*1000});
// Requires npm ci and npm run compile; image builds itself from committed bundles.
if(!process.argv.includes("--no-build"))run("docker",["build","--load","-f","containers/reviewer/Dockerfile","-t",image,"."]);
run(process.execPath,["--import","./scripts/test-env.mjs","--test","dist/test/docker-launch.test.js"],{...process.env,SIDEBAND_TEST_DOCKER_IMAGE:image});
