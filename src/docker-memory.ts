export const MIN_REVIEW_MEMORY_MIB=2048;
export type DockerMemoryBudget={totalMiB:number;limitMiB:number};

export function dockerMemoryBudget(bytes:number):DockerMemoryBudget{
  if(!Number.isSafeInteger(bytes)||bytes<=0)throw new Error("Docker did not report a valid memory total.");
  const totalMiB=Math.floor(bytes/1024**2),reserveMiB=Math.max(512,Math.ceil(totalMiB*0.2));
  const limitMiB=Math.floor((totalMiB-reserveMiB)/64)*64;
  if(limitMiB<MIN_REVIEW_MEMORY_MIB)throw new Error(`Docker has ${totalMiB} MiB total memory; reviewer workloads require at least ${MIN_REVIEW_MEMORY_MIB+512} MiB so 512 MiB remains for the engine.`);
  return{totalMiB,limitMiB};
}

export async function dockerMemory(command:(args:string[],signal?:AbortSignal)=>Promise<string>,signal?:AbortSignal):Promise<DockerMemoryBudget>{
  const output=(await command(["info","--format","{{.MemTotal}}"],signal)).trim();
  if(!/^\d+$/.test(output))throw new Error("Docker did not report a valid memory total.");
  return dockerMemoryBudget(Number(output));
}
