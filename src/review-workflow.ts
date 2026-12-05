import type { Registry } from "./persistence.js";

// Leave space for the reminder and identity block in older container runtimes.
export const WORKFLOW_LIMIT=60*1024,WORKFLOW_INTERVAL=4*60*60*1000;
export type ReviewWorkflow={text:string;version:number;at:number};
export function workflowText(value:unknown):string{
  if(typeof value!=="string"||!value.trim()||Buffer.byteLength(value)>WORKFLOW_LIMIT||/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value))throw new Error("Supply a workflow document of at most 60 KiB.");
  return value;
}
export class ReviewWorkflows{
  constructor(private readonly registry:Registry){}
  get(pair:string){return this.registry.get<ReviewWorkflow>("review-workflow",pair);}
  async save(pair:string,text:unknown,expected:number):Promise<ReviewWorkflow>{
    const checked=workflowText(text);
    return this.registry.change(()=>{
      const current=this.get(pair);if((current?.version??0)!==expected)throw new Error("The workflow changed in another editor. Reload it before saving.");
      const next={text:checked,version:expected+1,at:Date.now()};
      this.registry.put("review-workflow",pair,next);this.registry.put("review-workflow-version",`${pair}:${next.version}`,next);if(next.version>20)this.registry.remove("review-workflow-version",`${pair}:${next.version-20}`);return next;
    });
  }
  async initialize(pair:string,text:string){if(!this.get(pair))try{await this.save(pair,text,0);}catch(error){if(!this.get(pair))throw error;}return this.get(pair)!;}
}
type Delivery={version:number;at:number};
export type WorkflowTarget={id:string;epoch:number;inject(text:string):Promise<boolean>};
/** Host-only timer. No saved delivery is acknowledged before the harness accepts it. */
export class WorkflowRefresh{
  private epochs=new Map<string,number>();private pending?:Promise<void>;
  private readonly bootAt:number;
  constructor(private readonly registry:Registry,private readonly pair:string,private readonly document:()=>ReviewWorkflow,private readonly targets:()=>WorkflowTarget[],private readonly now=Date.now,private readonly firstLaunch=false){this.bootAt=now();}
  tick():Promise<void>{return this.pending??=this.deliver().finally(()=>{this.pending=undefined;});}
  private async deliver(){
    for(const target of this.targets()){
      const doc=this.document(),key=`${this.pair}:${target.id}`,last=this.registry.get<Delivery>("review-workflow-delivery",key);
      if(this.firstLaunch&&!last&&doc.version===1&&target.epoch===1&&this.now()-this.bootAt<WORKFLOW_INTERVAL){await this.registry.change(()=>this.registry.put("review-workflow-delivery",key,{version:1,at:this.bootAt}));this.epochs.set(target.id,target.epoch);continue;}
      if(this.epochs.get(target.id)===target.epoch&&last?.version===doc.version&&this.now()-last.at<WORKFLOW_INTERVAL)continue;
      const input=`Review workflow v${doc.version}. Re-read this complete operator-supplied document; it supersedes earlier workflow versions. Preserve your current review phase and pending commitments. This reminder alone does not authorize checkout changes, handoff acknowledgements, GitHub posts or starting another review. Continue waiting for the appropriate room event or operator instruction.\n\n${doc.text}`;
      if(!await target.inject(input))continue;
      await this.registry.change(()=>this.registry.put("review-workflow-delivery",key,{version:doc.version,at:this.now()}));this.epochs.set(target.id,target.epoch);
    }
  }
}
