import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
import { useEffect, useState, useRef } from "react";
import { Button, ErrorMessage, Field, Modal, Spinner } from "./browser-components.js";
export function NewReviewProfile({ machine, store, close, saved }) {
    const [busy, setBusy] = useState(false), [error, setError] = useState(""), [auth, setAuth] = useState(""), [license, setLicense] = useState("");
    const authGeneration = useRef(0), licenseGeneration = useRef(0);
    const secure = window.location.protocol === "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);
    return _jsx(Modal, { id: "new-review-profile-dialog", open: true, onOpenChange: open => { if (!open && !busy)
            close(); }, title: "Create review profile", description: `Saved privately on ${machine.name}. Credentials are sent through this server to the worker, never to a room, and cannot be read back from the panel.`, children: _jsxs("form", { id: "review-profile-form", autoComplete: "off", onSubmit: event => {
                event.preventDefault();
                if (busy || !secure)
                    return;
                const form = new FormData(event.currentTarget), element = event.currentTarget;
                const optional = (name) => String(form.get(name) ?? "").trim() || undefined;
                const profile = { label: String(form.get("label") ?? "").trim(), claudeToken: String(form.get("claudeToken") ?? ""), ompAuth: auth, idaInstallerPath: String(form.get("idaInstallerPath") ?? "").trim(), idaLicense: license, primaryGithubToken: optional("primaryGithubToken"), secondaryGithubToken: optional("secondaryGithubToken"), memoryMiB: Number(form.get("memoryMiB")), cpus: Number(form.get("cpus")) };
                if (new TextEncoder().encode(JSON.stringify(profile)).length > 192 * 1024) {
                    setError("Profile input exceeds 192 KiB.");
                    return;
                }
                setBusy(true);
                setError("");
                void store.createReviewProfile(machine.id, profile).then(profile => { element.reset(); setAuth(""); setLicense(""); saved(profile); }).catch(() => setError("Could not save the profile. Check the credentials, IDA files, worker connection, storage permissions and eight-profile limit.")).finally(() => setBusy(false));
            }, children: [_jsxs("fieldset", { disabled: busy || !secure, className: "review-profile-fields", children: [_jsx(Field, { label: "Profile name", htmlFor: "review-profile-label", children: _jsx("input", { id: "review-profile-label", name: "label", className: "input", required: true, maxLength: 100, defaultValue: "Reviewers" }) }), _jsx(Field, { label: "Claude setup token", htmlFor: "review-profile-claude", hint: "Run claude setup-token in your terminal, then paste the dedicated token here.", children: _jsx("input", { id: "review-profile-claude", name: "claudeToken", className: "input", type: "password", autoComplete: "new-password", required: true, maxLength: 16384 }) }), _jsx(Field, { label: "OMP auth export", htmlFor: "review-profile-auth", hint: "Upload the JSON from omp auth export, filtered to the accounts these reviewers need (normally openai-codex). At most 96 KiB.", children: _jsx("input", { id: "review-profile-auth", type: "file", accept: ".json,application/json", onChange: event => { const generation = ++authGeneration.current, file = event.target.files?.[0]; setAuth(""); if (!file)
                                    return; if (file.size > 96 * 1024) {
                                    setError("OMP auth exports must be at most 96 KiB.");
                                    return;
                                } void file.text().then(text => { if (generation === authGeneration.current) {
                                    setAuth(text);
                                    setError("");
                                } }).catch(() => { if (generation === authGeneration.current)
                                    setError("Could not read the OMP export."); }); } }) }), _jsx("p", { className: "field-hint mb-4", role: "status", children: auth ? "OMP export loaded" : "No OMP export loaded" }), _jsx(Field, { label: "IDA Pro 9.5 Linux x64 installer path", htmlFor: "review-profile-ida-installer", hint: "Absolute path on this worker. The worker verifies the pinned SHA-256 and exposes only that file through a temporary one-file BuildKit context; it is never uploaded through the panel or stored in an image layer.", children: _jsx("input", { id: "review-profile-ida-installer", name: "idaInstallerPath", className: "input", required: true, maxLength: 4096, placeholder: "/home/reviewer/Downloads/ida-pro_95_x64linux.run" }) }), _jsx(Field, { label: "IDA license", htmlFor: "review-profile-ida-license", hint: "Upload the .hexlic file. It is stored write-only with this profile and copied only into each fresh reviewer home at runtime; it is not baked into the image. At most 32 KiB.", children: _jsx("input", { id: "review-profile-ida-license", type: "file", accept: ".hexlic", required: true, onChange: event => { const generation = ++licenseGeneration.current, file = event.target.files?.[0]; setLicense(""); if (!file)
                                    return; if (!file.size || file.size > 32 * 1024) {
                                    setError("IDA licenses must be at most 32 KiB.");
                                    return;
                                } void file.text().then(text => { if (generation === licenseGeneration.current) {
                                    setLicense(text);
                                    setError("");
                                } }).catch(() => { if (generation === licenseGeneration.current)
                                    setError("Could not read the IDA license."); }); } }) }), _jsx("p", { className: "field-hint mb-4", role: "status", children: license ? "IDA license loaded" : "No IDA license loaded" }), _jsxs("details", { className: "mb-4", children: [_jsx("summary", { children: "GitHub access and resources" }), _jsx(Field, { label: "Primary GitHub token (optional)", htmlFor: "review-profile-github-primary", hint: "A fine-grained token limited to the review repository. Primary posts comments and reviews.", children: _jsx("input", { id: "review-profile-github-primary", name: "primaryGithubToken", type: "password", className: "input", autoComplete: "new-password", maxLength: 16384 }) }), _jsx(Field, { label: "Secondary GitHub token (optional)", htmlFor: "review-profile-github-secondary", hint: "Leave blank to reuse primary's token, with the same posting permissions. Supply a separate read-only token to restrict secondary.", children: _jsx("input", { id: "review-profile-github-secondary", name: "secondaryGithubToken", type: "password", className: "input", autoComplete: "new-password", maxLength: 16384 }) }), _jsxs("div", { className: "form-grid", children: [_jsx(Field, { label: "Memory (MiB)", htmlFor: "review-profile-memory", children: _jsx("input", { id: "review-profile-memory", name: "memoryMiB", type: "number", className: "input", min: 2048, max: machine.reviewMemoryMiB ?? 65536, required: true, defaultValue: Math.min(12288, machine.reviewMemoryMiB ?? 12288) }) }), _jsx(Field, { label: "CPUs", htmlFor: "review-profile-cpus", children: _jsx("input", { id: "review-profile-cpus", name: "cpus", type: "number", className: "input", min: 1, max: 16, step: "0.5", required: true, defaultValue: 4 }) })] })] })] }), !secure && _jsx("p", { className: "field-hint", children: "Open this panel over HTTPS or localhost before entering credentials." }), _jsx(ErrorMessage, { text: error }), _jsxs("div", { className: "form-actions", children: [_jsx(Button, { variant: "ghost", disabled: busy, onClick: close, children: "Cancel" }), _jsxs(Button, { id: "review-profile-save", type: "submit", variant: "primary", disabled: busy || !secure || !auth || !license, children: [busy && _jsx(Spinner, {}), "Save profile"] })] })] }) });
}
export function EditReviewProfile({ machine, profileId, store, close }) {
    const [settings, setSettings] = useState(), [busy, setBusy] = useState(false), [error, setError] = useState(""), [auth, setAuth] = useState(""), [license, setLicense] = useState(""), [removed, setRemoved] = useState({}), [authBlocked, setAuthBlocked] = useState(false);
    const authGeneration = useRef(0), licenseGeneration = useRef(0);
    const secure = window.location.protocol === "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);
    useEffect(() => { let active = true; void store.reviewProfileSettings(machine.id, profileId).then(value => { if (active)
        setSettings(value); }).catch(() => { if (active)
        setError("Could not load this review profile."); }); return () => { active = false; }; }, [machine.id, profileId, store]);
    const keys = ["claudeToken", "ompAuth", "idaLicense", "primaryGithubToken", "secondaryGithubToken"];
    const labels = { claudeToken: "Claude setup token", ompAuth: "OMP auth export", idaLicense: "IDA .hexlic license", primaryGithubToken: "Primary GitHub token", secondaryGithubToken: "Secondary GitHub token" };
    return _jsx(Modal, { id: "edit-review-profile-dialog", open: true, onOpenChange: open => { if (!open && !busy)
            close(); }, title: "Edit review profile", description: "Credentials are write-only. Leave a field blank to keep it. Changes apply to every pair using this profile after Stop pair \u2192 Resume pair, preserving sessions and the pinned image.", children: !settings ? _jsxs(_Fragment, { children: [_jsx(Spinner, {}), _jsx(ErrorMessage, { text: error })] }) : _jsxs("form", { id: "review-profile-edit-form", autoComplete: "off", onSubmit: event => {
                event.preventDefault();
                if (busy || authBlocked || !settings.editable || !secure)
                    return;
                const element = event.currentTarget, form = new FormData(element);
                const patch = { label: String(form.get("label") ?? "").trim(), memoryMiB: Number(form.get("memoryMiB")), cpus: Number(form.get("cpus")), domains: String(form.get("domains") ?? "").split(/[\s,]+/).filter(Boolean) };
                const installer = String(form.get("idaInstallerPath") ?? "").trim();
                if (installer)
                    patch.idaInstallerPath = installer;
                for (const key of keys) {
                    const value = key === "ompAuth" ? auth : key === "idaLicense" ? license : String(form.get(key) ?? "").trim();
                    if (removed[key])
                        patch[key] = null;
                    else if (value)
                        patch[key] = value;
                }
                setBusy(true);
                setError("");
                void store.reviewProfileSettings(machine.id, profileId, patch, settings.version).then(() => { element.reset(); setAuth(""); setLicense(""); close(); }).catch(error => setError(error instanceof Error ? error.message : "Could not save this profile.")).finally(() => setBusy(false));
            }, children: [_jsxs("fieldset", { className: "review-profile-fields", disabled: busy || !secure || !settings.editable, children: [_jsx(Field, { label: "Profile name", htmlFor: "profile-edit-label", children: _jsx("input", { id: "profile-edit-label", className: "input", name: "label", required: true, maxLength: 100, defaultValue: settings.label }) }), _jsx(Field, { label: `IDA Pro 9.5 Linux x64 installer — ${settings.idaInstallerConfigured ? "configured" : "not configured"}`, htmlFor: "profile-edit-ida-installer", hint: "Leave blank to keep the worker-local path. Enter an absolute worker-local path to replace it.", children: _jsx("input", { id: "profile-edit-ida-installer", className: "input", name: "idaInstallerPath", maxLength: 4096, placeholder: "Keep current path" }) }), keys.map(key => _jsxs("div", { className: "mb-4", children: [_jsx(Field, { label: `${labels[key]} — ${settings.secrets[key] ? "configured" : key === "secondaryGithubToken" ? "uses primary token" : "not configured"}`, htmlFor: `profile-edit-${key}`, hint: key === "secondaryGithubToken" ? "Without a separate token, secondary uses primary's GitHub permissions, including writes. A read-only override restricts it." : key === "ompAuth" ? "Upload a filtered auth export (96 KiB maximum) to replace it." : key === "idaLicense" ? "Upload a replacement .hexlic file (32 KiB maximum)." : undefined, children: key === "ompAuth" ? _jsx("input", { id: `profile-edit-${key}`, type: "file", accept: ".json,application/json", disabled: !!removed[key], onChange: event => { const generation = ++authGeneration.current; setAuth(""); setError(""); const file = event.target.files?.[0]; setAuthBlocked(!!file); if (!file)
                                            return; if (!file.size || file.size > 96 * 1024) {
                                            setError("OMP auth exports must be at most 96 KiB.");
                                            return;
                                        } void file.text().then(value => { if (generation === authGeneration.current) {
                                            setAuth(value);
                                            setAuthBlocked(false);
                                            setError("");
                                        } }).catch(() => { if (generation === authGeneration.current)
                                            setError("Could not read the OMP export."); }); } }) : key === "idaLicense" ? _jsx("input", { id: `profile-edit-${key}`, type: "file", accept: ".hexlic", onChange: event => { const generation = ++licenseGeneration.current; setLicense(""); setError(""); const file = event.target.files?.[0]; if (!file)
                                            return; if (!file.size || file.size > 32 * 1024) {
                                            setError("IDA licenses must be at most 32 KiB.");
                                            return;
                                        } void file.text().then(value => { if (generation === licenseGeneration.current) {
                                            setLicense(value);
                                            setError("");
                                        } }).catch(() => { if (generation === licenseGeneration.current)
                                            setError("Could not read the IDA license."); }); } }) : _jsx("input", { id: `profile-edit-${key}`, className: "input", name: key, type: "password", autoComplete: "new-password", disabled: !!removed[key], maxLength: 16384 }) }), (key === "primaryGithubToken" || key === "secondaryGithubToken") ? _jsxs("label", { className: "field-hint", children: [_jsx("input", { id: `profile-remove-${key}`, type: "checkbox", checked: !!removed[key], onChange: event => setRemoved(previous => ({ ...previous, [key]: event.target.checked })) }), " ", key === "secondaryGithubToken" ? "Remove override and use primary's token" : "Remove saved credential"] }) : _jsx("p", { className: "field-hint", children: "Required credential: enter a replacement to change it." })] }, key)), _jsxs("div", { className: "form-grid", children: [_jsx(Field, { label: "Memory (MiB)", htmlFor: "profile-edit-memory", children: _jsx("input", { id: "profile-edit-memory", name: "memoryMiB", className: "input", type: "number", min: 2048, max: machine.reviewMemoryMiB ?? 65536, required: true, defaultValue: settings.memoryMiB }) }), _jsx(Field, { label: "CPUs", htmlFor: "profile-edit-cpus", children: _jsx("input", { id: "profile-edit-cpus", name: "cpus", className: "input", type: "number", min: 1, max: 16, step: "0.5", required: true, defaultValue: settings.cpus }) })] }), _jsx(Field, { label: "Allowed HTTPS domains", htmlFor: "profile-edit-domains", hint: machine.reviewWildcards ? "Exact hosts or *.microsoft.com / *.windows.net, comma/newline separated. Wildcards cover all nested subdomains, including cloud tenants; add base domains separately. No bare * or IPs." : "Exact hostnames, separated by commas or new lines. Update this worker for wildcard domains.", children: _jsx("textarea", { id: "profile-edit-domains", name: "domains", className: "textarea", rows: 4, required: true, maxLength: 8192, defaultValue: settings.domains.join("\n") }) })] }), !settings.editable && _jsx("p", { className: "field-hint", children: "This profile comes from docker-reviews.json. Edit it on the worker; the panel does not modify manual credential paths." }), !secure && _jsx("p", { className: "field-hint", children: "Open over HTTPS or localhost to edit credentials." }), _jsx(ErrorMessage, { text: error }), _jsxs("div", { className: "form-actions", children: [_jsx(Button, { variant: "ghost", onClick: close, disabled: busy, children: "Cancel" }), _jsxs(Button, { id: "profile-edit-save", type: "submit", variant: "primary", disabled: busy || authBlocked || !secure || !settings.editable, children: [busy && _jsx(Spinner, {}), "Save changes"] })] })] }) });
}
//# sourceMappingURL=browser-review-profile.js.map