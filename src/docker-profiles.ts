import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { fields, text } from "./room-protocol.js";
import { egressDomains, egressHostAllowed } from "./docker-egress.js";
import type { DockerReviewProfile } from "./orchestration-protocol.js";
import { stateDirectory } from "./room-profiles.js";

export type LocalDockerProfile = DockerReviewProfile & { image: string; workflowFile?: string; claudeTokenFile: string; ompAuthFile: string;
  idaInstallerFile?:string;idaLicenseFile?:string;primaryGithubTokenFile?: string; secondaryGithubTokenFile?: string; memoryMiB: number; cpus: number; domains: string[] };
export const dockerProfilesFile = () => join(stateDirectory,"docker-reviews.json");
export async function boundedFile(path: string, limit: number): Promise<string> {
  const info=await stat(path); if(!info.isFile()||info.size>limit)throw new Error("Docker profile input is not a regular file within its size limit.");
  const value=(await readFile(path,"utf8")).replace(/^\uFEFF/,"");if(Buffer.byteLength(value)>limit)throw new Error("Docker profile input exceeded its size limit.");return value;
}
export function dockerProfile(input: unknown): LocalDockerProfile {
  const v=fields(input,["id","label","image","workflowFile","claudeTokenFile","ompAuthFile","idaInstallerFile","idaLicenseFile","primaryGithubTokenFile","secondaryGithubTokenFile","memoryMiB","cpus","domains"]);
  if(typeof v.id!=="string"||!/^[a-zA-Z0-9_-]{1,64}$/.test(v.id))throw new Error("Invalid Docker review profile ID.");
  const image=text(v.image,"local Docker image",256);
  if(!/^[a-zA-Z0-9][a-zA-Z0-9_./:@-]*$/.test(image))throw new Error("Invalid local Docker image reference.");
  const result:LocalDockerProfile={id:v.id,label:text(v.label??v.id,"profile label",100),image,claudeTokenFile:"",ompAuthFile:"",memoryMiB:Number(v.memoryMiB??12288),cpus:Number(v.cpus??4),domains:egressDomains(v.domains??["api.anthropic.com","api.openai.com","chatgpt.com","auth.openai.com","github.com","api.github.com","msdl.microsoft.com","vsblobprodscussu5shard55.blob.core.windows.net"])};
  if(!Number.isInteger(result.memoryMiB)||result.memoryMiB<2048||result.memoryMiB>65536||!Number.isFinite(result.cpus)||result.cpus<1||result.cpus>16)throw new Error("Docker review limits must be 2048–65536 MiB and 1–16 CPUs.");
  for(const key of ["workflowFile","claudeTokenFile","ompAuthFile","idaInstallerFile","idaLicenseFile","primaryGithubTokenFile","secondaryGithubTokenFile"] as const){
    if(v[key]===undefined){if(key==="claudeTokenFile"||key==="ompAuthFile")throw new Error(`Configure ${key} for Docker reviews.`);continue;}
    const path=text(v[key],key,4096);if(!isAbsolute(path)||/[\x00-\x1f]/.test(path))throw new Error(`Use an absolute worker-local path for ${key}.`);result[key]=path;
  }
  return result;
}
export function reviewRepository(repository:string,profile:LocalDockerProfile):string{
  const url=new URL(repository);
  if(url.protocol!=="https:"||url.username||url.password||url.search||url.hash||url.port&&url.port!=="443"||/\s/.test(repository)||!egressHostAllowed(url.hostname,profile.domains))throw new Error("Use an HTTPS repository on a profile's allowed hostname, without credentials, query strings or a custom port.");
  return url.href;
}
/** Local administrator configuration. No secret values or filesystem paths are advertised. */
export async function loadDockerProfiles(path=dockerProfilesFile()):Promise<LocalDockerProfile[]> {
  let contents:string;try{contents=await boundedFile(path,65536);}catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return[];throw error;}
  const v=fields(JSON.parse(contents),["profiles"]);
  if(!Array.isArray(v.profiles)||v.profiles.length>8)throw new Error("Configure at most eight Docker review profiles.");
  const profiles=v.profiles.map(dockerProfile);if(new Set(profiles.map(profile=>profile.id)).size!==profiles.length)throw new Error("Docker review profile IDs must be unique.");
  return profiles;
}
export async function reviewLicense(profile:LocalDockerProfile):Promise<string>{
  if(!profile.idaLicenseFile)throw new Error("Configure an IDA .hexlic license in this review profile.");
  const value=await boundedFile(profile.idaLicenseFile,32*1024);
  if(!value.trim())throw new Error("The IDA license file is empty.");
  return value;
}
export type ReviewSecrets={claudeToken?:string;ompAuth?:string;githubToken?:string};
export async function reviewSecrets(profile:LocalDockerProfile,role:"primary"|"secondary"):Promise<ReviewSecrets>{
  const tokenFile=role==="primary"?profile.primaryGithubTokenFile:profile.secondaryGithubTokenFile;
  let githubToken=tokenFile?(await boundedFile(tokenFile,16384)).trim():undefined;
  if(role==="secondary"&&!githubToken&&profile.primaryGithubTokenFile)githubToken=(await boundedFile(profile.primaryGithubTokenFile,16384)).trim();
  githubToken||=undefined;
  if(githubToken&&/\s/.test(githubToken))throw new Error("The GitHub token file must contain one token.");
  if(role==="primary"){
    const claudeToken=(await boundedFile(profile.claudeTokenFile,16384)).trim();
    if(!claudeToken||/\s/.test(claudeToken))throw new Error("The Claude token file must contain one setup-token value.");
    return{claudeToken,githubToken};
  }
  const ompAuth=await boundedFile(profile.ompAuthFile,128*1024);let value:unknown;try{value=JSON.parse(ompAuth);}catch{throw new Error("The OMP auth export is not valid JSON.");}
  if(!value||typeof value!=="object"||Array.isArray(value))throw new Error("The OMP auth export must contain an object.");
  return{ompAuth,githubToken};
}
