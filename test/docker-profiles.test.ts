import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { dockerProfile, loadDockerProfiles, reviewLicense,reviewSecrets, reviewRepository } from "../src/docker-profiles.js";

test("Docker profiles keep secret values local and require explicit file paths and public egress hosts",async()=>{
  const root=await mkdtemp(join(tmpdir(),"sideband-docker-profile-"));
  try{
    const config={id:"review",label:"Reviewers",image:"sideband-reviewer:local",claudeTokenFile:join(root,"claude-token"),ompAuthFile:join(root,"omp-auth"),idaInstallerFile:join(root,"ida-pro_95_x64linux.run"),idaLicenseFile:join(root,"ida.hexlic")};
    const profile=dockerProfile(config);
    assert.equal(reviewRepository("https://github.com/example/repo.git",profile),"https://github.com/example/repo.git");
    const wildcard=dockerProfile({...config,domains:["*.example.org"]});assert.equal(reviewRepository("https://repo.example.org/project.git",wildcard),"https://repo.example.org/project.git");assert.throws(()=>reviewRepository("https://example.org/project.git",wildcard));assert.throws(()=>reviewRepository("https://repo.example.org.attacker.test/project.git",wildcard));
    for(const url of ["http://github.com/repo","https://user:token@github.com/repo","https://github.com:444/repo","https://localhost/repo","https://github.com/repo#ref"])assert.throws(()=>reviewRepository(url,profile));
    for(const input of [{...config,image:"--privileged"},{...config,domains:["*"]},{...config,claudeTokenFile:"relative"},{...config,cpus:0},{...config,memoryMiB:64},{...config,volumes:["/:/host"]}])assert.throws(()=>dockerProfile(input));
    await writeFile(config.claudeTokenFile,"fake-claude-token\n");await writeFile(config.ompAuthFile,'\uFEFF{"fake":"test-only"}');await writeFile(config.idaLicenseFile,'{"license":"fake"}');
    assert.deepEqual(await reviewSecrets(profile,"primary"),{claudeToken:"fake-claude-token",githubToken:undefined});
    assert.deepEqual(await reviewSecrets(profile,"secondary"),{ompAuth:'{"fake":"test-only"}',githubToken:undefined});
    assert.equal(await reviewLicense(profile),'{"license":"fake"}');
    profile.primaryGithubTokenFile=join(root,"github-primary");await writeFile(profile.primaryGithubTokenFile,"fake-primary");
    assert.equal((await reviewSecrets(profile,"secondary")).githubToken,"fake-primary");
    profile.secondaryGithubTokenFile=join(root,"github-secondary");await writeFile(profile.secondaryGithubTokenFile,"fake-secondary");assert.equal((await reviewSecrets(profile,"secondary")).githubToken,"fake-secondary");
    await writeFile(profile.secondaryGithubTokenFile,"");assert.equal((await reviewSecrets(profile,"secondary")).githubToken,"fake-primary");
    await rm(profile.secondaryGithubTokenFile);await assert.rejects(reviewSecrets(profile,"secondary"),/ENOENT/);
    const path=join(root,"docker-reviews.json");await writeFile(path,"\uFEFF"+JSON.stringify({profiles:[config]}));assert.equal((await loadDockerProfiles(path))[0]!.id,"review");
    await writeFile(config.ompAuthFile,"fake-secret-not-valid-json");await assert.rejects(reviewSecrets(profile,"secondary"),error=>error instanceof Error&&!error.message.includes("fake-secret"));
    await writeFile(path,JSON.stringify({profiles:[config,config]}));await assert.rejects(loadDockerProfiles(path),/unique/);
  }finally{assert.ok(root.startsWith(join(tmpdir(),"sideband-docker-profile-")));await rm(root,{recursive:true,force:true});}
});
