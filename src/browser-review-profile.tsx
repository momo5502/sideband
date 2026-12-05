import {useEffect,useState,useRef} from "react";
import {Button,ErrorMessage,Field,Modal,Spinner} from "./browser-components.js";
import type {BrowserWorkspace} from "./browser-workspace.js";
import type {DockerReviewProfile,Machine} from "./orchestration-protocol.js";
import type {ReviewProfileSettings,ReviewProfilePatch} from "./review-profile.js";

export function NewReviewProfile({machine,store,close,saved}:{machine:Machine;store:BrowserWorkspace;close():void;saved(profile:DockerReviewProfile):void}){
 const [busy,setBusy]=useState(false),[error,setError]=useState(""),[auth,setAuth]=useState("");const authGeneration=useRef(0);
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
 <Field label="OMP auth export" htmlFor="review-profile-auth" hint="Upload the JSON from omp auth export, filtered to the accounts these reviewers need (normally openai-codex). At most 96 KiB."><input id="review-profile-auth" type="file" accept=".json,application/json" onChange={event=>{const generation=++authGeneration.current,file=event.target.files?.[0];setAuth("");if(!file)return;if(file.size>96*1024){setError("OMP auth exports must be at most 96 KiB.");return;}void file.text().then(text=>{if(generation===authGeneration.current){setAuth(text);setError("");}}).catch(()=>{if(generation===authGeneration.current)setError("Could not read the OMP export.");});}}/></Field>
 <p className="field-hint mb-4" role="status">{auth?"OMP export loaded":"No OMP export loaded"}</p>
 <details className="mb-4"><summary>GitHub access and resources</summary>
 <Field label="Primary GitHub token (optional)" htmlFor="review-profile-github-primary" hint="A fine-grained token limited to the review repository. Primary posts comments and reviews."><input id="review-profile-github-primary" name="primaryGithubToken" type="password" className="input" autoComplete="new-password" maxLength={16384}/></Field>
 <Field label="Secondary GitHub token (optional)" htmlFor="review-profile-github-secondary" hint="Leave blank to reuse primary's token, with the same posting permissions. Supply a separate read-only token to restrict secondary."><input id="review-profile-github-secondary" name="secondaryGithubToken" type="password" className="input" autoComplete="new-password" maxLength={16384}/></Field>
 <div className="form-grid"><Field label="Memory (MiB)" htmlFor="review-profile-memory"><input id="review-profile-memory" name="memoryMiB" type="number" className="input" min={2048} max={65536} required defaultValue={12288}/></Field><Field label="CPUs" htmlFor="review-profile-cpus"><input id="review-profile-cpus" name="cpus" type="number" className="input" min={1} max={16} step="0.5" required defaultValue={4}/></Field></div></details>
 </fieldset>
 {!secure&&<p className="field-hint">Open this panel over HTTPS or localhost before entering credentials.</p>}
 <ErrorMessage text={error}/><div className="form-actions"><Button variant="ghost" disabled={busy} onClick={close}>Cancel</Button><Button id="review-profile-save" type="submit" variant="primary" disabled={busy||!secure||!auth}>{busy&&<Spinner/>}Save profile</Button></div>
 </form></Modal>;
}

