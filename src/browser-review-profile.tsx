import {useState} from "react";
import {Button,ErrorMessage,Field,Modal,Spinner} from "./browser-components.js";
import type {BrowserWorkspace} from "./browser-workspace.js";
import type {DockerReviewProfile,Machine} from "./orchestration-protocol.js";

export function NewReviewProfile({machine,store,close,saved}:{machine:Machine;store:BrowserWorkspace;close():void;saved(profile:DockerReviewProfile):void}){
 const [busy,setBusy]=useState(false),[error,setError]=useState(""),[auth,setAuth]=useState("");
 const secure=window.location.protocol==="https:"||["localhost","127.0.0.1","[::1]"].includes(window.location.hostname);
 return <Modal id="new-review-profile-dialog" open onOpenChange={open=>{if(!open&&!busy)close();}} title="Create review profile" description={`Saved privately on ${machine.name}. Credentials are sent through this server to the worker, never to a room, and cannot be read back from the panel.`}>
 <form id="review-profile-form" autoComplete="off" onSubmit={event=>{
  event.preventDefault();if(busy||!secure)return;const form=new FormData(event.currentTarget),element=event.currentTarget;
  const optional=(name:string)=>String(form.get(name)??"").trim()||undefined;
  const profile={label:String(form.get("label")??"").trim(),claudeToken:String(form.get("claudeToken")??""),ompAuth:auth,primaryGithubToken:optional("primaryGithubToken"),secondaryGithubToken:optional("secondaryGithubToken"),memoryMiB:Number(form.get("memoryMiB")),cpus:Number(form.get("cpus"))};
  if(new TextEncoder().encode(JSON.stringify(profile)).length>192*1024){setError("Profile input exceeds 192 KiB.");return;}
  setBusy(true);setError("");void store.createReviewProfile(machine.id,profile).then(profile=>{element.reset();setAuth("");saved(profile);}).catch(()=>setError("Could not save the profile. Check the credentials, worker connection, storage permissions and eight-profile limit.")).finally(()=>setBusy(false));
 }}>
 <fieldset disabled={busy||!secure} className="review-profile-fields">
 <Field label="Profile name" htmlFor="review-profile-label"><input id="review-profile-label" name="label" className="input" required maxLength={100} defaultValue="Reviewers"/></Field>
 <Field label="Claude setup token" htmlFor="review-profile-claude" hint="Run claude setup-token in your terminal, then paste the dedicated token here."><input id="review-profile-claude" name="claudeToken" className="input" type="password" autoComplete="new-password" required maxLength={16384}/></Field>
 <Field label="OMP auth export" htmlFor="review-profile-auth" hint="Upload the JSON from omp auth export, filtered to the accounts these reviewers need (normally openai-codex). At most 96 KiB."><input id="review-profile-auth" type="file" accept=".json,application/json" onChange={event=>{const file=event.target.files?.[0];setAuth("");if(!file)return;if(file.size>96*1024){setError("OMP auth exports must be at most 96 KiB.");return;}void file.text().then(text=>{setAuth(text);setError("");}).catch(()=>setError("Could not read the OMP export."));}}/></Field>
 <p className="field-hint mb-4" role="status">{auth?"OMP export loaded":"No OMP export loaded"}</p>
 <details className="mb-4"><summary>GitHub access and resources</summary>
 <Field label="Primary GitHub token (optional)" htmlFor="review-profile-github-primary" hint="A fine-grained token limited to the review repository. Primary posts comments and reviews."><input id="review-profile-github-primary" name="primaryGithubToken" type="password" className="input" autoComplete="new-password" maxLength={16384}/></Field>
 <Field label="Secondary GitHub token (optional)" htmlFor="review-profile-github-secondary" hint="Read-only access for the secondary reviewer."><input id="review-profile-github-secondary" name="secondaryGithubToken" type="password" className="input" autoComplete="new-password" maxLength={16384}/></Field>
 <div className="form-grid"><Field label="Memory (MiB)" htmlFor="review-profile-memory"><input id="review-profile-memory" name="memoryMiB" type="number" className="input" min={2048} max={65536} required defaultValue={12288}/></Field><Field label="CPUs" htmlFor="review-profile-cpus"><input id="review-profile-cpus" name="cpus" type="number" className="input" min={1} max={16} step="0.5" required defaultValue={4}/></Field></div></details>
 </fieldset>
 {!secure&&<p className="field-hint">Open this panel over HTTPS or localhost before entering credentials.</p>}
 <ErrorMessage text={error}/><div className="form-actions"><Button variant="ghost" disabled={busy} onClick={close}>Cancel</Button><Button id="review-profile-save" type="submit" variant="primary" disabled={busy||!secure||!auth}>{busy&&<Spinner/>}Save profile</Button></div>
 </form></Modal>;
}
