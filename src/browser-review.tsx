import {useEffect,useRef,useState} from "react";
import {Button,ErrorMessage,Field,Modal,Spinner} from "./browser-components.js";
import type {BrowserWorkspace} from "./browser-workspace.js";
import type {Machine,ManagedAgent} from "./orchestration-protocol.js";
import type {ReviewWorkflow} from "./review-workflow.js";
import type {ReviewBuild} from "./reviewer-build.js";
import {daybreakSelector,retiredDaybreakAlias} from "./reviewer-options.js";

export function ReviewerModelDialog({agent,store,close}:{agent:ManagedAgent;store:BrowserWorkspace;close():void}){
 const retired=retiredDaybreakAlias(agent.model);
 const [model,setModel]=useState(retired?daybreakSelector:agent.model??""),[busy,setBusy]=useState(false),[error,setError]=useState("");
 const selector=model.trim(),invalid=!selector||retiredDaybreakAlias(selector);
 return <Modal id="review-model-dialog" open onOpenChange={open=>{if(!open&&!busy)close();}} title="Resume with a different OMP model" description={`This changes the model for ${agent.name} and resumes both saved sessions. The shared checkout and analysis files are kept.`}>
 <form onSubmit={event=>{event.preventDefault();if(busy||invalid)return;setBusy(true);setError("");void store.action(agent.id,"resume_with_model",{model:selector}).then(close,error=>setError(String(error.message??error))).finally(()=>setBusy(false));}}>
 <Field label="OMP model" htmlFor="resume-review-model" hint={retired?`${agent.model} was retired. Use ${daybreakSelector} with a Daybreak-enabled account.`:"Enter the exact OMP model selector, including its provider."}><input id="resume-review-model" className="input" value={model} onChange={event=>setModel(event.target.value)} maxLength={256} required/></Field>
 <ErrorMessage text={error}/><div className="form-actions"><Button variant="ghost" onClick={close} disabled={busy}>Cancel</Button><Button id="review-model-resume" variant="primary" type="submit" disabled={busy||invalid}>{busy&&<Spinner/>}Resume pair</Button></div>
 </form></Modal>;
}

export function WorkflowInput({value,onChange,id="review-workflow"}:{value:string;onChange(text:string):void;id?:string}){
 const [error,setError]=useState("");
 const bytes=new TextEncoder().encode(value).length;
 return <><Field label="Workflow document" htmlFor={id} hint="Your trusted repository-specific instructions. Edits and four-hour reminders go to both reviewers."><textarea id={id} className="textarea" rows={9} required value={value} maxLength={61440} onChange={event=>onChange(event.target.value)} placeholder="Paste the review workflow…"/></Field>
 <p className="field-hint mb-4">{(bytes/1024).toFixed(1)} / 60 KiB</p><Field label="Or upload a document" htmlFor={`${id}-file`}><input id={`${id}-file`} type="file" accept=".md,.txt,text/plain,text/markdown" onChange={event=>{const file=event.target.files?.[0];if(!file)return;setError("");if(file.size>61440){setError("Workflow documents must be at most 60 KiB.");return;}void file.text().then(text=>onChange(text)).catch(()=>setError("Could not read the workflow document."));}}/></Field><ErrorMessage text={bytes>61440?"The workflow exceeds the 60 KiB limit.":error}/></>;
}
export function ReviewWorkflowEditor({agent,store,close}:{agent:ManagedAgent;store:BrowserWorkspace;close():void}){
 const [document,setDocument]=useState<ReviewWorkflow>(),[text,setText]=useState(""),[busy,setBusy]=useState(false),[error,setError]=useState("");
 useEffect(()=>{let active=true;void store.reviewWorkflow(agent.id).then(doc=>{if(active){setDocument(doc);setText(doc.text);}}).catch(error=>{if(active)setError(String(error.message??error));});return()=>{active=false;};},[agent.id,store]);
 return <Modal id="review-workflow-dialog" open onOpenChange={open=>{if(!open&&!busy)close();}} title="Review workflow" description={`Shared by both reviewers. ${document?`Version ${document.version}.`:"Loading…"} Saving sends the current version when each reviewer is idle; reminders repeat every four hours and after resume.`}>
 <form onSubmit={event=>{event.preventDefault();if(!document||busy)return;setBusy(true);setError("");void store.reviewWorkflow(agent.id,text,document.version).then(()=>close()).catch(error=>setError(String(error.message??error))).finally(()=>setBusy(false));}}>
 {document?<WorkflowInput value={text} onChange={setText}/>:<Spinner/>}<ErrorMessage text={error}/><div className="form-actions"><Button variant="ghost" onClick={close} disabled={busy}>Cancel</Button><Button id="workflow-save" type="submit" variant="primary" disabled={!document||!text.trim()||new TextEncoder().encode(text).length>61440||busy}>{busy&&<Spinner/>}Save workflow</Button></div></form></Modal>;
}
export function ReviewerBuildPanel({machine,profile,store}:{machine:Machine;profile:string;store:BrowserWorkspace}){
 const [build,setBuild]=useState<ReviewBuild>({phase:"idle",log:""}),[error,setError]=useState(""),[busy,setBusy]=useState(false),phase=useRef("idle");
 useEffect(()=>{
  if(!machine.reviewSetup)return;let active=true,timer:ReturnType<typeof setTimeout>;phase.current="idle";setBuild({phase:"idle",log:""});setError("");
  const poll=async()=>{try{const next=await store.reviewerBuild(machine.id,"status",profile);if(!active)return;if(phase.current==="building"&&next.phase!=="building")void store.refreshControl();phase.current=next.phase;setBuild(next);}catch(error){if(active)setError(String((error as Error).message));}finally{if(active)timer=setTimeout(()=>void poll(),2000);}};void poll();return()=>{active=false;clearTimeout(timer);};
 },[machine.id,machine.reviewSetup,profile,store]);
 if(!machine.reviewSetup)return <p className="field-hint mb-4">Update this worker for image building and workflow editing.</p>;
 const action=(action:"start"|"cancel")=>{setBusy(true);setError("");void store.reviewerBuild(machine.id,action,profile).then(next=>{phase.current=next.phase;setBuild(next);}).catch(error=>setError(String(error.message??error))).finally(()=>setBusy(false));};
 return <div className="mb-5"><div className="flex gap-2 items-center"><Button id="review-image-build" disabled={busy||build.phase==="building"||!profile} onClick={()=>action("start")}>Build reviewer image</Button>{build.phase==="building"&&<Button id="review-image-cancel" disabled={busy} onClick={()=>action("cancel")}>Cancel build</Button>}<span role="status">{build.phase==="building"?<><Spinner/> Building…</>:build.phase==="done"?"Image ready":build.phase==="failed"?"Build failed":build.phase==="cancelled"?"Cancelled":""}</span></div>
 <p className="field-hint mt-2">Builds this Sideband version on {machine.name}, with a 4 GiB / 2 CPU builder. Stop running review pairs first. Build cache and saved images are kept.</p>{build.log&&<details open={build.phase==="building"}><summary>Build log</summary><pre className="max-h-52 overflow-auto whitespace-pre-wrap text-xs" id="review-build-log">{build.log}</pre></details>}<ErrorMessage text={error||build.error||""}/></div>;
}