export function EditReviewProfile({machine,profileId,store,close}:{machine:Machine;profileId:string;store:BrowserWorkspace;close():void}){
 const [settings,setSettings]=useState<ReviewProfileSettings>(),[busy,setBusy]=useState(false),[error,setError]=useState(""),[auth,setAuth]=useState(""),[removed,setRemoved]=useState<Record<string,boolean>>({}),[authBlocked,setAuthBlocked]=useState(false);const authGeneration=useRef(0);
 const secure=window.location.protocol==="https:"||["localhost","127.0.0.1","[::1]"].includes(window.location.hostname);
 useEffect(()=>{let active=true;void store.reviewProfileSettings(machine.id,profileId).then(value=>{if(active)setSettings(value);}).catch(()=>{if(active)setError("Could not load this review profile.");});return()=>{active=false;};},[machine.id,profileId,store]);
 const keys=["claudeToken","ompAuth","primaryGithubToken","secondaryGithubToken"] as const;
 const labels={claudeToken:"Claude setup token",ompAuth:"OMP auth export",primaryGithubToken:"Primary GitHub token",secondaryGithubToken:"Secondary GitHub token"};
 return <Modal id="edit-review-profile-dialog" open onOpenChange={open=>{if(!open&&!busy)close();}} title="Edit review profile" description="Credentials are write-only. Leave a field blank to keep it. Changes apply to every pair using this profile after Stop pair → Resume pair, preserving sessions and the pinned image.">
 {!settings?<><Spinner/><ErrorMessage text={error}/></>:<form id="review-profile-edit-form" autoComplete="off" onSubmit={event=>{
  event.preventDefault();if(busy||authBlocked||!settings.editable||!secure)return;const element=event.currentTarget,form=new FormData(element);
  const patch:ReviewProfilePatch={label:String(form.get("label")??"").trim(),memoryMiB:Number(form.get("memoryMiB")),cpus:Number(form.get("cpus")),domains:String(form.get("domains")??"").split(/[\s,]+/).filter(Boolean)};
  for(const key of keys){const value=key==="ompAuth"?auth:String(form.get(key)??"").trim();if(removed[key])patch[key]=null;else if(value)patch[key]=value;}
  setBusy(true);setError("");void store.reviewProfileSettings(machine.id,profileId,patch,settings.version).then(()=>{element.reset();setAuth("");close();}).catch(error=>setError(error instanceof Error?error.message:"Could not save this profile.")).finally(()=>setBusy(false));
 }}><fieldset className="review-profile-fields" disabled={busy||!secure||!settings.editable}>
 <Field label="Profile name" htmlFor="profile-edit-label"><input id="profile-edit-label" className="input" name="label" required maxLength={100} defaultValue={settings.label}/></Field>
 {keys.map(key=><div key={key} className="mb-4"><Field label={`${labels[key]} — ${settings.secrets[key]?"configured":key==="secondaryGithubToken"?"uses primary token":"not configured"}`} htmlFor={`profile-edit-${key}`} hint={key==="secondaryGithubToken"?"Without a separate token, secondary uses primary's GitHub permissions, including writes. A read-only override restricts it.":key==="ompAuth"?"Upload a filtered auth export (96 KiB maximum) to replace it.":undefined}>
 {key==="ompAuth"?<input id={`profile-edit-${key}`} type="file" accept=".json,application/json" disabled={!!removed[key]} onChange={event=>{const generation=++authGeneration.current;setAuth("");setError("");const file=event.target.files?.[0];setAuthBlocked(!!file);if(!file)return;if(!file.size||file.size>96*1024){setError("OMP auth exports must be at most 96 KiB.");return;}void file.text().then(value=>{if(generation===authGeneration.current){setAuth(value);setAuthBlocked(false);setError("");}}).catch(()=>{if(generation===authGeneration.current)setError("Could not read the OMP export.");});}}/>:<input id={`profile-edit-${key}`} className="input" name={key} type="password" autoComplete="new-password" disabled={!!removed[key]} maxLength={16384}/>}
 </Field>{(key==="primaryGithubToken"||key==="secondaryGithubToken")?<label className="field-hint"><input id={`profile-remove-${key}`} type="checkbox" checked={!!removed[key]} onChange={event=>setRemoved(previous=>({...previous,[key]:event.target.checked}))}/> {key==="secondaryGithubToken"?"Remove override and use primary's token":"Remove saved credential"}</label>:<p className="field-hint">Required credential: enter a replacement to change it.</p>}</div>)}
 <div className="form-grid"><Field label="Memory (MiB)" htmlFor="profile-edit-memory"><input id="profile-edit-memory" name="memoryMiB" className="input" type="number" min={2048} max={65536} required defaultValue={settings.memoryMiB}/></Field><Field label="CPUs" htmlFor="profile-edit-cpus"><input id="profile-edit-cpus" name="cpus" className="input" type="number" min={1} max={16} step="0.5" required defaultValue={settings.cpus}/></Field></div>
 <Field label="Allowed HTTPS domains" htmlFor="profile-edit-domains" hint="Exact hostnames, separated by commas or new lines. No wildcards or IP addresses."><textarea id="profile-edit-domains" name="domains" className="textarea" rows={4} required maxLength={8192} defaultValue={settings.domains.join("\n")}/></Field>
 </fieldset>{!settings.editable&&<p className="field-hint">This profile comes from docker-reviews.json. Edit it on the worker; the panel does not modify manual credential paths.</p>}{!secure&&<p className="field-hint">Open over HTTPS or localhost to edit credentials.</p>}<ErrorMessage text={error}/><div className="form-actions"><Button variant="ghost" onClick={close} disabled={busy}>Cancel</Button><Button id="profile-edit-save" type="submit" variant="primary" disabled={busy||authBlocked||!secure||!settings.editable}>{busy&&<Spinner/>}Save changes</Button></div></form>}
 </Modal>;
}
