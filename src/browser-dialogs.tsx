import { useEffect, useRef, useState } from "react";
import * as RadioGroup from "@radix-ui/react-radio-group";
import * as Tabs from "@radix-ui/react-tabs";
import { Activity, ArrowUpRight, Check, ChevronRight, Copy, Folder, Hash, LogOut, Monitor, Plus } from "lucide-react";
import { BrowserWorkspace, identityLabel, type WorkspaceState } from "./browser-workspace.js";
import { Button, ErrorMessage, Field, Modal, Spinner } from "./browser-components.js";
import { allRooms, Brand, repositoryName, Status } from "./browser-views.js";
import type { Room } from "./room-protocol.js";
import type { ManagedAgent, LaunchSpec, HarnessName, Machine, ModelCatalog, FolderListing, BulkAgentActionResult } from "./orchestration-protocol.js";
import { Updates } from "./browser-updates.js";
import {WorkflowInput,ReviewerBuildPanel} from "./browser-review.js";
import {NewReviewProfile,EditReviewProfile} from "./browser-review-profile.js";
import {daybreakModel,daybreakSelector,retiredDaybreakAlias} from "./reviewer-options.js";

function RoomPicker({ rooms, value, onChange, id, allowNone = true, disabled = false }: { rooms: Room[]; value: string; onChange(value: string): void; id: string; allowNone?: boolean; disabled?: boolean }) {
  const [creating, setCreating] = useState(false);
  return <><select id={id} className="select" value={creating ? "__new__" : value} disabled={disabled} onChange={event => { const value = event.target.value; setCreating(value === "__new__"); onChange(value === "__new__" ? "" : value); }}>
    <option value="">{allowNone ? "No room" : "Choose a room"}</option>{rooms.map(room => <option key={room.id} value={room.name}># {room.name}</option>)}
    {value && !creating && !rooms.some(room => room.name === value) && <option value={value}># {value}</option>}<option value="__new__">Create a new room…</option>
  </select>{creating && <input autoFocus className="input room-picker-new" aria-label="New room name" placeholder="New room name" maxLength={100} value={value} disabled={disabled} onChange={event => onChange(event.target.value)} required />}</>;
}
function CopyCommand({ text }: { text: string }) {
  const [copied, setCopied] = useState(false), input = useRef<HTMLInputElement>(null);
  return <div className="copy-command"><input className="input" ref={input} readOnly aria-label="Terminal command" value={text} onFocus={event => event.currentTarget.select()} /><Button variant="outline" icon aria-label="Copy command" onClick={() => {
    if (navigator.clipboard?.writeText) void navigator.clipboard.writeText(text).then(() => setCopied(true)).catch(() => { input.current?.focus(); input.current?.select(); }); else { input.current?.focus(); input.current?.select(); }
  }}>{copied ? <Check size={15} /> : <Copy size={15} />}</Button></div>;
}
function WorkerSetup({ state }: { state: WorkspaceState }) {
  if (state.control.localOnly) return <div className="setup-box"><p className="font-medium text-zinc-300">Local workspace</p><p>This server accepts connections only from this machine. Its local worker starts automatically. To connect other machines, stop this run and use <code>sideband server --host ADDRESS</code> with appropriate network access.</p></div>;
  const port = state.control.serverPort ?? 8765;
  const server = `${location.hostname}${port === 443 ? "" : `:${port}`}`;
  return <div className="setup-box"><p className="font-medium text-zinc-300">Connect a machine</p><p className="mt-1">On a machine with OMP and Sideband installed, sign in once:</p><CopyCommand text={`sideband login ${server}`} /><p className="mt-3">Then keep its worker running:</p><CopyCommand text="sideband worker" /></div>;
}
function ClaudeTrust({ machine, store, onBusyChange }: { machine: Machine; store: BrowserWorkspace; onBusyChange?(busy: boolean): void }) {
  const [busy, setBusy] = useState(false), [root, setRoot] = useState(""), [error, setError] = useState("");
  return <div className="setup-box mb-5" data-claude-trust={machine.id}>
    <p className="font-medium text-zinc-300">Claude workspace trust (one-time setup)</p>
    <p className="mt-1">Trust all current and future agent folders under this machine's Sideband workspace root. Claude can read, edit and execute files there. This saves the trust decision in Claude's configuration.</p>
    <Button className="mt-3" disabled={busy || !machine.online || !!root} onClick={() => {
      setBusy(true); onBusyChange?.(true); setError(""); void store.trustClaude(machine.id).then(result => setRoot(result.root)).catch(error => setError(error instanceof Error ? error.message : "Could not record trust.")).finally(() => { setBusy(false); onBusyChange?.(false); });
    }}>{busy ? <Spinner /> : root ? <Check size={14} /> : null}{root ? "Workspaces trusted" : busy ? "Recording trust..." : "Trust Claude workspaces"}</Button>
    {root && <p className="field-hint mt-2" role="status">Trusted: {root}. Start or resume the agent to apply it. An already-open trust prompt still needs local confirmation or a restart.</p>}
    <ErrorMessage text={error} />
  </div>;
}
function FolderPicker({ machine, store, value, onChange }: { machine?: Machine; store: BrowserWorkspace; value: string; onChange(value: string): void }) {
  const [listing, setListing] = useState<FolderListing>(), [busy, setBusy] = useState(false), [error, setError] = useState(""); const generation = useRef(0);
  useEffect(() => () => { generation.current++; }, []);
  const browse = (path?: string, cursor?: string) => {
    if (!machine?.folders) return; const current = ++generation.current; setBusy(true); setError("");
    void store.folders(machine.id, path, cursor).then(result => { if (current === generation.current) setListing(result); }).catch(error => { if (current === generation.current) setError(error instanceof Error ? error.message : "Could not browse folders."); }).finally(() => { if (current === generation.current) setBusy(false); });
  };
  return <Field label="Folder on the machine" htmlFor="agent-folder" hint="Uses this folder in place. The agent can edit its files; other agents using it share those changes. Archiving keeps the folder.">
    <input id="agent-folder" className="input" value={value} onChange={event => onChange(event.target.value)} required maxLength={4096} placeholder={machine?.platform === "win32" ? "C:\\projects\\my-project" : "/home/user/my-project"} />
    <Button id="browse-folders" className="mt-2" variant="outline" disabled={!machine?.online || !machine.folders || busy} onClick={() => browse(value || undefined)}>{busy ? <Spinner /> : <Monitor size={14} />}Browse {machine?.name ?? "machine"}</Button>
    {!machine?.folders && <p className="field-hint">{machine ? "Update this worker to use existing folders." : "Choose a connected machine to browse its folders."}</p>}
    {listing && <section className="setup-box mt-3" aria-label="Folders on selected machine"><p id="folder-current" className="break-all font-mono text-xs">{listing.path}</p><div className="flex flex-wrap gap-2 my-2">
      <Button id="folder-up" disabled={busy || !listing.parent} onClick={() => browse(listing.parent!)}>Up</Button>{listing.roots.map(root => <Button key={root} disabled={busy} onClick={() => browse(root)}>{root}</Button>)}
      <Button id="folder-use" variant="primary" disabled={busy} onClick={() => { onChange(listing.path); setListing(undefined); generation.current++; }}>Use this folder</Button><Button variant="ghost" onClick={() => { setListing(undefined); generation.current++; setBusy(false); }}>Close browser</Button></div>
      <div className="folder-list">{listing.entries.map(entry => <button key={entry.path} type="button" className="folder-item" disabled={busy} data-folder={entry.path} title={entry.path} onClick={() => browse(entry.path)}><Folder size={17} /><span>{entry.name}</span><ChevronRight size={14} /></button>)}{!listing.entries.length && <p className="field-hint">No accessible subfolders.</p>}</div>
      {listing.next && <Button id="folder-next" disabled={busy} onClick={() => browse(listing.path, listing.next)}>Next folders</Button>}
      {listing.partial && <p className="field-hint">Some linked folders could not be checked. You can enter their path directly.</p>}
    </section>}<ErrorMessage text={error} />
  </Field>;
}
export function NewAgent(props:{state:WorkspaceState;store:BrowserWorkspace;close():void;initial?:ManagedAgent;reviewOnly?:boolean}){
  const [review,setReview]=useState(!!props.reviewOnly||!!props.initial?.review);
  return review?<NewReviewPair {...props} individual={()=>setReview(false)}/>:<NewHostAgent {...props} docker={()=>setReview(true)}/>;
}
function NewReviewPair({state,store,close,individual,initial}:{state:WorkspaceState;store:BrowserWorkspace;close():void;individual():void;initial?:ManagedAgent}){
  const [machine,setMachine]=useState(()=>state.control.machines.find(row=>row.online&&(row.reviewProfiles||row.dockerReviews?.length))?.id??""),[profile,setProfile]=useState(initial?.review?.profile??"");
  const [room,setRoom]=useState(initial?.room??state.joined.find(row=>row.id===state.lastRoom)?.name??""),[busy,setBusy]=useState(false),[error,setError]=useState("");
  const selected=state.control.machines.find(row=>row.id===machine&&row.online),profiles=selected?.dockerReviews??[],chosen=profiles.some(row=>row.id===profile)?profile:profiles[0]?.id??"";
  const [workflow,setWorkflow]=useState(""),[models,setModels]=useState<ModelCatalog>(),[model,setModel]=useState(""),[modelError,setModelError]=useState("");
  const [creatingProfile,setCreatingProfile]=useState(false),[editingProfile,setEditingProfile]=useState(false);
  const [name,setName]=useState(initial?.name.replace(/-(primary|secondary)$/,"")??""),[repository,setRepository]=useState(initial?.repository??""),[primaryModel,setPrimaryModel]=useState("opus"),[prompt,setPrompt]=useState("");
  const ready=profiles.find(row=>row.id===chosen)?.ready!==false;
  useEffect(()=>{let active=true;setModels(undefined);setModel("");setModelError("");if(selected?.reviewSetup&&chosen&&ready)void store.reviewerModels(machine,chosen).then(catalog=>{if(active){setModels(catalog);setModel(previous=>previous||daybreakModel(catalog.models)||"");}}).catch(error=>{if(active)setModelError(error.message);});return()=>{active=false;};},[machine,chosen,ready,selected?.reviewSetup,store]);
  useEffect(()=>{if(initial?.review)void store.reviewWorkflow(initial.id).then(document=>setWorkflow(document.text)).catch(()=>{});},[initial?.id,store]);
  useEffect(()=>{if(!machine){const first=state.control.machines.find(row=>row.online&&(row.reviewProfiles||row.dockerReviews?.length));if(first)setMachine(first.id);}},[machine,state.control.machines]);
  if(editingProfile&&selected&&chosen)return <EditReviewProfile key={selected.id} machine={selected} profileId={chosen} store={store} close={()=>setEditingProfile(false)}/>;
  if(creatingProfile&&selected)return <NewReviewProfile key={selected.id} machine={selected} store={store} close={()=>setCreatingProfile(false)} saved={profile=>{setProfile(profile.id);setCreatingProfile(false);}}/>;
  return <Modal id="new-review-dialog" open onOpenChange={open=>{if(!open&&!busy)close();}} title="New Docker review pair" description="Claude Code and OMP share one checkout and analysis cache. Stop, resume and archive apply to the whole pair.">
    <Field label="Launch type" htmlFor="review-type"><select id="review-type" className="select" value="review" disabled={busy} onChange={()=>individual()}><option value="agent">Individual agent</option><option value="review">Docker review pair</option></select></Field>
    <form id="review-launch-form" onSubmit={event=>{
      event.preventDefault();if(busy||!selected||!chosen||!room.trim())return;const form=new FormData(event.currentTarget);setBusy(true);setError("");
      void store.launchReview({machineId:machine,profile:chosen,name:String(form.get("name")??"").trim(),room:room.trim(),repository:String(form.get("repository")??"").trim(),workflow,
        ...(form.get("primaryModel")?{primaryModel:String(form.get("primaryModel")).trim()}:{}),...(form.get("secondaryModel")?{secondaryModel:String(form.get("secondaryModel")).trim()}:{}),...(form.get("prompt")?{prompt:String(form.get("prompt")).trim()}:{}),
      }).then(close).catch(error=>setError(error instanceof Error?error.message:"Review launch failed.")).finally(()=>setBusy(false));
    }}>
      <Field label="Run on" htmlFor="review-machine"><select id="review-machine" className="select" required value={machine} onChange={event=>{setMachine(event.target.value);setProfile("");}}><option value="" disabled>Choose a machine</option>{state.control.machines.map(row=><option key={row.id} value={row.id} disabled={!row.online}>{row.name}{!row.online?" — offline":""}</option>)}</select></Field>
      <Field label="Review profile" htmlFor="review-profile" hint="The worker profile supplies credentials and resource limits. You supply the workflow below."><select id="review-profile" className="select" required value={chosen} disabled={!profiles.length} onChange={event=>setProfile(event.target.value)}>{!profiles.length&&<option value="">No Docker review profile configured</option>}{profiles.map(row=><option key={row.id} value={row.id}>{row.label}{row.ready===false?" — image needs building":""}</option>)}</select></Field>
      {selected?.reviewProfileEdit&&chosen&&<Button id="review-profile-edit" className="mb-4" onClick={()=>setEditingProfile(true)}>Edit selected profile</Button>}
      {selected&&chosen&&<ReviewerBuildPanel machine={selected} profile={chosen} store={store}/>}
      {selected?.reviewProfiles?<Button id="review-profile-create" className="mb-4" disabled={busy||profiles.length>=8} onClick={()=>setCreatingProfile(true)}>Create review profile</Button>:selected&&<p className="field-hint mb-4">Update this worker to create profiles here, or configure docker-reviews.json in its directory. <a href="https://github.com/momo5502/sideband/blob/main/containers/reviewer/README.md" target="_blank" rel="noreferrer">Setup instructions</a></p>}
      <Field label="Pair name" htmlFor="review-name" hint="Creates NAME-primary and NAME-secondary."><input id="review-name" className="input" name="name" required maxLength={50} pattern="[a-zA-Z0-9][a-zA-Z0-9_-]*" value={name} onChange={event=>setName(event.target.value)} placeholder="review"/></Field>
      <Field label="Repository" htmlFor="review-repository" hint="HTTPS URL. Only primary prepares and changes the shared checkout."><input id="review-repository" className="input" name="repository" type="url" required maxLength={2048} value={repository} onChange={event=>setRepository(event.target.value)} placeholder="https://github.com/owner/repository.git"/></Field>
      <Field label="Room" htmlFor="review-room"><RoomPicker id="review-room" rooms={allRooms(state)} value={room} onChange={setRoom} allowNone={false}/></Field>
      <WorkflowInput value={workflow} onChange={setWorkflow}/>
      <div className="form-grid"><Field label="Claude model" htmlFor="review-primary-model" hint="opus follows the latest Opus available to your Claude Code account."><input id="review-primary-model" name="primaryModel" className="input" maxLength={256} value={primaryModel} onChange={event=>setPrimaryModel(event.target.value)} required/></Field><Field label="OMP model" htmlFor="review-secondary-model" hint={retiredDaybreakAlias(model.trim())?`This Daybreak alias was retired. Use ${daybreakSelector} if your account has access.`:modelError||`OMP uses Daybreak automatically with an eligible account and model, such as ${daybreakSelector}.`}><input id="review-secondary-model" name="secondaryModel" className="input" maxLength={256} placeholder="provider/model" list="review-omp-models" value={model} onChange={event=>setModel(event.target.value)} required/><datalist id="review-omp-models">{models?.models.filter(model=>!retiredDaybreakAlias(model.id)).map(model=><option key={model.id} value={model.id}>{model.label}</option>)}</datalist></Field></div>
      <Field label="Initial instructions (optional)" htmlFor="review-prompt"><textarea id="review-prompt" name="prompt" value={prompt} onChange={event=>setPrompt(event.target.value)} className="textarea" rows={3} maxLength={16000} placeholder="Leave empty to wait for messages in the review room."/></Field>
      <ErrorMessage text={error}/><div className="form-actions"><Button variant="ghost" onClick={close} disabled={busy}>Cancel</Button><Button id="review-launch" type="submit" variant="primary" disabled={busy||!selected?.reviewSetup||!chosen||!room.trim()||!workflow.trim()||new TextEncoder().encode(workflow).length>61440||!model.trim()||retiredDaybreakAlias(model.trim())||!ready}>{busy?<Spinner/>:<Plus size={15}/>}Launch review pair</Button></div>
    </form>
  </Modal>;
}
type AgentDraft = { key: number; name: string; autoName: boolean; harness: HarnessName; model: string; autoModel: boolean; effort: string; prompt: string; terminal: boolean };
function NewHostAgent({ state, store, close, initial, docker }: { state: WorkspaceState; store: BrowserWorkspace; close(): void; initial?: ManagedAgent; docker():void }) {
  const harnessOrder = ["omp", "claude", "codex", "pi"] as const;
  const [launchType, setLaunchType] = useState<"agent" | "group">("agent");
  const [source, setSource] = useState(initial?.folder ? "folder" : "new"), [folder, setFolder] = useState(initial?.folder ?? ""), [repository, setRepository] = useState(initial?.repository ?? "");
  const [room, setRoom] = useState(initial?.room ?? state.joined.find(value => value.id === state.lastRoom)?.name ?? ""), [ref, setRef] = useState(initial?.ref ?? "");
  const [machine, setMachine] = useState(() => {
    const online = state.control.machines.filter(value => value.online);
    if (initial) return online.find(value => value.id === initial.machineId)?.id ?? online.find(value => value.name === initial.machineName)?.id ?? "";
    const candidates = online.filter(value => value.harnesses.length > 0);
    return candidates.length === 1 ? candidates[0]!.id : "";
  });
  const selected = state.control.machines.find(value => value.online && value.id === machine);
  const initialHarness = initial?.harness ?? harnessOrder.find(value => selected?.harnesses.includes(value)) ?? "omp";
  const [name, setName] = useState(initial?.name ?? ""), [harness, setHarness] = useState<HarnessName>(initialHarness), [model, setModel] = useState(initial?.model ?? ""), [effort, setEffort] = useState(initial?.effort ?? ""), [prompt, setPrompt] = useState(initial?.prompt ?? "");
  const editedName = useRef(!!initial?.name), modelSelection = useRef(`${machine}:${initialHarness}`), autoMachine = useRef(false);
  const [terminal, setTerminal] = useState(initial ? initial.terminal === true : initialHarness !== "claude"), [busy, setBusy] = useState(false), [trustBusy, setTrustBusy] = useState(false), [error, setError] = useState("");
  const [catalog, setCatalog] = useState<ModelCatalog>({ models: [], at: 0 }), [groupCatalogs, setGroupCatalogs] = useState<Partial<Record<HarnessName, ModelCatalog>>>({}), [modelsBusy, setModelsBusy] = useState(false), [modelsError, setModelsError] = useState("");
  const [draftSequence, setDraftSequence] = useState(2), [drafts, setDrafts] = useState<AgentDraft[]>(() => {
    const available = harnessOrder.filter(value => selected?.harnesses.includes(value)), first = available.includes("claude") ? "claude" : available[0] ?? "omp", second = available.includes("omp") && first !== "omp" ? "omp" : available.find(value => value !== first) ?? first;
    return [{ key: 0, name: "", autoName: true, harness: first, model: "", autoModel: true, effort: "", prompt: "", terminal: false }, { key: 1, name: "", autoName: true, harness: second, model: "", autoModel: true, effort: "", prompt: "", terminal: false }];
  });
  const [groupId, setGroupId] = useState(""), [launchedNames, setLaunchedNames] = useState<string[]>([]);
  const locked = !!groupId, canRun = launchType === "group" ? !!selected?.groupLaunch && drafts.every(draft => selected.harnesses.includes(draft.harness)) : !!selected?.harnesses.includes(harness);
  const harnessLabel = { omp: "OMP", codex: "Codex", claude: "Claude", pi: "PI" }[harness], native = harness !== "claude" || selected?.platform === "win32" || selected?.terminal === "tmux";
  const modelInfo = catalog.models.find(value => value.id === model || !model && value.isDefault);
  const reasoning = modelInfo?.efforts ?? (harness === "pi" ? ["off", "minimal", "low", "medium", "high", "xhigh"] : harness === "claude" ? ["low", "medium", "high", "xhigh", "max"] : ["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto", ...(harness === "codex" ? ["ultra"] : [])]);
  const [recent] = useState<string[]>(() => { try { const values = JSON.parse(localStorage.getItem("sideband.repositories.v1") ?? "[]"); return Array.isArray(values) ? values.filter(value => typeof value === "string").slice(0, 8) : []; } catch { return []; } });
  useEffect(() => {
    let current = true; setCatalog({ models: [], at: 0 }); setModelsError("");
    if (launchType === "agent" && selected?.harnesses.includes(harness)) void store.models(selected.id, harness).then(value => { if (current) setCatalog(value); }).catch(() => { if (current) setModelsError("Model suggestions are unavailable. Enter a model ID or use the harness default."); });
    return () => { current = false; };
  }, [launchType, selected?.id, selected?.models?.[harness]?.at, harness, store]);
  const groupHarnesses = [...new Set(drafts.map(draft => draft.harness))], groupHarnessKey = groupHarnesses.join(",");
  useEffect(() => {
    let current = true; setGroupCatalogs({});
    if (launchType === "group" && selected) void Promise.all(groupHarnesses.map(async harness => [harness, await store.models(selected.id, harness)] as const))
      .then(entries => { if (current) setGroupCatalogs(Object.fromEntries(entries)); }).catch(() => {});
    return () => { current = false; };
  }, [launchType, selected?.id, groupHarnessKey, store]);
  useEffect(() => {
    if (launchType !== "group") return;
    setDrafts(current => current.map(draft => {
      if (!draft.autoModel || draft.model) return draft;
      const available = groupCatalogs[draft.harness]?.models ?? [];
      const suggestion = available.find(model => model.isDefault && (draft.harness !== "omp" || !retiredDaybreakAlias(model.id)))?.id ?? (draft.harness === "omp" ? daybreakModel(available) : "");
      return suggestion ? { ...draft, model: suggestion } : draft;
    }));
  }, [launchType, groupCatalogs]);
  useEffect(() => { if (effort && modelInfo?.efforts && !modelInfo.efforts.includes(effort)) setEffort(""); }, [effort, modelInfo]);
  useEffect(() => { const key = `${machine}:${harness}`; if (modelSelection.current !== key) { modelSelection.current = key; setModel(""); setEffort(""); } }, [machine, harness]);
  const chooseMachine = (id: string, automatic = false) => {
    autoMachine.current = automatic;
    if (id !== machine) { setFolder(""); setModel(""); setEffort(""); }
    setMachine(id); const target = state.control.machines.find(value => value.id === id);
    if (!target?.harnesses.includes(harness)) { const next = harnessOrder.find(value => target?.harnesses.includes(value)) ?? "omp"; setHarness(next); setTerminal(next !== "claude"); }
    setDrafts(current => current.map((draft, index) => target?.harnesses.includes(draft.harness) ? draft : { ...draft, harness: harnessOrder.find(value => target?.harnesses.includes(value) && !current.some((other, otherIndex) => otherIndex !== index && other.harness === value)) ?? harnessOrder.find(value => target?.harnesses.includes(value)) ?? "omp" }));
  };
  useEffect(() => {
    const candidates = state.control.machines.filter(value => value.online && value.harnesses.length && (launchType !== "group" || value.groupLaunch));
    if (!machine && candidates.length === 1) chooseMachine(candidates[0]!.id, true);
    else if (machine && autoMachine.current && (candidates.length !== 1 || candidates[0]!.id !== machine)) {
      autoMachine.current = false; setMachine(""); setFolder(""); setModel(""); setEffort("");
    }
  }, [machine, launchType, state.control.machines]);
  const suggestNames = (base: string) => {
    const clean = base.replace(/[^a-zA-Z0-9_-]/g, "-").replace(/^[^a-zA-Z0-9]+/, "").slice(0, 48);
    if (!editedName.current) setName(clean);
    setDrafts(current => current.map(draft => draft.autoName ? { ...draft, name: `${clean || "agent"}-${draft.harness}`.slice(0, 64) } : draft));
  };
  const updateDraft = (key: number, patch: Partial<AgentDraft>) => setDrafts(current => current.map(draft => draft.key === key ? { ...draft, ...patch } : draft));
  return <Modal id="new-agent-dialog" open onOpenChange={open => { if (!open && !busy && !trustBusy) close(); }} title="New agent" description={launchType === "group" ? "Prepare one environment, then launch independent agents in the same checkout." : "Choose a machine, harness and workspace. Your agent stays available for new work."}>
    <Field label="Launch type" htmlFor="agent-type"><select id="agent-type" className="select" value={launchType} disabled={busy || trustBusy || locked} onChange={event => {
      const value = event.target.value; if (value === "review") { docker(); return; } setLaunchType(value as "agent" | "group"); setError("");
      if (value === "group" && selected && !selected.groupLaunch) { autoMachine.current = false; setMachine(""); setFolder(""); }
    }}><option value="agent">Individual agent</option><option value="group">Shared environment · multiple agents</option><option value="review">Docker review pair</option></select></Field>
    <form id="agent-launch-form" onSubmit={event => {
      event.preventDefault(); if (busy || trustBusy || !selected || !canRun || source === "folder" && (!selected.folders || !folder)) return; setBusy(true); setError("");
      const environment = { machineId: machine, ...(groupId ? { groupId } : {}), ...(source === "folder" ? { folder } : repository.trim() ? { repository: repository.trim() } : {}), ...(ref.trim() ? { ref: ref.trim() } : {}), ...(room.trim() ? { room: room.trim() } : {}) };
      const operation = launchType === "group"
        ? store.launchGroup({ ...environment, agents: drafts.map(draft => ({ name: draft.name.trim(), harness: draft.harness, ...(draft.model.trim() ? { model: draft.model.trim() } : {}), ...(draft.effort ? { effort: draft.effort } : {}), ...(draft.prompt.trim() ? { prompt: draft.prompt.trim() } : {}), ...(draft.terminal ? { terminal: true } : {}) })) }).then(result => {
          if (!result.failed.length) { close(); return; }
          setGroupId(result.groupId); setLaunchedNames(current => [...current, ...result.launched.map(value => value.name)]);
          const failed = new Set(result.failed.map(value => value.name)); setDrafts(current => current.filter(value => failed.has(value.name)));
          setError(`${result.launched.length ? `${result.launched.map(value => value.name).join(", ")} launched. ` : ""}${result.failed.map(value => `${value.name}: ${value.error}`).join(" ")}`);
        })
        : store.launch({ ...environment, name: name.trim(), harness, ...(model.trim() ? { model: model.trim() } : {}), ...(effort ? { effort } : {}), ...(prompt.trim() ? { prompt: prompt.trim() } : {}), ...(native && terminal && selected.terminal && selected.terminal !== "none" ? { terminal: true } : {}) }).then(close);
      void operation.then(() => { try { if (repository.trim()) localStorage.setItem("sideband.repositories.v1", JSON.stringify([repository.trim(), ...recent.filter(value => value !== repository.trim())].slice(0, 8))); } catch { /* Optional convenience. */ } }).catch(value => setError(value instanceof Error ? value.message : "Launch failed.")).finally(() => setBusy(false));
    }}>
      <h3 className="mb-3">Environment</h3>
      <Field label="Run on" htmlFor="agent-machine"><select id="agent-machine" autoFocus className="select" required value={machine} disabled={locked} onChange={event => chooseMachine(event.target.value)}><option value="" disabled>Choose a machine</option>{state.control.machines.map(value => <option key={value.id} value={value.id} disabled={!value.online || launchType === "group" && !value.groupLaunch}>{value.name}{!value.online ? " — offline" : ` / ${value.platform}`}{launchType === "group" && value.online && !value.groupLaunch ? " — update required" : ""}</option>)}</select></Field>
      {!selected && <div className="mb-5"><WorkerSetup state={state}/></div>}
      {launchType === "agent" && <><span className="field-label" id="harness-label">Harness</span><RadioGroup.Root id="agent-harness" className="harness-picker" value={harness} onValueChange={value => { setHarness(value as HarnessName); setTerminal(value !== "claude"); }} aria-labelledby="harness-label">{harnessOrder.map(value => <RadioGroup.Item key={value} type="button" className="harness-option" value={value} disabled={!selected?.harnesses.includes(value)}>{value === "omp" ? "oh-my-pi" : value === "claude" ? "Claude" : value === "pi" ? "PI" : "Codex"}{selected && !selected.harnesses.includes(value) && <small>Not installed</small>}</RadioGroup.Item>)}</RadioGroup.Root></>}
      <Field label="Workspace" htmlFor="agent-workspace"><select id="agent-workspace" className="select" value={source} disabled={locked} onChange={event => setSource(event.target.value)}><option value="new">New workspace (empty or clone a repository)</option><option value="folder">Existing folder on the machine</option></select></Field>
      {source === "folder" ? <FolderPicker key={selected?.id ?? "none"} machine={selected} store={store} value={folder} onChange={value => { setFolder(value); suggestNames(value.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) ?? ""); }}/> : <Field label="Repository (optional)" htmlFor="agent-repository" hint="Cloned once for a shared launch. Every agent works in that exact checkout."><input id="agent-repository" className="input" maxLength={2048} disabled={locked} placeholder="Empty workspace or Git URL" list="recent-repositories" value={repository} onChange={event => { setRepository(event.target.value); suggestNames(event.target.value.trim() ? repositoryName(event.target.value) : ""); }}/><datalist id="recent-repositories">{recent.map(value => <option key={value} value={value}/>)}</datalist></Field>}
      <Field label="Room" htmlFor="launch-room" hint="Optional. All agents join this room."><RoomPicker id="launch-room" rooms={allRooms(state)} value={room} onChange={setRoom} disabled={locked}/></Field>
      <details className="advanced-section"><summary><ChevronRight size={14}/>Advanced</summary><Field label="Branch or ref" htmlFor="launch-ref"><input id="launch-ref" className="input" maxLength={256} disabled={locked || source === "folder" || !repository.trim()} value={ref} onChange={event => setRef(event.target.value)} placeholder={source === "new" && repository.trim() ? "Repository default" : "Requires a repository"}/></Field></details>
      {launchType === "agent" ? <>
        <h3 className="mb-3 mt-4">Agent</h3>
        <Field label="Agent name" htmlFor="agent-name"><input id="agent-name" className="input" required maxLength={64} pattern="[a-zA-Z0-9][a-zA-Z0-9_-]*" placeholder="project" value={name} onChange={event => { editedName.current = true; setName(event.target.value); }}/></Field>
        <div className="form-grid"><Field label="Model" htmlFor="launch-model" hint={catalog.error || modelsError || "Leave empty for the harness default."}><input id="launch-model" className="input" maxLength={256} list="launch-models" value={model} onChange={event => { setModel(event.target.value); setEffort(""); }} placeholder="Harness default"/><datalist id="launch-models">{catalog.models.map(value => <option key={value.id} value={value.id}>{value.label}{value.isDefault ? " (default)" : ""}</option>)}</datalist><Button id="refresh-models" className="mt-2" variant="ghost" disabled={!canRun || modelsBusy} onClick={() => { if (!selected) return; setModelsBusy(true); setModelsError(""); void store.refreshModels(selected.id, harness).then(() => store.models(selected.id, harness)).then(setCatalog).catch(value => setModelsError(value instanceof Error ? value.message : "Could not refresh models.")).finally(() => setModelsBusy(false)); }}>{modelsBusy && <Spinner/>}{modelsBusy ? "Fetching models…" : "Refresh models"}</Button></Field>
          <Field label="Reasoning effort" htmlFor="launch-effort"><select id="launch-effort" className="select" value={effort} disabled={reasoning.length === 0} onChange={event => setEffort(event.target.value)}><option value="">Harness default</option>{reasoning.map(value => <option key={value}>{value}</option>)}</select></Field></div>
        <Field label="Local terminal" htmlFor="agent-terminal"><label className="flex items-center gap-2"><input id="agent-terminal" type="checkbox" checked={canRun && native && terminal && !!selected?.terminal && selected.terminal !== "none"} disabled={!canRun || !native || !selected?.terminal || selected.terminal === "none"} onChange={event => setTerminal(event.target.checked)}/>Open {harnessLabel} on the machine</label></Field>
        {canRun && harness === "claude" && native && terminal && source !== "folder" && selected && <ClaudeTrust key={selected.id} machine={selected} store={store} onBusyChange={setTrustBusy}/>}
        <Field label="What should it work on?" htmlFor="launch-prompt"><textarea id="launch-prompt" className="textarea" rows={3} maxLength={16000} value={prompt} onChange={event => setPrompt(event.target.value)} placeholder="Give it a task, or leave this empty and send instructions later."/></Field>
      </> : <>
        <div className="flex items-center justify-between mb-3 mt-4"><div><h3>Agents</h3><p className="field-hint">Independent lifecycle; one shared working tree.</p></div><Button id="add-shared-agent" disabled={locked || drafts.length >= 8 || !selected?.harnesses.length} onClick={() => { const key = draftSequence; setDraftSequence(value => value + 1); const next = harnessOrder.find(value => selected?.harnesses.includes(value) && !drafts.some(draft => draft.harness === value)) ?? harnessOrder.find(value => selected?.harnesses.includes(value)) ?? "omp"; setDrafts(current => [...current, { key, name: `agent-${next}-${key + 1}`, autoName: true, harness: next, model: "", autoModel: true, effort: "", prompt: "", terminal: false }]); }}><Plus size={14}/>Add agent</Button></div>
        {launchedNames.length > 0 && <p className="field-hint mb-3">Already launched: {launchedNames.join(", ")}</p>}
        {drafts.map((draft, index) => <section key={draft.key} className="setup-box mb-3" aria-label={`Agent ${index + 1}`}>
          <div className="flex items-center justify-between mb-3"><strong>Agent {index + 1}</strong>{drafts.length > 2 && !locked && <Button variant="ghost" onClick={() => setDrafts(current => current.filter(value => value.key !== draft.key))}>Remove</Button>}</div>
          <div className="form-grid"><Field label="Name" htmlFor={`group-name-${draft.key}`}><input id={`group-name-${draft.key}`} className="input" required maxLength={64} pattern="[a-zA-Z0-9][a-zA-Z0-9_-]*" value={draft.name} onChange={event => updateDraft(draft.key, { name: event.target.value, autoName: false })}/></Field><Field label="Harness" htmlFor={`group-harness-${draft.key}`}><select id={`group-harness-${draft.key}`} className="select" value={draft.harness} onChange={event => updateDraft(draft.key, { harness: event.target.value as HarnessName, model: "", autoModel: true, effort: "", terminal: false })}>{harnessOrder.map(value => <option key={value} value={value} disabled={!selected?.harnesses.includes(value)}>{value === "omp" ? "OMP" : value === "claude" ? "Claude" : value === "pi" ? "PI" : "Codex"}</option>)}</select></Field></div>
          <div className="form-grid"><Field label="Model" htmlFor={`group-model-${draft.key}`} hint={groupCatalogs[draft.harness]?.models.length ? "Select an available model or enter an exact ID. OMP requires a model when its worker account has no default." : "Harness default. Configure this worker account or enter an exact model ID."}><input id={`group-model-${draft.key}`} className="input" maxLength={256} list={`group-models-${draft.key}`} value={draft.model} onChange={event => updateDraft(draft.key, { model: event.target.value, autoModel: false, effort: "" })} placeholder="Harness default"/><datalist id={`group-models-${draft.key}`}>{(groupCatalogs[draft.harness]?.models ?? []).map(model => <option key={model.id} value={model.id}>{model.label}{model.isDefault ? " (default)" : ""}</option>)}</datalist></Field><Field label="Reasoning effort" htmlFor={`group-effort-${draft.key}`}><input id={`group-effort-${draft.key}`} className="input" maxLength={32} value={draft.effort} onChange={event => updateDraft(draft.key, { effort: event.target.value })} placeholder="Harness default"/></Field></div>
          <Field label="Initial instructions" htmlFor={`group-prompt-${draft.key}`}><textarea id={`group-prompt-${draft.key}`} className="textarea" rows={2} maxLength={16000} value={draft.prompt} onChange={event => updateDraft(draft.key, { prompt: event.target.value })} placeholder="Optional task for this agent."/></Field>
          <label className="flex items-center gap-2"><input type="checkbox" checked={draft.terminal} disabled={!selected?.terminal || selected.terminal === "none" || draft.harness === "claude" && selected.platform !== "win32" && selected.terminal !== "tmux"} onChange={event => updateDraft(draft.key, { terminal: event.target.checked })}/>Open locally on the machine</label>
        </section>)}
      </>}
      {selected && !canRun && <p className="field-hint mb-4" role="status">{launchType === "group" ? "Update this worker for shared-environment launch and choose only installed harnesses." : `${harnessLabel} is not installed on ${selected.name}.`}</p>}
      <p className="field-hint">Agents run unattended, using this machine’s existing harness credentials.</p>
      <ErrorMessage text={error || state.controlError} id="launch-error"/><div className="form-actions"><Button onClick={close} disabled={busy || trustBusy} variant="ghost">Cancel</Button><Button id="agent-launch" variant="primary" type="submit" disabled={busy || trustBusy || !selected || !canRun || source === "folder" && (!folder || !selected.folders) || launchType === "group" && drafts.length < (locked ? 1 : 2)}>{busy ? <Spinner/> : <Plus size={15}/>} {busy ? "Starting…" : locked ? "Retry failed agents" : launchType === "group" ? `Launch ${drafts.length} agents` : "Launch agent"}</Button></div>
    </form>
  </Modal>;
}
export function JoinRoom({ state, store, close }: { state: WorkspaceState; store: BrowserWorkspace; close(): void }) {
  const [name, setName] = useState(""), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const rooms = allRooms(state).filter(room => room.name.toLowerCase().includes(name.toLowerCase())), exact = rooms.find(room => room.name.toLowerCase() === name.trim().toLowerCase());
  const join = (name: string) => { if (busy) return; setBusy(true); setError(""); void store.openRoom(name).then(close).catch(error => setError(error instanceof Error ? error.message : "Could not join.")).finally(() => setBusy(false)); };
  useEffect(() => { void store.refreshRooms(); }, [store]);
  return <Modal id="join-room-dialog" open onOpenChange={open => { if (!open && !busy) close(); }} title="Join a room" description="Join an existing conversation, or create a room for a new project.">
    <form id="join-form" onSubmit={event => { event.preventDefault(); if (name.trim()) join(exact?.id ?? name.trim()); }}><Field label="Room name" htmlFor="room-name"><input autoFocus id="room-name" className="input" value={name} onChange={event => setName(event.target.value)} maxLength={100} placeholder="Find or create a room…" required /></Field>
      <div className="room-choices">{rooms.map(room => <button className="room-choice" type="button" key={room.id} disabled={busy} onClick={() => join(room.id)}><Hash size={15} /><span className="room-choice-copy">{room.name}</span><small>{state.joined.some(joined => joined.id === room.id) ? "Joined" : `${room.members} participants`}</small><ArrowUpRight size={13} /></button>)}</div>
      <ErrorMessage text={error} /><div className="form-actions"><Button onClick={close} variant="ghost" disabled={busy}>Cancel</Button><Button type="submit" variant="primary" disabled={busy || !name.trim()}>{busy ? <Spinner /> : <Hash size={14} />}{exact ? "Join room" : "Create room"}</Button></div>
    </form></Modal>;
}
function MachineList({ state, store }: { state: WorkspaceState; store: BrowserWorkspace }) {
  return <div className="machine-list">{state.control.machines.map(machine => <div key={machine.id}><div className="machine-card"><Monitor size={17} className="text-zinc-500" /><div className="machine-copy"><strong>{machine.name}</strong><small>{machine.platform} · {machine.harnesses.length ? machine.harnesses.join(", ").toUpperCase() : "No supported harness detected"}</small></div><Status state={machine.online ? "on" : "offline"} label /></div>{machine.harnesses.includes("claude") && <ClaudeTrust machine={machine} store={store} />}</div>)}</div>;
}
export function Settings({ state, store, close }: { state: WorkspaceState; store: BrowserWorkspace; close(): void }) {
  const [tab, setTab] = useState("general"), [room, setRoom] = useState(state.joined.find(room => room.id === state.lastRoom)?.name ?? ""), [sender, setSender] = useState(""), [url, setUrl] = useState(""), [error, setError] = useState(""), [busy, setBusy] = useState(false), [toast, setToast] = useState("");
  const [, rerender] = useState(0), output = useRef<HTMLTextAreaElement>(null);
  const notificationAvailable = typeof Notification !== "undefined", secure = window.isSecureContext !== false, permission = notificationAvailable ? Notification.permission : "denied";
  const notificationStatus = !state.identity?.name ? "Connect with a username to receive @mentions." : !secure ? "Desktop notifications need HTTPS or localhost. Mention badges still work." : !notificationAvailable ? "Notifications are unavailable in this browser. Mention badges still work." : permission === "granted" ? "You’ll be notified when someone mentions your username." : permission === "denied" ? "Notifications are blocked. Enable them in your browser’s site settings." : "Get a desktop notification when someone mentions @yourUsername.";
  return <Modal id="settings-dialog" open onOpenChange={open => { if (!open) close(); }} title="Settings" description="Your connection, notifications and room integrations.">
    <Tabs.Root value={tab} onValueChange={value => { setTab(value); setUrl(""); setError(""); setToast(""); }}><Tabs.List className="settings-tabs" aria-label="Settings sections">{["general", "machines", "updates", "webhooks"].map(value => <Tabs.Trigger key={value} value={value} className="button button-ghost">{value.charAt(0).toUpperCase() + value.slice(1)}</Tabs.Trigger>)}</Tabs.List>
    <Tabs.Content value={tab}>
      {tab === "general" && <><div className="settings-section"><h3>Notifications</h3><p id="notification-status">{notificationStatus}</p><Button id="notifications" className="mt-3" disabled={!secure || !notificationAvailable || permission !== "default" || !state.identity?.name} onClick={() => { void Notification.requestPermission().then(() => rerender(value => value + 1)).catch(() => setError("Notifications could not be enabled.")); }}>{permission === "granted" ? <Check size={14} /> : <Activity size={14} />}{permission === "granted" ? "Notifications enabled" : "Enable desktop notifications"}</Button></div>
        <div className="settings-section"><h3>Connection</h3><p>{location.host} · {location.protocol === "https:" ? "HTTPS" : "HTTP (unencrypted)"}</p><p className="mt-2">Signed in as {state.identity ? identityLabel(state.identity) : "guest"}. Your login is remembered in this browser.</p><div className="mt-4 flex flex-wrap gap-2"><Button id="logout" onClick={() => { close(); store.logout(); }}><LogOut size={14} />Disconnect</Button><Button variant="ghost" onClick={() => window.open("/", "_blank", "noopener")}><ArrowUpRight size={14} />Server status</Button></div></div></>}
      {tab === "machines" && <><MachineList state={state} store={store} /><div className="mt-5"><WorkerSetup state={state} /></div></>}
      {tab === "updates" && <Updates state={state} store={store} />}
      {tab === "webhooks" && <form id="webhook-form" onSubmit={event => {
        event.preventDefault(); if (busy || !room.trim()) return; setBusy(true); setUrl(""); setError("");
        void store.webhook(room.trim(), sender.trim()).then(result => setUrl(new URL(result.path, location.origin).href)).catch(error => setError(error instanceof Error ? error.message : "Could not generate URL.")).finally(() => setBusy(false));
      }}><Field label="Destination room" htmlFor="webhook-room"><RoomPicker id="webhook-room" rooms={allRooms(state)} value={room} onChange={value => { setRoom(value); setUrl(""); }} allowNone={false} /></Field>
        <Field label="Sender name" htmlFor="webhook-sender"><input id="webhook-sender" className="input" value={sender} onChange={event => { setSender(event.target.value); setUrl(""); }} required pattern="[a-zA-Z0-9][a-zA-Z0-9_-]*" maxLength={64} placeholder="github" /></Field>
        <p className="field-hint">GitHub events become compact summaries. Other JSON payloads appear as YAML. This URL posts only to the selected room and stays valid until password rotation.</p>
        <Button id="webhook-generate" type="submit" className="mt-4" disabled={busy || !room.trim() || !sender.trim()}>{busy ? <Spinner /> : <Plus size={14} />}Generate URL</Button>
        {url && <div id="webhook-result" className="webhook-result"><Field label="Webhook URL" htmlFor="webhook-url"><textarea ref={output} id="webhook-url" className="textarea" readOnly rows={3} value={url} /></Field><Button id="webhook-copy" onClick={() => {
          if (navigator.clipboard?.writeText) void navigator.clipboard.writeText(url).then(() => setToast("URL copied.")).catch(() => { output.current?.focus(); output.current?.select(); }); else { output.current?.focus(); output.current?.select(); setToast("Select and copy the URL."); }
        }}><Copy size={14} />Copy URL</Button><p className="field-hint">Copy it now. Webhook URLs are not saved.</p></div>}</form>}
    </Tabs.Content></Tabs.Root><ErrorMessage text={error} />{toast && <p className="settings-toast" role="status">{toast}</p>}
  </Modal>;
}
export function RoomAgentActionDialog({ room, agents, store, close, complete }: { room: Room; agents: ManagedAgent[]; store: BrowserWorkspace; close(): void; complete(result: BulkAgentActionResult): void }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const seen = new Set<string>(), units = agents.filter(agent => {
    const key = agent.review ? agent.review.pairId : agent.id;
    if (seen.has(key)) return false; seen.add(key); return true;
  });
  return <Modal id="room-agent-action-dialog" open onOpenChange={open => { if (!open && !busy) close(); }} title={`Stop agents in #${room.name}?`} description="This stops the managed agents currently assigned to this room. Their workspaces and saved harness sessions remain available for Resume all.">
    <form id="room-agent-action-form" onSubmit={event => {
      event.preventDefault(); if (busy) return; setBusy(true); setError("");
      void store.roomAction({ id: room.id, name: room.name }, "stop", agents.map(agent => agent.id)).then(result => { complete(result); close(); }).catch(error => setError(error instanceof Error ? error.message : "Room agents could not be stopped.")).finally(() => setBusy(false));
    }}>
      <ul className="bulk-agent-list">{units.map(agent => <li key={agent.review?.pairId ?? agent.id}><strong>{agent.review ? agent.name.replace(/-(primary|secondary)$/, "") : agent.name}</strong><span>{agent.review ? "Reviewer pair" : `${agent.harness === "omp" ? "OMP" : agent.harness === "pi" ? "PI" : agent.harness === "codex" ? "Codex" : "Claude"} · ${agent.machineName}`}</span></li>)}</ul>
      <ErrorMessage text={error} /><div className="form-actions"><Button variant="ghost" onClick={close} disabled={busy}>Cancel</Button><Button id="room-agents-stop" type="submit" variant="danger" disabled={busy || !units.length}>{busy && <Spinner />}Stop {units.length === 1 ? "agent" : `${units.length} agents`}</Button></div>
    </form>
  </Modal>;
}
export function AgentActionDialog({ mode, agent, state, store, close }: { mode: "room" | "remove"; agent: ManagedAgent; state: WorkspaceState; store: BrowserWorkspace; close(): void }) {
  const [room, setRoom] = useState(agent.room), [busy, setBusy] = useState(false), [error, setError] = useState("");
  return <Modal id="agent-action-dialog" returnFocus='button[aria-label="Agent actions"]' open onOpenChange={open => { if (!open && !busy) close(); }} title={mode === "room" ? "Change room" : agent.review?"Archive review pair?":`${agent.persistent ? "Archive" : agent.online ? "Remove" : "Forget"} ${agent.name}?`} description={mode === "room" ? "The agent leaves its current room and joins the one you choose." : agent.review?"This stops the shared container and archives both reviewers. Their checkout, analysis cache and saved harness sessions stay in Docker volumes for resume.":agent.persistent ? "This stops the agent and moves it to Archived. Its workspace and harness session are kept so you can resume it later, including after restarting the machine." : agent.online ? "This stops the agent and removes it from the list. Its checkout and session files stay on the machine. You won’t be able to resume it from this panel afterward." : `This removes the offline entry. It may still be running on ${agent.machineName}; its runner will shut down when it reconnects to this server. Files stay on the machine.`}>
    <form id="agent-room-form" onSubmit={event => {
      event.preventDefault(); if (busy) return; setBusy(true); setError("");
      void (async () => {
        if (mode === "room") await store.action(agent.id, "room", { room: room.trim() });
        else if (agent.persistent) await store.action(agent.id, "archive");
        else { if (agent.online && !["stopped", "failed"].includes(agent.state)) await store.action(agent.id, "stop"); await store.action(agent.id, "dispose"); }
        close();
      })().catch(error => setError(error instanceof Error ? error.message : "Request failed.")).finally(() => setBusy(false));
    }}>
      {mode === "room" && <Field label="Room" htmlFor="agent-room"><RoomPicker id="agent-room" rooms={allRooms(state)} value={room} onChange={setRoom} /></Field>}
      <ErrorMessage text={error} /><div className="form-actions"><Button variant="ghost" onClick={close} disabled={busy}>Cancel</Button><Button id="agent-room-apply" type="submit" variant={mode === "remove" ? "danger" : "primary"} disabled={busy}>{busy && <Spinner />}{mode === "room" ? "Save room" : agent.review?"Archive pair":agent.persistent ? "Archive agent" : agent.online ? "Remove agent" : "Forget agent"}</Button></div>
    </form></Modal>;
}
export function RenameDialog({ room, agent, store, close }: { room?: Room; agent?: ManagedAgent; store: BrowserWorkspace; close(): void }) {
  const [name, setName] = useState(room?.name ?? agent!.name), [busy, setBusy] = useState(false), [error, setError] = useState("");
  return <Modal id="rename-dialog" open onOpenChange={open => { if (!open && !busy) close(); }} title={room ? "Rename room" : "Rename agent"} description="The ID, history and workspace stay the same. A rename event appears in the room.">
    <form onSubmit={event => { event.preventDefault(); if (busy || !name.trim()) return; setBusy(true); setError("");
      void (room ? store.renameRoom(room.id, name.trim()) : store.action(agent!.id, "rename", { name: name.trim() })).then(close).catch(error => setError(error instanceof Error ? error.message : "Rename failed.")).finally(() => setBusy(false)); }}>
      <Field label="New name" htmlFor="rename-name"><input id="rename-name" className="input" autoFocus required maxLength={room ? 100 : 64} pattern={room ? undefined : "[a-zA-Z0-9][a-zA-Z0-9_-]*"} value={name} onChange={event => setName(event.target.value)} /></Field>
      <ErrorMessage text={error} /><div className="form-actions"><Button variant="ghost" disabled={busy} onClick={close}>Cancel</Button><Button id="rename-apply" variant="primary" type="submit" disabled={busy || !name.trim()}>{busy && <Spinner />}Save name</Button></div>
    </form></Modal>;
}
export function Login({ store, state }: { store: BrowserWorkspace; state: WorkspaceState }) {
  const [key, setKey] = useState(0), saved = store.savedLogin(), busy = state.connection === "connecting";
  return <section id="login-panel" className="login-screen"><div className="login-card"><div className="login-brand"><Brand /></div><h1>Welcome to your workspace</h1><p>Chat with your agents and manage work across machines.<br /><span className="login-host">{location.host}</span></p>
    <form id="login-form" key={key} onSubmit={event => { event.preventDefault(); const data = new FormData(event.currentTarget); void store.login(String(data.get("username") ?? ""), String(data.get("password") ?? "")).catch(() => {}); }}>
      <Field label="Your name" htmlFor="username"><input id="username" name="username" className="input" autoComplete="username" maxLength={64} defaultValue={saved?.name ?? ""} placeholder="How should people know you?" /></Field>
      <Field label="Server password" htmlFor="password"><input id="password" name="password" className="input" type="password" autoComplete="current-password" required defaultValue={saved?.password ?? ""} placeholder="sb1.…" /></Field>
      <ErrorMessage id="login-error" text={state.error} /><Button id="login-button" variant="primary" type="submit" disabled={busy}>{busy ? <Spinner /> : <ArrowUpRight size={16} />}{busy ? "Connecting…" : "Connect to Sideband"}</Button>
      <p className="login-footnote">Your name and password stay in this browser so you can reconnect automatically. HTTP and HTTPS keep separate saved logins.</p>
      <Button id="forget" className="forget-login" variant="ghost" onClick={() => { store.forget(); setKey(value => value + 1); }}>Forget saved login</Button>
    </form></div></section>;
}
