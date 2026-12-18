import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
import { useEffect, useRef, useState } from "react";
import { Button, ErrorMessage, Field, Modal, Spinner } from "./browser-components.js";
import { daybreakSelector, retiredDaybreakAlias } from "./reviewer-options.js";
export function ReviewerModelDialog({ agent, store, close }) {
    const retired = retiredDaybreakAlias(agent.model);
    const [model, setModel] = useState(retired ? daybreakSelector : agent.model ?? ""), [busy, setBusy] = useState(false), [error, setError] = useState("");
    const selector = model.trim(), invalid = !selector || retiredDaybreakAlias(selector);
    return _jsx(Modal, { id: "review-model-dialog", open: true, onOpenChange: open => { if (!open && !busy)
            close(); }, title: "Resume with a different OMP model", description: `This changes the model for ${agent.name} and resumes both saved sessions. The shared checkout and analysis files are kept.`, children: _jsxs("form", { onSubmit: event => { event.preventDefault(); if (busy || invalid)
                return; setBusy(true); setError(""); void store.action(agent.id, "resume_with_model", { model: selector }).then(close, error => setError(String(error.message ?? error))).finally(() => setBusy(false)); }, children: [_jsx(Field, { label: "OMP model", htmlFor: "resume-review-model", hint: retired ? `${agent.model} was retired. Use ${daybreakSelector} with a Daybreak-enabled account.` : "Enter the exact OMP model selector, including its provider.", children: _jsx("input", { id: "resume-review-model", className: "input", value: model, onChange: event => setModel(event.target.value), maxLength: 256, required: true }) }), _jsx(ErrorMessage, { text: error }), _jsxs("div", { className: "form-actions", children: [_jsx(Button, { variant: "ghost", onClick: close, disabled: busy, children: "Cancel" }), _jsxs(Button, { id: "review-model-resume", variant: "primary", type: "submit", disabled: busy || invalid, children: [busy && _jsx(Spinner, {}), "Resume pair"] })] })] }) });
}
export function WorkflowInput({ value, onChange, id = "review-workflow" }) {
    const [error, setError] = useState("");
    const bytes = new TextEncoder().encode(value).length;
    return _jsxs(_Fragment, { children: [_jsx(Field, { label: "Workflow document", htmlFor: id, hint: "Your trusted repository-specific instructions. Edits and four-hour reminders go to both reviewers.", children: _jsx("textarea", { id: id, className: "textarea", rows: 9, required: true, value: value, maxLength: 61440, onChange: event => onChange(event.target.value), placeholder: "Paste the review workflow\u2026" }) }), _jsxs("p", { className: "field-hint mb-4", children: [(bytes / 1024).toFixed(1), " / 60 KiB"] }), _jsx(Field, { label: "Or upload a document", htmlFor: `${id}-file`, children: _jsx("input", { id: `${id}-file`, type: "file", accept: ".md,.txt,text/plain,text/markdown", onChange: event => { const file = event.target.files?.[0]; if (!file)
                        return; setError(""); if (file.size > 61440) {
                        setError("Workflow documents must be at most 60 KiB.");
                        return;
                    } void file.text().then(text => onChange(text)).catch(() => setError("Could not read the workflow document.")); } }) }), _jsx(ErrorMessage, { text: bytes > 61440 ? "The workflow exceeds the 60 KiB limit." : error })] });
}
export function ReviewWorkflowEditor({ agent, store, close }) {
    const [document, setDocument] = useState(), [text, setText] = useState(""), [busy, setBusy] = useState(false), [error, setError] = useState("");
    useEffect(() => { let active = true; void store.reviewWorkflow(agent.id).then(doc => { if (active) {
        setDocument(doc);
        setText(doc.text);
    } }).catch(error => { if (active)
        setError(String(error.message ?? error)); }); return () => { active = false; }; }, [agent.id, store]);
    return _jsx(Modal, { id: "review-workflow-dialog", open: true, onOpenChange: open => { if (!open && !busy)
            close(); }, title: "Review workflow", description: `Shared by both reviewers. ${document ? `Version ${document.version}.` : "Loading…"} Saving sends the current version when each reviewer is idle; reminders repeat every four hours and after resume.`, children: _jsxs("form", { onSubmit: event => { event.preventDefault(); if (!document || busy)
                return; setBusy(true); setError(""); void store.reviewWorkflow(agent.id, text, document.version).then(() => close()).catch(error => setError(String(error.message ?? error))).finally(() => setBusy(false)); }, children: [document ? _jsx(WorkflowInput, { value: text, onChange: setText }) : _jsx(Spinner, {}), _jsx(ErrorMessage, { text: error }), _jsxs("div", { className: "form-actions", children: [_jsx(Button, { variant: "ghost", onClick: close, disabled: busy, children: "Cancel" }), _jsxs(Button, { id: "workflow-save", type: "submit", variant: "primary", disabled: !document || !text.trim() || new TextEncoder().encode(text).length > 61440 || busy, children: [busy && _jsx(Spinner, {}), "Save workflow"] })] })] }) });
}
export function ReviewerBuildPanel({ machine, profile, store }) {
    const [build, setBuild] = useState({ phase: "idle", log: "" }), [error, setError] = useState(""), [busy, setBusy] = useState(false), phase = useRef("idle");
    useEffect(() => {
        if (!machine.reviewSetup)
            return;
        let active = true, timer;
        phase.current = "idle";
        setBuild({ phase: "idle", log: "" });
        setError("");
        const poll = async () => { try {
            const next = await store.reviewerBuild(machine.id, "status", profile);
            if (!active)
                return;
            if (phase.current === "building" && next.phase !== "building")
                void store.refreshControl();
            phase.current = next.phase;
            setBuild(next);
        }
        catch (error) {
            if (active)
                setError(String(error.message));
        }
        finally {
            if (active)
                timer = setTimeout(() => void poll(), 2000);
        } };
        void poll();
        return () => { active = false; clearTimeout(timer); };
    }, [machine.id, machine.reviewSetup, profile, store]);
    if (!machine.reviewSetup)
        return _jsx("p", { className: "field-hint mb-4", children: "Update this worker for image building and workflow editing." });
    const action = (action) => { setBusy(true); setError(""); void store.reviewerBuild(machine.id, action, profile).then(next => { phase.current = next.phase; setBuild(next); }).catch(error => setError(String(error.message ?? error))).finally(() => setBusy(false)); };
    return _jsxs("div", { className: "mb-5", children: [_jsxs("div", { className: "flex gap-2 items-center", children: [_jsx(Button, { id: "review-image-build", disabled: busy || build.phase === "building" || !profile, onClick: () => action("start"), children: "Build reviewer image" }), build.phase === "building" && _jsx(Button, { id: "review-image-cancel", disabled: busy, onClick: () => action("cancel"), children: "Cancel build" }), _jsx("span", { role: "status", children: build.phase === "building" ? _jsxs(_Fragment, { children: [_jsx(Spinner, {}), " Building\u2026"] }) : build.phase === "done" ? "Image ready" : build.phase === "failed" ? "Build failed" : build.phase === "cancelled" ? "Cancelled" : "" })] }), _jsxs("p", { className: "field-hint mt-2", children: ["Builds this Sideband version on ", machine.name, ", with a 4 GiB / 2 CPU builder. Stop running review pairs first. Build cache and saved images are kept."] }), build.log && _jsxs("details", { open: build.phase === "building", children: [_jsx("summary", { children: "Build log" }), _jsx("pre", { className: "max-h-52 overflow-auto whitespace-pre-wrap text-xs", id: "review-build-log", children: build.log })] }), _jsx(ErrorMessage, { text: error || build.error || "" })] });
}
//# sourceMappingURL=browser-review.js.map