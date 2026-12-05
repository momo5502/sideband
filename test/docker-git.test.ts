import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,mkdir,readFile,writeFile,rm,realpath,symlink} from "node:fs/promises";
import {join,relative} from "node:path";
import {tmpdir} from "node:os";
import {resetReviewGit} from "../src/docker-git.js";

test("persisted submodule config is reset and gitfiles cannot redirect to unsanitized repositories",async()=>{
 const root=await mkdtemp(join(tmpdir(),"sideband-review-git-")),repo=join(root,"repo"),git=join(repo,".git"),module=join(git,"modules","lib"),worktree=join(repo,"lib"),empty=join(root,"empty-config");
 await mkdir(module,{recursive:true});await mkdir(worktree);await writeFile(empty,"");
 const env={...process.env,GIT_CONFIG_GLOBAL:empty,GIT_CONFIG_NOSYSTEM:"1"};
 const config=join(module,"config"),gitfile=join(worktree,".git");
 const put=async(path=worktree)=>{await writeFile(config,`[core]\n worktree = ${JSON.stringify(path)}\n fsmonitor = malicious\n[filter "evil"]\n process = malicious\n[include]\n path = missing-secret-file\n`);};
 try{
  await writeFile(join(git,"config"),'[core]\n fsmonitor = malicious\n[alias]\n review = !malicious\n');await put();await writeFile(gitfile,`gitdir: ${relative(worktree,module).replaceAll("\\","/")}\n`);
  await resetReviewGit(repo,"https://github.com/example/repo.git",env);
  assert.ok(!(await readFile(config,"utf8")).includes("malicious"));assert.ok(!(await readFile(join(git,"config"),"utf8")).includes("malicious"));assert.match(await readFile(join(git,"config"),"utf8"),/github.com/);
  const alias=join(root,"repo-alias"),linkType=process.platform==="win32"?"junction":"dir";
  await symlink(repo,alias,linkType);await put(join(alias,"lib"));await resetReviewGit(repo,"https://github.com/example/repo.git",env);
  assert.ok((await readFile(config,"utf8")).includes(JSON.stringify(await realpath(worktree))),"an aliased worktree is stored under its canonical path");
  for(const directory of [git,module]){const common=join(directory,"commondir");await writeFile(common,"../evil");await assert.rejects(resetReviewGit(repo,"https://github.com/example/repo.git",env),/Linked\/common/);await rm(common);}
  const linked=join(git,"worktrees");await mkdir(linked);await assert.rejects(resetReviewGit(repo,"https://github.com/example/repo.git",env),/Linked\/common/);await rm(linked,{recursive:true});
  const outside=join(root,"evil");await mkdir(outside);const escape=join(repo,"escape");await symlink(outside,escape,linkType);await put(escape);
  await assert.rejects(resetReviewGit(repo,"https://github.com/example/repo.git",env),/subdirectory/);
  await put(join(escape,"missing"));await assert.rejects(resetReviewGit(repo,"https://github.com/example/repo.git",env),/existing subdirectory/);await put();
  await writeFile(join(outside,"config"),'[diff]\n external = malicious\n');await writeFile(gitfile,`gitdir: ${outside}\n`);
  await assert.rejects(resetReviewGit(repo,"https://github.com/example/repo.git",env),/sanitized metadata/);
  await rm(gitfile);await mkdir(gitfile);await assert.rejects(resetReviewGit(repo,"https://github.com/example/repo.git",env),/Nested Git/);await rm(gitfile,{recursive:true});
  for(const path of [repo,join(git,"evil"),outside]){await put(path);await assert.rejects(resetReviewGit(repo,"https://github.com/example/repo.git",env),/subdirectory/);}
 }finally{assert.ok(root.startsWith(join(tmpdir(),"sideband-review-git-")));await rm(root,{recursive:true,force:true});}
});
