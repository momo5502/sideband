import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
import { useEffect, useRef, useState } from "react";
import * as RadioGroup from "@radix-ui/react-radio-group";
import * as Tabs from "@radix-ui/react-tabs";
import { Activity, ArrowUpRight, Check, ChevronRight, Copy, Folder, Hash, LogOut, Monitor, Plus } from "lucide-react";
import { identityLabel } from "./browser-workspace.js";
import { Button, ErrorMessage, Field, Modal, Spinner } from "./browser-components.js";
import { allRooms, Brand, repositoryName, Status } from "./browser-views.js";
import { Updates } from "./browser-updates.js";
import { WorkflowInput, ReviewerBuildPanel } from "./browser-review.js";
import { NewReviewProfile, EditReviewProfile } from "./browser-review-profile.js";
import { daybreakModel } from "./reviewer-options.js";
function RoomPicker({ rooms, value, onChange, id, allowNone = true }) {
    const [creating, setCreating] = useState(false);
    return _jsxs(_Fragment, { children: [_jsxs("select", { id: id, className: "select", value: creating ? "__new__" : value, onChange: event => { const value = event.target.value; setCreating(value === "__new__"); onChange(value === "__new__" ? "" : value); }, children: [_jsx("option", { value: "", children: allowNone ? "No room" : "Choose a room" }), rooms.map(room => _jsxs("option", { value: room.name, children: ["# ", room.name] }, room.id)), value && !creating && !rooms.some(room => room.name === value) && _jsxs("option", { value: value, children: ["# ", value] }), _jsx("option", { value: "__new__", children: "Create a new room\u2026" })] }), creating && _jsx("input", { autoFocus: true, className: "input room-picker-new", "aria-label": "New room name", placeholder: "New room name", maxLength: 100, value: value, onChange: event => onChange(event.target.value), required: true })] });
}
function CopyCommand({ text }) {
    const [copied, setCopied] = useState(false), input = useRef(null);
    return _jsxs("div", { className: "copy-command", children: [_jsx("input", { className: "input", ref: input, readOnly: true, "aria-label": "Terminal command", value: text, onFocus: event => event.currentTarget.select() }), _jsx(Button, { variant: "outline", icon: true, "aria-label": "Copy command", onClick: () => {
                    if (navigator.clipboard?.writeText)
                        void navigator.clipboard.writeText(text).then(() => setCopied(true)).catch(() => { input.current?.focus(); input.current?.select(); });
                    else {
                        input.current?.focus();
                        input.current?.select();
                    }
                }, children: copied ? _jsx(Check, { size: 15 }) : _jsx(Copy, { size: 15 }) })] });
}
function WorkerSetup({ state }) {
    if (state.control.localOnly)
        return _jsxs("div", { className: "setup-box", children: [_jsx("p", { className: "font-medium text-zinc-300", children: "Local workspace" }), _jsxs("p", { children: ["This server accepts connections only from this machine. Its local worker starts automatically. To connect other machines, stop this run and use ", _jsx("code", { children: "sideband server --host ADDRESS" }), " with appropriate network access."] })] });
    const port = state.control.serverPort ?? 8765;
    const server = `${location.hostname}${port === 443 ? "" : `:${port}`}`;
    return _jsxs("div", { className: "setup-box", children: [_jsx("p", { className: "font-medium text-zinc-300", children: "Connect a machine" }), _jsx("p", { className: "mt-1", children: "On a machine with OMP and Sideband installed, sign in once:" }), _jsx(CopyCommand, { text: `sideband login ${server}` }), _jsx("p", { className: "mt-3", children: "Then keep its worker running:" }), _jsx(CopyCommand, { text: "sideband worker" })] });
}
function ClaudeTrust({ machine, store, onBusyChange }) {
    const [busy, setBusy] = useState(false), [root, setRoot] = useState(""), [error, setError] = useState("");
    return _jsxs("div", { className: "setup-box mb-5", "data-claude-trust": machine.id, children: [_jsx("p", { className: "font-medium text-zinc-300", children: "Claude workspace trust (one-time setup)" }), _jsx("p", { className: "mt-1", children: "Trust all current and future agent folders under this machine's Sideband workspace root. Claude can read, edit and execute files there. This saves the trust decision in Claude's configuration." }), _jsxs(Button, { className: "mt-3", disabled: busy || !machine.online || !!root, onClick: () => {
                    setBusy(true);
                    onBusyChange?.(true);
                    setError("");
                    void store.trustClaude(machine.id).then(result => setRoot(result.root)).catch(error => setError(error instanceof Error ? error.message : "Could not record trust.")).finally(() => { setBusy(false); onBusyChange?.(false); });
                }, children: [busy ? _jsx(Spinner, {}) : root ? _jsx(Check, { size: 14 }) : null, root ? "Workspaces trusted" : busy ? "Recording trust..." : "Trust Claude workspaces"] }), root && _jsxs("p", { className: "field-hint mt-2", role: "status", children: ["Trusted: ", root, ". Start or resume the agent to apply it. An already-open trust prompt still needs local confirmation or a restart."] }), _jsx(ErrorMessage, { text: error })] });
}
function FolderPicker({ machine, store, value, onChange }) {
    const [listing, setListing] = useState(), [busy, setBusy] = useState(false), [error, setError] = useState("");
    const generation = useRef(0);
    useEffect(() => () => { generation.current++; }, []);
    const browse = (path, cursor) => {
        if (!machine?.folders)
            return;
        const current = ++generation.current;
        setBusy(true);
        setError("");
        void store.folders(machine.id, path, cursor).then(result => { if (current === generation.current)
            setListing(result); }).catch(error => { if (current === generation.current)
            setError(error instanceof Error ? error.message : "Could not browse folders."); }).finally(() => { if (current === generation.current)
            setBusy(false); });
    };
    return _jsxs(Field, { label: "Folder on the machine", htmlFor: "agent-folder", hint: "Uses this folder in place. The agent can edit its files; other agents using it share those changes. Archiving keeps the folder.", children: [_jsx("input", { id: "agent-folder", className: "input", value: value, onChange: event => onChange(event.target.value), required: true, maxLength: 4096, placeholder: machine?.platform === "win32" ? "C:\\projects\\my-project" : "/home/user/my-project" }), _jsxs(Button, { id: "browse-folders", className: "mt-2", variant: "outline", disabled: !machine?.online || !machine.folders || busy, onClick: () => browse(value || undefined), children: [busy ? _jsx(Spinner, {}) : _jsx(Monitor, { size: 14 }), "Browse ", machine?.name ?? "machine"] }), !machine?.folders && _jsx("p", { className: "field-hint", children: machine ? "Update this worker to use existing folders." : "Choose a connected machine to browse its folders." }), listing && _jsxs("section", { className: "setup-box mt-3", "aria-label": "Folders on selected machine", children: [_jsx("p", { id: "folder-current", className: "break-all font-mono text-xs", children: listing.path }), _jsxs("div", { className: "flex flex-wrap gap-2 my-2", children: [_jsx(Button, { id: "folder-up", disabled: busy || !listing.parent, onClick: () => browse(listing.parent), children: "Up" }), listing.roots.map(root => _jsx(Button, { disabled: busy, onClick: () => browse(root), children: root }, root)), _jsx(Button, { id: "folder-use", variant: "primary", disabled: busy, onClick: () => { onChange(listing.path); setListing(undefined); generation.current++; }, children: "Use this folder" }), _jsx(Button, { variant: "ghost", onClick: () => { setListing(undefined); generation.current++; setBusy(false); }, children: "Close browser" })] }), _jsxs("div", { className: "folder-list", children: [listing.entries.map(entry => _jsxs("button", { type: "button", className: "folder-item", disabled: busy, "data-folder": entry.path, title: entry.path, onClick: () => browse(entry.path), children: [_jsx(Folder, { size: 17 }), _jsx("span", { children: entry.name }), _jsx(ChevronRight, { size: 14 })] }, entry.path)), !listing.entries.length && _jsx("p", { className: "field-hint", children: "No accessible subfolders." })] }), listing.next && _jsx(Button, { id: "folder-next", disabled: busy, onClick: () => browse(listing.path, listing.next), children: "Next folders" }), listing.partial && _jsx("p", { className: "field-hint", children: "Some linked folders could not be checked. You can enter their path directly." })] }), _jsx(ErrorMessage, { text: error })] });
}
export function NewAgent(props) {
    const [review, setReview] = useState(!!props.reviewOnly || !!props.initial?.review);
    return review ? _jsx(NewReviewPair, { ...props, individual: () => setReview(false) }) : _jsx(NewHostAgent, { ...props, docker: () => setReview(true) });
}
function NewReviewPair({ state, store, close, individual, initial }) {
    const [machine, setMachine] = useState(() => state.control.machines.find(row => row.online && (row.reviewProfiles || row.dockerReviews?.length))?.id ?? ""), [profile, setProfile] = useState(initial?.review?.profile ?? "");
    const [room, setRoom] = useState(initial?.room ?? state.joined.find(row => row.id === state.lastRoom)?.name ?? ""), [busy, setBusy] = useState(false), [error, setError] = useState("");
    const selected = state.control.machines.find(row => row.id === machine && row.online), profiles = selected?.dockerReviews ?? [], chosen = profiles.some(row => row.id === profile) ? profile : profiles[0]?.id ?? "";
    const [workflow, setWorkflow] = useState(""), [models, setModels] = useState(), [model, setModel] = useState(""), [modelError, setModelError] = useState("");
    const [creatingProfile, setCreatingProfile] = useState(false), [editingProfile, setEditingProfile] = useState(false);
    const [name, setName] = useState(initial?.name.replace(/-(primary|secondary)$/, "") ?? ""), [repository, setRepository] = useState(initial?.repository ?? ""), [primaryModel, setPrimaryModel] = useState("opus"), [prompt, setPrompt] = useState("");
    const ready = profiles.find(row => row.id === chosen)?.ready !== false;
    useEffect(() => { let active = true; setModels(undefined); setModel(""); setModelError(""); if (selected?.reviewSetup && chosen && ready)
        void store.reviewerModels(machine, chosen).then(catalog => { if (active) {
            setModels(catalog);
            setModel(previous => previous || daybreakModel(catalog.models) || "");
        } }).catch(error => { if (active)
            setModelError(error.message); }); return () => { active = false; }; }, [machine, chosen, ready, selected?.reviewSetup, store]);
    useEffect(() => { if (initial?.review)
        void store.reviewWorkflow(initial.id).then(document => setWorkflow(document.text)).catch(() => { }); }, [initial?.id, store]);
    useEffect(() => { if (!machine) {
        const first = state.control.machines.find(row => row.online && (row.reviewProfiles || row.dockerReviews?.length));
        if (first)
            setMachine(first.id);
    } }, [machine, state.control.machines]);
    if (editingProfile && selected && chosen)
        return _jsx(EditReviewProfile, { machine: selected, profileId: chosen, store: store, close: () => setEditingProfile(false) }, selected.id);
    if (creatingProfile && selected)
        return _jsx(NewReviewProfile, { machine: selected, store: store, close: () => setCreatingProfile(false), saved: profile => { setProfile(profile.id); setCreatingProfile(false); } }, selected.id);
    return _jsxs(Modal, { id: "new-review-dialog", open: true, onOpenChange: open => { if (!open && !busy)
            close(); }, title: "New Docker review pair", description: "Claude Code and OMP share one checkout and analysis cache. Stop, resume and archive apply to the whole pair.", children: [_jsx(Field, { label: "Launch type", htmlFor: "review-type", children: _jsxs("select", { id: "review-type", className: "select", value: "review", disabled: busy, onChange: () => individual(), children: [_jsx("option", { value: "agent", children: "Individual agent" }), _jsx("option", { value: "review", children: "Docker review pair" })] }) }), _jsxs("form", { id: "review-launch-form", onSubmit: event => {
                    event.preventDefault();
                    if (busy || !selected || !chosen || !room.trim())
                        return;
                    const form = new FormData(event.currentTarget);
                    setBusy(true);
                    setError("");
                    void store.launchReview({ machineId: machine, profile: chosen, name: String(form.get("name") ?? "").trim(), room: room.trim(), repository: String(form.get("repository") ?? "").trim(), workflow,
                        ...(form.get("primaryModel") ? { primaryModel: String(form.get("primaryModel")).trim() } : {}), ...(form.get("secondaryModel") ? { secondaryModel: String(form.get("secondaryModel")).trim() } : {}), ...(form.get("prompt") ? { prompt: String(form.get("prompt")).trim() } : {}),
                    }).then(close).catch(error => setError(error instanceof Error ? error.message : "Review launch failed.")).finally(() => setBusy(false));
                }, children: [_jsx(Field, { label: "Run on", htmlFor: "review-machine", children: _jsxs("select", { id: "review-machine", className: "select", required: true, value: machine, onChange: event => { setMachine(event.target.value); setProfile(""); }, children: [_jsx("option", { value: "", disabled: true, children: "Choose a machine" }), state.control.machines.map(row => _jsxs("option", { value: row.id, disabled: !row.online, children: [row.name, !row.online ? " — offline" : ""] }, row.id))] }) }), _jsx(Field, { label: "Review profile", htmlFor: "review-profile", hint: "The worker profile supplies credentials and resource limits. You supply the workflow below.", children: _jsxs("select", { id: "review-profile", className: "select", required: true, value: chosen, disabled: !profiles.length, onChange: event => setProfile(event.target.value), children: [!profiles.length && _jsx("option", { value: "", children: "No Docker review profile configured" }), profiles.map(row => _jsxs("option", { value: row.id, children: [row.label, row.ready === false ? " — image needs building" : ""] }, row.id))] }) }), selected?.reviewProfileEdit && chosen && _jsx(Button, { id: "review-profile-edit", className: "mb-4", onClick: () => setEditingProfile(true), children: "Edit selected profile" }), selected && chosen && _jsx(ReviewerBuildPanel, { machine: selected, profile: chosen, store: store }), selected?.reviewProfiles ? _jsx(Button, { id: "review-profile-create", className: "mb-4", disabled: busy || profiles.length >= 8, onClick: () => setCreatingProfile(true), children: "Create review profile" }) : selected && _jsxs("p", { className: "field-hint mb-4", children: ["Update this worker to create profiles here, or configure docker-reviews.json in its directory. ", _jsx("a", { href: "https://github.com/momo5502/sideband/blob/main/containers/reviewer/README.md", target: "_blank", rel: "noreferrer", children: "Setup instructions" })] }), _jsx(Field, { label: "Pair name", htmlFor: "review-name", hint: "Creates NAME-primary and NAME-secondary.", children: _jsx("input", { id: "review-name", className: "input", name: "name", required: true, maxLength: 50, pattern: "[a-zA-Z0-9][a-zA-Z0-9_-]*", value: name, onChange: event => setName(event.target.value), placeholder: "review" }) }), _jsx(Field, { label: "Repository", htmlFor: "review-repository", hint: "HTTPS URL. Only primary prepares and changes the shared checkout.", children: _jsx("input", { id: "review-repository", className: "input", name: "repository", type: "url", required: true, maxLength: 2048, value: repository, onChange: event => setRepository(event.target.value), placeholder: "https://github.com/owner/repository.git" }) }), _jsx(Field, { label: "Room", htmlFor: "review-room", children: _jsx(RoomPicker, { id: "review-room", rooms: allRooms(state), value: room, onChange: setRoom, allowNone: false }) }), _jsx(WorkflowInput, { value: workflow, onChange: setWorkflow }), _jsxs("div", { className: "form-grid", children: [_jsx(Field, { label: "Claude model", htmlFor: "review-primary-model", hint: "opus follows the latest Opus available to your Claude Code account.", children: _jsx("input", { id: "review-primary-model", name: "primaryModel", className: "input", maxLength: 256, value: primaryModel, onChange: event => setPrimaryModel(event.target.value), required: true }) }), _jsxs(Field, { label: "OMP model", htmlFor: "review-secondary-model", hint: modelError || (!model && models ? "Daybreak Blue was not found. Choose an available model or enter its exact selector." : "Daybreak Blue is selected from this profile’s available catalog. You can override it."), children: [_jsx("input", { id: "review-secondary-model", name: "secondaryModel", className: "input", maxLength: 256, placeholder: "provider/model", list: "review-omp-models", value: model, onChange: event => setModel(event.target.value), required: true }), _jsx("datalist", { id: "review-omp-models", children: models?.models.map(model => _jsx("option", { value: model.id, children: model.label }, model.id)) })] })] }), _jsx(Field, { label: "Initial instructions (optional)", htmlFor: "review-prompt", children: _jsx("textarea", { id: "review-prompt", name: "prompt", value: prompt, onChange: event => setPrompt(event.target.value), className: "textarea", rows: 3, maxLength: 16000, placeholder: "Leave empty to wait for messages in the review room." }) }), _jsx(ErrorMessage, { text: error }), _jsxs("div", { className: "form-actions", children: [_jsx(Button, { variant: "ghost", onClick: close, disabled: busy, children: "Cancel" }), _jsxs(Button, { id: "review-launch", type: "submit", variant: "primary", disabled: busy || !selected?.reviewSetup || !chosen || !room.trim() || !workflow.trim() || new TextEncoder().encode(workflow).length > 61440 || !model.trim() || !ready, children: [busy ? _jsx(Spinner, {}) : _jsx(Plus, { size: 15 }), "Launch review pair"] })] })] })] });
}
function NewHostAgent({ state, store, close, initial, docker }) {
    const [source, setSource] = useState(initial?.folder ? "folder" : "new"), [folder, setFolder] = useState(initial?.folder ?? "");
    const [repository, setRepository] = useState(initial?.repository ?? ""), [name, setName] = useState(() => {
        return initial?.name ?? "";
    }), [room, setRoom] = useState(initial?.room ?? state.joined.find(room => room.id === state.lastRoom)?.name ?? "");
    const harnessOrder = ["omp", "codex", "claude", "pi"];
    const [machine, setMachine] = useState(() => {
        if (initial?.folder)
            return initial.machineId;
        const online = state.control.machines.filter(machine => machine.online);
        return online.find(machine => machine.id === initial?.machineId)?.id ?? online.find(machine => machine.name === initial?.machineName)?.id ??
            online.find(machine => initial ? machine.harnesses.includes(initial.harness) : machine.harnesses.length > 0)?.id ?? online[0]?.id ?? "";
    });
    const [harness, setHarness] = useState(() => initial?.harness ?? harnessOrder.find(name => state.control.machines.find(candidate => candidate.id === machine)?.harnesses.includes(name)) ?? "omp");
    const harnessLabel = { omp: "OMP", codex: "Codex", claude: "Claude", pi: "PI" }[harness];
    const [busy, setBusy] = useState(false), [trustBusy, setTrustBusy] = useState(false), [error, setError] = useState("");
    const editedName = useRef(false);
    const [terminal, setTerminal] = useState(initial ? initial.terminal === true : harness !== "claude");
    const selected = state.control.machines.find(candidate => candidate.online && candidate.id === machine), canRun = !!selected?.harnesses.includes(harness);
    const [model, setModel] = useState(initial?.model ?? ""), [effort, setEffort] = useState(initial?.effort ?? ""), [catalog, setCatalog] = useState({ models: [], at: 0 }), [modelsBusy, setModelsBusy] = useState(false), [modelsError, setModelsError] = useState("");
    const modelInfo = catalog.models.find(candidate => candidate.id === model || !model && candidate.isDefault);
    const reasoning = modelInfo?.efforts ?? (harness === "pi" ? ["off", "minimal", "low", "medium", "high", "xhigh"] : harness === "claude" ? ["low", "medium", "high", "xhigh", "max"] : ["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto", ...(harness === "codex" ? ["ultra"] : [])]);
    useEffect(() => {
        let current = true;
        setCatalog({ models: [], at: 0 });
        setModelsError("");
        setModelsBusy(false);
        if (selected && canRun)
            void store.models(selected.id, harness).then(value => { if (current)
                setCatalog(value); }).catch(() => { if (current)
                setModelsError("Model suggestions are unavailable. Enter a model ID or use the harness default."); });
        return () => { current = false; };
    }, [selected?.id, canRun, harness, selected?.models?.[harness]?.at, store]);
    useEffect(() => { if (effort && modelInfo?.efforts && !modelInfo.efforts.includes(effort))
        setEffort(""); }, [modelInfo, effort]);
    const modelSelection = useRef(`${machine}:${harness}`);
    useEffect(() => { const key = `${machine}:${harness}`; if (modelSelection.current !== key) {
        modelSelection.current = key;
        setModel("");
        setEffort("");
    } }, [machine, harness]);
    const native = harness !== "claude" || selected?.platform === "win32" || selected?.terminal === "tmux";
    const [recent] = useState(() => { try {
        const values = JSON.parse(localStorage.getItem("sideband.repositories.v1") ?? "[]");
        return Array.isArray(values) ? values.filter(value => typeof value === "string").slice(0, 8) : [];
    }
    catch {
        return [];
    } });
    const chooseMachine = (id) => {
        if (id !== machine) {
            setFolder("");
            setModel("");
            setEffort("");
        }
        setMachine(id);
        const target = state.control.machines.find(candidate => candidate.id === id);
        if (!target?.harnesses.includes(harness)) {
            const next = harnessOrder.find(name => target?.harnesses.includes(name)) ?? "omp";
            setHarness(next);
            setTerminal(next !== "claude");
        }
    };
    useEffect(() => {
        if (machine || initial?.folder)
            return;
        const online = state.control.machines.filter(machine => machine.online);
        const candidate = online.find(machine => machine.harnesses.length > 0) ?? online[0];
        if (candidate)
            chooseMachine(candidate.id);
    }, [machine, harness, state.control.machines, initial?.folder]);
    const suggestName = (value) => {
        if (editedName.current)
            return;
        setName(value.replace(/[^a-zA-Z0-9_-]/g, "-").replace(/^[^a-zA-Z0-9]+/, "").slice(0, 55));
    };
    return _jsxs(Modal, { id: "new-agent-dialog", open: true, onOpenChange: open => { if (!open && !busy && !trustBusy)
            close(); }, title: "New agent", description: "Choose a machine, harness and workspace. Your agent stays available for new work.", children: [_jsx(Field, { label: "Launch type", htmlFor: "agent-type", children: _jsxs("select", { id: "agent-type", className: "select", value: "agent", disabled: busy || trustBusy, onChange: () => docker(), children: [_jsx("option", { value: "agent", children: "Individual agent" }), _jsx("option", { value: "review", children: "Docker review pair" })] }) }), _jsxs("form", { id: "agent-launch-form", onSubmit: event => {
                    event.preventDefault();
                    if (busy || trustBusy || !selected || !canRun || source === "folder" && (!selected.folders || !folder))
                        return;
                    setBusy(true);
                    setError("");
                    const form = new FormData(event.currentTarget);
                    const spec = { machineId: machine, ...(source === "folder" ? { folder } : repository.trim() ? { repository: repository.trim() } : {}), name: name.trim(), harness };
                    if (native && terminal && selected.terminal && selected.terminal !== "none")
                        spec.terminal = true;
                    for (const key of ["ref", "model", "effort", "prompt"]) {
                        const value = String(form.get(key) ?? "").trim();
                        if (value)
                            spec[key] = value;
                    }
                    if (room.trim())
                        spec.room = room.trim();
                    void store.launch(spec).then(() => { try {
                        if (spec.repository)
                            localStorage.setItem("sideband.repositories.v1", JSON.stringify([spec.repository, ...recent.filter(value => value !== spec.repository)].slice(0, 8)));
                    }
                    catch { /* Optional convenience. */ } close(); })
                        .catch(error => setError(error instanceof Error ? error.message : "Launch failed.")).finally(() => setBusy(false));
                }, children: [_jsx(Field, { label: "Run on", htmlFor: "agent-machine", children: _jsxs("select", { id: "agent-machine", autoFocus: true, className: "select", required: true, value: machine, onChange: event => chooseMachine(event.target.value), children: [_jsx("option", { value: "", disabled: true, children: "Choose a machine" }), state.control.machines.map(candidate => _jsxs("option", { value: candidate.id, disabled: !candidate.online, children: [candidate.name, !candidate.online ? " - offline" : ` / ${candidate.platform}`] }, candidate.id))] }) }), !selected && _jsx("div", { className: "mb-5", children: _jsx(WorkerSetup, { state: state }) }), _jsx("span", { className: "field-label", id: "harness-label", children: "Harness" }), _jsx(RadioGroup.Root, { id: "agent-harness", className: "harness-picker", value: harness, onValueChange: value => { setHarness(value); setTerminal(value !== "claude"); }, "aria-labelledby": "harness-label", children: ["omp", "claude", "codex", "pi"].map(name => _jsxs(RadioGroup.Item, { type: "button", className: "harness-option", value: name, disabled: !selected?.harnesses.includes(name), children: [name === "omp" ? "oh-my-pi" : name === "claude" ? "Claude" : name === "pi" ? "PI" : "Codex", selected && !selected.harnesses.includes(name) && _jsx("small", { children: "Not installed" })] }, name)) }), selected && !canRun && _jsx("p", { className: "field-hint mb-4", role: "status", children: selected.harnesses.length ? `${harnessLabel} is not installed on ${selected.name}. Choose an installed harness, or install one and restart its worker.` : `No supported harness is installed on ${selected.name}. Install one and restart its worker.` }), _jsx(Field, { label: "Workspace", htmlFor: "agent-workspace", children: _jsxs("select", { id: "agent-workspace", className: "select", value: source, onChange: event => setSource(event.target.value), children: [_jsx("option", { value: "new", children: "New workspace (empty or clone a repository)" }), _jsx("option", { value: "folder", children: "Existing folder on the machine" })] }) }), source === "folder" ? _jsx(FolderPicker, { machine: selected, store: store, value: folder, onChange: value => { setFolder(value); suggestName(value.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) ?? ""); } }, selected?.id ?? "none") : _jsxs(Field, { label: "Repository (optional)", htmlFor: "agent-repository", hint: "Leave empty for a new workspace, or enter an HTTPS or SSH Git URL.", children: [_jsx("input", { id: "agent-repository", className: "input", maxLength: 2048, placeholder: "Empty workspace or Git URL", list: "recent-repositories", value: repository, onChange: event => {
                                    const repository = event.target.value;
                                    setRepository(repository);
                                    suggestName(repository.trim() ? repositoryName(repository) : "");
                                } }), _jsx("datalist", { id: "recent-repositories", children: recent.map(value => _jsx("option", { value: value }, value)) })] }), _jsx(Field, { label: "Agent name", htmlFor: "agent-name", children: _jsx("input", { id: "agent-name", className: "input", required: true, maxLength: 64, pattern: "[a-zA-Z0-9][a-zA-Z0-9_-]*", placeholder: "project", value: name, onChange: event => { editedName.current = true; setName(event.target.value); } }) }), _jsxs("div", { className: "form-grid", children: [_jsxs(Field, { label: "Model", htmlFor: "launch-model", hint: catalog.error || modelsError || "Search available models or enter a custom model ID. Leave empty for the harness default.", children: [_jsx("input", { id: "launch-model", className: "input", name: "model", maxLength: 256, list: "launch-models", value: model, onChange: event => { setModel(event.target.value); setEffort(""); }, placeholder: "Harness default" }), _jsx("datalist", { id: "launch-models", children: catalog.models.map(model => _jsxs("option", { value: model.id, children: [model.label, model.isDefault ? " (default)" : ""] }, model.id)) }), _jsxs(Button, { id: "refresh-models", className: "mt-2", variant: "ghost", disabled: !canRun || modelsBusy, onClick: () => { if (!selected || !canRun)
                                            return; const id = selected.id, query = `${id}:${harness}`; setModelsBusy(true); setModelsError(""); void store.refreshModels(id, harness).then(() => store.models(id, harness)).then(value => { if (modelSelection.current === query)
                                            setCatalog(value); }).catch(error => { if (modelSelection.current === query)
                                            setModelsError(error instanceof Error ? error.message : "Could not refresh models."); }).finally(() => { if (modelSelection.current === query)
                                            setModelsBusy(false); }); }, children: [modelsBusy && _jsx(Spinner, {}), modelsBusy ? "Fetching models..." : "Refresh models"] })] }), _jsx(Field, { label: "Reasoning effort", htmlFor: "launch-effort", hint: modelInfo?.defaultEffort ? `Default: ${modelInfo.defaultEffort}` : modelInfo?.efforts?.length === 0 ? "This model does not offer reasoning levels." : undefined, children: _jsxs("select", { id: "launch-effort", className: "select", name: "effort", value: effort, disabled: reasoning.length === 0, onChange: event => setEffort(event.target.value), children: [_jsx("option", { value: "", children: "Harness default" }), reasoning.map(value => _jsx("option", { children: value }, value))] }) })] }), _jsx(Field, { label: "Local terminal", htmlFor: "agent-terminal", hint: !native ? "Native Claude control needs Windows or tmux. Background mode supports all web controls." : harness === "claude" ? "Experimental console input. Complete startup/trust prompts locally. Avoid local typing while sending from the web panel. Background mode is more reliable." : selected?.terminal === "window" ? `Opens the normal ${harnessLabel} terminal on ${selected.name}. Uncheck to run in the background.` : selected?.terminal === "tmux" ? `Starts ${harnessLabel} in tmux. The agent output shows the local attach command.` : "Background only. Update the worker or install a terminal launcher to open locally.", children: _jsxs("label", { className: "flex items-center gap-2", children: [_jsx("input", { id: "agent-terminal", type: "checkbox", checked: canRun && native && terminal && !!selected?.terminal && selected.terminal !== "none", disabled: !canRun || !native || !selected?.terminal || selected.terminal === "none", onChange: event => setTerminal(event.target.checked) }), "Open ", harnessLabel, " on the machine", harness === "claude" ? " (experimental)" : ""] }) }), canRun && harness === "claude" && native && terminal && source !== "folder" && selected && _jsx(ClaudeTrust, { machine: selected, store: store, onBusyChange: setTrustBusy }, selected.id), canRun && harness === "claude" && native && terminal && source === "folder" && _jsx("p", { className: "field-hint mb-4", children: "Claude may ask you to trust this existing folder in its terminal. Trusting Sideband workspaces does not cover folders elsewhere." }), _jsx(Field, { label: "Room", htmlFor: "launch-room", hint: "Optional. The agent joins this room automatically.", children: _jsx(RoomPicker, { id: "launch-room", rooms: allRooms(state), value: room, onChange: setRoom }) }), _jsx(Field, { label: "What should it work on?", htmlFor: "launch-prompt", children: _jsx("textarea", { id: "launch-prompt", className: "textarea", name: "prompt", rows: 3, maxLength: 16000, defaultValue: initial?.prompt ?? "", placeholder: "Give it a task, or leave this empty and send instructions later." }) }), _jsxs("details", { className: "advanced-section", children: [_jsxs("summary", { children: [_jsx(ChevronRight, { size: 14 }), "Advanced"] }), _jsx(Field, { label: "Branch or ref", htmlFor: "launch-ref", children: _jsx("input", { id: "launch-ref", className: "input", name: "ref", maxLength: 256, disabled: source === "folder" || !repository.trim(), defaultValue: initial?.ref ?? "", placeholder: source !== "folder" && repository.trim() ? "Repository default" : "Requires a repository" }) }), _jsx("p", { className: "field-hint", children: "Agents run unattended, using this machine\u2019s existing harness credentials." })] }), _jsx(ErrorMessage, { text: error || state.controlError, id: "launch-error" }), _jsxs("div", { className: "form-actions", children: [_jsx(Button, { onClick: close, disabled: busy || trustBusy, variant: "ghost", children: "Cancel" }), _jsxs(Button, { id: "agent-launch", variant: "primary", type: "submit", disabled: busy || trustBusy || !selected || !canRun || source === "folder" && (!folder || !selected.folders), children: [busy ? _jsx(Spinner, {}) : _jsx(Plus, { size: 15 }), busy ? "Starting…" : "Launch agent"] })] })] })] });
}
export function JoinRoom({ state, store, close }) {
    const [name, setName] = useState(""), [busy, setBusy] = useState(false), [error, setError] = useState("");
    const rooms = allRooms(state).filter(room => room.name.toLowerCase().includes(name.toLowerCase())), exact = rooms.find(room => room.name.toLowerCase() === name.trim().toLowerCase());
    const join = (name) => { if (busy)
        return; setBusy(true); setError(""); void store.openRoom(name).then(close).catch(error => setError(error instanceof Error ? error.message : "Could not join.")).finally(() => setBusy(false)); };
    useEffect(() => { void store.refreshRooms(); }, [store]);
    return _jsx(Modal, { id: "join-room-dialog", open: true, onOpenChange: open => { if (!open && !busy)
            close(); }, title: "Join a room", description: "Join an existing conversation, or create a room for a new project.", children: _jsxs("form", { id: "join-form", onSubmit: event => { event.preventDefault(); if (name.trim())
                join(exact?.id ?? name.trim()); }, children: [_jsx(Field, { label: "Room name", htmlFor: "room-name", children: _jsx("input", { autoFocus: true, id: "room-name", className: "input", value: name, onChange: event => setName(event.target.value), maxLength: 100, placeholder: "Find or create a room\u2026", required: true }) }), _jsx("div", { className: "room-choices", children: rooms.map(room => _jsxs("button", { className: "room-choice", type: "button", disabled: busy, onClick: () => join(room.id), children: [_jsx(Hash, { size: 15 }), _jsx("span", { className: "room-choice-copy", children: room.name }), _jsx("small", { children: state.joined.some(joined => joined.id === room.id) ? "Joined" : `${room.members} participants` }), _jsx(ArrowUpRight, { size: 13 })] }, room.id)) }), _jsx(ErrorMessage, { text: error }), _jsxs("div", { className: "form-actions", children: [_jsx(Button, { onClick: close, variant: "ghost", disabled: busy, children: "Cancel" }), _jsxs(Button, { type: "submit", variant: "primary", disabled: busy || !name.trim(), children: [busy ? _jsx(Spinner, {}) : _jsx(Hash, { size: 14 }), exact ? "Join room" : "Create room"] })] })] }) });
}
function MachineList({ state, store }) {
    return _jsx("div", { className: "machine-list", children: state.control.machines.map(machine => _jsxs("div", { children: [_jsxs("div", { className: "machine-card", children: [_jsx(Monitor, { size: 17, className: "text-zinc-500" }), _jsxs("div", { className: "machine-copy", children: [_jsx("strong", { children: machine.name }), _jsxs("small", { children: [machine.platform, " \u00B7 ", machine.harnesses.length ? machine.harnesses.join(", ").toUpperCase() : "No supported harness detected"] })] }), _jsx(Status, { state: machine.online ? "on" : "offline", label: true })] }), machine.harnesses.includes("claude") && _jsx(ClaudeTrust, { machine: machine, store: store })] }, machine.id)) });
}
export function Settings({ state, store, close }) {
    const [tab, setTab] = useState("general"), [room, setRoom] = useState(state.joined.find(room => room.id === state.lastRoom)?.name ?? ""), [sender, setSender] = useState(""), [url, setUrl] = useState(""), [error, setError] = useState(""), [busy, setBusy] = useState(false), [toast, setToast] = useState("");
    const [, rerender] = useState(0), output = useRef(null);
    const notificationAvailable = typeof Notification !== "undefined", secure = window.isSecureContext !== false, permission = notificationAvailable ? Notification.permission : "denied";
    const notificationStatus = !state.identity?.name ? "Connect with a username to receive @mentions." : !secure ? "Desktop notifications need HTTPS or localhost. Mention badges still work." : !notificationAvailable ? "Notifications are unavailable in this browser. Mention badges still work." : permission === "granted" ? "You’ll be notified when someone mentions your username." : permission === "denied" ? "Notifications are blocked. Enable them in your browser’s site settings." : "Get a desktop notification when someone mentions @yourUsername.";
    return _jsxs(Modal, { id: "settings-dialog", open: true, onOpenChange: open => { if (!open)
            close(); }, title: "Settings", description: "Your connection, notifications and room integrations.", children: [_jsxs(Tabs.Root, { value: tab, onValueChange: value => { setTab(value); setUrl(""); setError(""); setToast(""); }, children: [_jsx(Tabs.List, { className: "settings-tabs", "aria-label": "Settings sections", children: ["general", "machines", "updates", "webhooks"].map(value => _jsx(Tabs.Trigger, { value: value, className: "button button-ghost", children: value.charAt(0).toUpperCase() + value.slice(1) }, value)) }), _jsxs(Tabs.Content, { value: tab, children: [tab === "general" && _jsxs(_Fragment, { children: [_jsxs("div", { className: "settings-section", children: [_jsx("h3", { children: "Notifications" }), _jsx("p", { id: "notification-status", children: notificationStatus }), _jsxs(Button, { id: "notifications", className: "mt-3", disabled: !secure || !notificationAvailable || permission !== "default" || !state.identity?.name, onClick: () => { void Notification.requestPermission().then(() => rerender(value => value + 1)).catch(() => setError("Notifications could not be enabled.")); }, children: [permission === "granted" ? _jsx(Check, { size: 14 }) : _jsx(Activity, { size: 14 }), permission === "granted" ? "Notifications enabled" : "Enable desktop notifications"] })] }), _jsxs("div", { className: "settings-section", children: [_jsx("h3", { children: "Connection" }), _jsxs("p", { children: [location.host, " \u00B7 ", location.protocol === "https:" ? "HTTPS" : "HTTP (unencrypted)"] }), _jsxs("p", { className: "mt-2", children: ["Signed in as ", state.identity ? identityLabel(state.identity) : "guest", ". Your login is remembered in this browser."] }), _jsxs("div", { className: "mt-4 flex flex-wrap gap-2", children: [_jsxs(Button, { id: "logout", onClick: () => { close(); store.logout(); }, children: [_jsx(LogOut, { size: 14 }), "Disconnect"] }), _jsxs(Button, { variant: "ghost", onClick: () => window.open("/", "_blank", "noopener"), children: [_jsx(ArrowUpRight, { size: 14 }), "Server status"] })] })] })] }), tab === "machines" && _jsxs(_Fragment, { children: [_jsx(MachineList, { state: state, store: store }), _jsx("div", { className: "mt-5", children: _jsx(WorkerSetup, { state: state }) })] }), tab === "updates" && _jsx(Updates, { state: state, store: store }), tab === "webhooks" && _jsxs("form", { id: "webhook-form", onSubmit: event => {
                                    event.preventDefault();
                                    if (busy || !room.trim())
                                        return;
                                    setBusy(true);
                                    setUrl("");
                                    setError("");
                                    void store.webhook(room.trim(), sender.trim()).then(result => setUrl(new URL(result.path, location.origin).href)).catch(error => setError(error instanceof Error ? error.message : "Could not generate URL.")).finally(() => setBusy(false));
                                }, children: [_jsx(Field, { label: "Destination room", htmlFor: "webhook-room", children: _jsx(RoomPicker, { id: "webhook-room", rooms: allRooms(state), value: room, onChange: value => { setRoom(value); setUrl(""); }, allowNone: false }) }), _jsx(Field, { label: "Sender name", htmlFor: "webhook-sender", children: _jsx("input", { id: "webhook-sender", className: "input", value: sender, onChange: event => { setSender(event.target.value); setUrl(""); }, required: true, pattern: "[a-zA-Z0-9][a-zA-Z0-9_-]*", maxLength: 64, placeholder: "github" }) }), _jsx("p", { className: "field-hint", children: "GitHub events become compact summaries. Other JSON payloads appear as YAML. This URL posts only to the selected room and stays valid until password rotation." }), _jsxs(Button, { id: "webhook-generate", type: "submit", className: "mt-4", disabled: busy || !room.trim() || !sender.trim(), children: [busy ? _jsx(Spinner, {}) : _jsx(Plus, { size: 14 }), "Generate URL"] }), url && _jsxs("div", { id: "webhook-result", className: "webhook-result", children: [_jsx(Field, { label: "Webhook URL", htmlFor: "webhook-url", children: _jsx("textarea", { ref: output, id: "webhook-url", className: "textarea", readOnly: true, rows: 3, value: url }) }), _jsxs(Button, { id: "webhook-copy", onClick: () => {
                                                    if (navigator.clipboard?.writeText)
                                                        void navigator.clipboard.writeText(url).then(() => setToast("URL copied.")).catch(() => { output.current?.focus(); output.current?.select(); });
                                                    else {
                                                        output.current?.focus();
                                                        output.current?.select();
                                                        setToast("Select and copy the URL.");
                                                    }
                                                }, children: [_jsx(Copy, { size: 14 }), "Copy URL"] }), _jsx("p", { className: "field-hint", children: "Copy it now. Webhook URLs are not saved." })] })] })] })] }), _jsx(ErrorMessage, { text: error }), toast && _jsx("p", { className: "settings-toast", role: "status", children: toast })] });
}
export function RoomAgentActionDialog({ room, agents, store, close, complete }) {
    const [busy, setBusy] = useState(false), [error, setError] = useState("");
    const seen = new Set(), units = agents.filter(agent => {
        const key = agent.review ? agent.review.pairId : agent.id;
        if (seen.has(key))
            return false;
        seen.add(key);
        return true;
    });
    return _jsx(Modal, { id: "room-agent-action-dialog", open: true, onOpenChange: open => { if (!open && !busy)
            close(); }, title: `Stop agents in #${room.name}?`, description: "This stops the managed agents currently assigned to this room. Their workspaces and saved harness sessions remain available for Resume all.", children: _jsxs("form", { id: "room-agent-action-form", onSubmit: event => {
                event.preventDefault();
                if (busy)
                    return;
                setBusy(true);
                setError("");
                void store.roomAction({ id: room.id, name: room.name }, "stop", agents.map(agent => agent.id)).then(result => { complete(result); close(); }).catch(error => setError(error instanceof Error ? error.message : "Room agents could not be stopped.")).finally(() => setBusy(false));
            }, children: [_jsx("ul", { className: "bulk-agent-list", children: units.map(agent => _jsxs("li", { children: [_jsx("strong", { children: agent.review ? agent.name.replace(/-(primary|secondary)$/, "") : agent.name }), _jsx("span", { children: agent.review ? "Reviewer pair" : `${agent.harness === "omp" ? "OMP" : agent.harness === "pi" ? "PI" : agent.harness === "codex" ? "Codex" : "Claude"} · ${agent.machineName}` })] }, agent.review?.pairId ?? agent.id)) }), _jsx(ErrorMessage, { text: error }), _jsxs("div", { className: "form-actions", children: [_jsx(Button, { variant: "ghost", onClick: close, disabled: busy, children: "Cancel" }), _jsxs(Button, { id: "room-agents-stop", type: "submit", variant: "danger", disabled: busy || !units.length, children: [busy && _jsx(Spinner, {}), "Stop ", units.length === 1 ? "agent" : `${units.length} agents`] })] })] }) });
}
export function AgentActionDialog({ mode, agent, state, store, close }) {
    const [room, setRoom] = useState(agent.room), [busy, setBusy] = useState(false), [error, setError] = useState("");
    return _jsx(Modal, { id: "agent-action-dialog", returnFocus: 'button[aria-label="Agent actions"]', open: true, onOpenChange: open => { if (!open && !busy)
            close(); }, title: mode === "room" ? "Change room" : agent.review ? "Archive review pair?" : `${agent.persistent ? "Archive" : agent.online ? "Remove" : "Forget"} ${agent.name}?`, description: mode === "room" ? "The agent leaves its current room and joins the one you choose." : agent.review ? "This stops the shared container and archives both reviewers. Their checkout, analysis cache and saved harness sessions stay in Docker volumes for resume." : agent.persistent ? "This stops the agent and moves it to Archived. Its workspace and harness session are kept so you can resume it later, including after restarting the machine." : agent.online ? "This stops the agent and removes it from the list. Its checkout and session files stay on the machine. You won’t be able to resume it from this panel afterward." : `This removes the offline entry. It may still be running on ${agent.machineName}; its runner will shut down when it reconnects to this server. Files stay on the machine.`, children: _jsxs("form", { id: "agent-room-form", onSubmit: event => {
                event.preventDefault();
                if (busy)
                    return;
                setBusy(true);
                setError("");
                void (async () => {
                    if (mode === "room")
                        await store.action(agent.id, "room", { room: room.trim() });
                    else if (agent.persistent)
                        await store.action(agent.id, "archive");
                    else {
                        if (agent.online && !["stopped", "failed"].includes(agent.state))
                            await store.action(agent.id, "stop");
                        await store.action(agent.id, "dispose");
                    }
                    close();
                })().catch(error => setError(error instanceof Error ? error.message : "Request failed.")).finally(() => setBusy(false));
            }, children: [mode === "room" && _jsx(Field, { label: "Room", htmlFor: "agent-room", children: _jsx(RoomPicker, { id: "agent-room", rooms: allRooms(state), value: room, onChange: setRoom }) }), _jsx(ErrorMessage, { text: error }), _jsxs("div", { className: "form-actions", children: [_jsx(Button, { variant: "ghost", onClick: close, disabled: busy, children: "Cancel" }), _jsxs(Button, { id: "agent-room-apply", type: "submit", variant: mode === "remove" ? "danger" : "primary", disabled: busy, children: [busy && _jsx(Spinner, {}), mode === "room" ? "Save room" : agent.review ? "Archive pair" : agent.persistent ? "Archive agent" : agent.online ? "Remove agent" : "Forget agent"] })] })] }) });
}
export function RenameDialog({ room, agent, store, close }) {
    const [name, setName] = useState(room?.name ?? agent.name), [busy, setBusy] = useState(false), [error, setError] = useState("");
    return _jsx(Modal, { id: "rename-dialog", open: true, onOpenChange: open => { if (!open && !busy)
            close(); }, title: room ? "Rename room" : "Rename agent", description: "The ID, history and workspace stay the same. A rename event appears in the room.", children: _jsxs("form", { onSubmit: event => {
                event.preventDefault();
                if (busy || !name.trim())
                    return;
                setBusy(true);
                setError("");
                void (room ? store.renameRoom(room.id, name.trim()) : store.action(agent.id, "rename", { name: name.trim() })).then(close).catch(error => setError(error instanceof Error ? error.message : "Rename failed.")).finally(() => setBusy(false));
            }, children: [_jsx(Field, { label: "New name", htmlFor: "rename-name", children: _jsx("input", { id: "rename-name", className: "input", autoFocus: true, required: true, maxLength: room ? 100 : 64, pattern: room ? undefined : "[a-zA-Z0-9][a-zA-Z0-9_-]*", value: name, onChange: event => setName(event.target.value) }) }), _jsx(ErrorMessage, { text: error }), _jsxs("div", { className: "form-actions", children: [_jsx(Button, { variant: "ghost", disabled: busy, onClick: close, children: "Cancel" }), _jsxs(Button, { id: "rename-apply", variant: "primary", type: "submit", disabled: busy || !name.trim(), children: [busy && _jsx(Spinner, {}), "Save name"] })] })] }) });
}
export function Login({ store, state }) {
    const [key, setKey] = useState(0), saved = store.savedLogin(), busy = state.connection === "connecting";
    return _jsx("section", { id: "login-panel", className: "login-screen", children: _jsxs("div", { className: "login-card", children: [_jsx("div", { className: "login-brand", children: _jsx(Brand, {}) }), _jsx("h1", { children: "Welcome to your workspace" }), _jsxs("p", { children: ["Chat with your agents and manage work across machines.", _jsx("br", {}), _jsx("span", { className: "login-host", children: location.host })] }), _jsxs("form", { id: "login-form", onSubmit: event => { event.preventDefault(); const data = new FormData(event.currentTarget); void store.login(String(data.get("username") ?? ""), String(data.get("password") ?? "")).catch(() => { }); }, children: [_jsx(Field, { label: "Your name", htmlFor: "username", children: _jsx("input", { id: "username", name: "username", className: "input", autoComplete: "username", maxLength: 64, defaultValue: saved?.name ?? "", placeholder: "How should people know you?" }) }), _jsx(Field, { label: "Server password", htmlFor: "password", children: _jsx("input", { id: "password", name: "password", className: "input", type: "password", autoComplete: "current-password", required: true, defaultValue: saved?.password ?? "", placeholder: "sb1.\u2026" }) }), _jsx(ErrorMessage, { id: "login-error", text: state.error }), _jsxs(Button, { id: "login-button", variant: "primary", type: "submit", disabled: busy, children: [busy ? _jsx(Spinner, {}) : _jsx(ArrowUpRight, { size: 16 }), busy ? "Connecting…" : "Connect to Sideband"] }), _jsx("p", { className: "login-footnote", children: "Your name and password stay in this browser so you can reconnect automatically. HTTP and HTTPS keep separate saved logins." }), _jsx(Button, { id: "forget", className: "forget-login", variant: "ghost", onClick: () => { store.forget(); setKey(value => value + 1); }, children: "Forget saved login" })] }, key)] }) });
}
//# sourceMappingURL=browser-dialogs.js.map