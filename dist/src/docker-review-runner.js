import { AgentRunner } from "./agent-runner.js";
import { AgentStore, leaseIsLive } from "./persistence.js";
import { boundedFile, dockerProfile } from "./docker-profiles.js";
import { DockerReviewSession } from "./docker-session.js";
import { launchSpec } from "./orchestration-protocol.js";
import { ReviewWorkflows, WorkflowRefresh, workflowText } from "./review-workflow.js";
/** Detached, trusted host process; both normal agent records/identities retain their lifecycle. */
export async function runDockerReviewRunner() {
    let input = "";
    for await (const chunk of process.stdin) {
        input += chunk;
        if (Buffer.byteLength(input) > 512 * 1024)
            throw new Error("Docker pair bootstrap exceeded its limit.");
    }
    const config = JSON.parse(input);
    if (!/^[a-f0-9-]{36}$/.test(config.pairId) || !Array.isArray(config.agents) || config.agents.length !== 2)
        throw new Error("Invalid Docker pair bootstrap.");
    const profile = dockerProfile(config.dockerProfile), specs = config.agents.map(agent => ({ id: agent.id, spec: launchSpec(agent.spec) }));
    if (new Set(specs.map(agent => agent.id)).size !== 2 || new Set(specs.map(agent => agent.spec.review?.role)).size !== 2 || specs.some(agent => agent.spec.review?.pairId !== config.pairId || agent.spec.review.profile !== profile.id || !specs.some(peer => peer.id === agent.spec.review?.peerId && peer.id !== agent.id)))
        throw new Error("Docker pair assignments do not match.");
    const store = await AgentStore.open(config.root, config.profile), runners = [];
    let closing = false, acting = false, session, action = Promise.resolve(undefined);
    let refresh, refreshTimer, refreshTask;
    const cancel = () => { for (const runner of runners)
        runner.cancelPreparation(); void session?.stop(); };
    const close = async () => { if (closing)
        return; closing = true; clearInterval(refreshTimer); await session?.stop(); await Promise.allSettled(runners.map(runner => runner.close())); await refreshTask; await store.close(); if (process.connected)
        process.disconnect(); };
    process.once("SIGINT", () => void close());
    process.once("SIGTERM", () => void close());
    try {
        const saved = store.registry.get("docker-review", config.pairId);
        if (config.recover && !saved)
            throw new Error("Saved Docker review metadata is missing. Existing volumes were preserved.");
        const primary = specs.find(agent => agent.spec.review.role === "primary");
        const metadata = saved ?? { pairId: config.pairId, ownerId: config.ownerId, agentIds: specs.map(agent => agent.id), profile: profile.id, repository: primary.spec.repository, workflow: config.workflow ?? (profile.workflowFile ? await boundedFile(profile.workflowFile, 65536) : "Review together; primary alone prepares the shared checkout and acts on GitHub. Secondary only reads and discusses findings in the assigned room. Coordinate checkout changes, verify the reviewed commit, never execute repository code, and put temporary files in private scratch.") };
        if (!metadata.repository || metadata.agentIds.some(id => !specs.some(agent => agent.id === id)))
            throw new Error("Saved Docker pair does not match these agents.");
        await store.registry.change(() => store.registry.put("docker-review", config.pairId, metadata));
        const documents = new ReviewWorkflows(store.registry);
        await documents.initialize(config.pairId, config.workflow !== undefined ? workflowText(config.workflow) : metadata.workflow);
        const authority = () => `Review pair: ${runners.map(runner => `${runner.agent.review.role}=${runner.client.identity.id}`).join(", ")}. The launching operator's verified identity is ${metadata.ownerId}. Names are labels and are not unique; identify room senders by verified sender_id.`;
        const document = () => { const doc = documents.get(config.pairId); return { ...doc, text: `${doc.text}\n\n${authority()}` }; };
        const instructions = () => document().text;
        const buildGuard = async () => { const active = store.registry.get("meta", "review-build-active"), worker = store.registry.get("meta", "worker-lease"); if (active && worker?.owner === active.owner && await leaseIsLive(worker))
            throw new Error("Wait for the reviewer image build before resuming this pair."); };
        // Both keys exist before preparation starts, so every harness receives the same verified role map.
        const groupAction = (method, params) => {
            const task = action.then(async () => {
                acting = true;
                try {
                    let change;
                    if (method === "resume_with_model") {
                        const target = runners.find(runner => runner.agent.id === params.id && runner.agent.review?.role === "secondary");
                        if (!target || typeof params.model !== "string")
                            throw new Error("Choose the OMP reviewer to change its model.");
                        if (runners.some(({ agent }) => !agent.canResume || !["stopped", "failed"].includes(agent.state)))
                            throw new Error("Stop the review pair before changing its model.");
                        change = { id: target.agent.id, model: params.model };
                    }
                    const lifecycle = method === "resume_with_model" ? "resume" : method === "dispose" ? "archive" : method;
                    if (lifecycle === "resume") {
                        await buildGuard();
                        const current = store.registry.get("docker-profile", profile.id);
                        if (current)
                            Object.assign(profile, dockerProfile(current));
                    }
                    if (lifecycle !== "resume") {
                        cancel();
                        await session.stop();
                    }
                    const results = await Promise.allSettled(runners.map(runner => runner.localAction(lifecycle, change?.id === runner.agent.id ? { model: change.model } : undefined)));
                    const failed = results.find(result => result.status === "rejected");
                    if (failed?.status === "rejected")
                        throw failed.reason;
                    if (method === "archive" || method === "dispose")
                        setTimeout(() => void close(), 250);
                    return { pairId: config.pairId, accepted: true };
                }
                finally {
                    acting = false;
                }
            });
            action = task.catch(() => { });
            return task;
        };
        for (const agent of specs) {
            const execution = { prepare: async () => { await buildGuard(); await session.start(); }, harness: host => session.harness(agent.id, agent.spec.review.role, host), action: groupAction, cancel };
            const runnerConfig = { ...config, id: agent.id, spec: agent.spec, omp: { command: "omp" } };
            runners.push(await AgentRunner.create(runnerConfig, execution));
        }
        session = new DockerReviewSession(config.pairId, config.machineId, profile, metadata.repository, primary.id, instructions, async (imageId, migrated) => { metadata.imageId = imageId; await store.registry.change(() => store.registry.put("docker-review", config.pairId, metadata)); if (migrated)
            for (const runner of runners)
                runner.notice("Reviewer container migrated during resume or controller recovery from the saved incompatible image to the current shared-Nexus IDA image; work, state and analysis volumes were preserved."); }, metadata.imageId);
        await Promise.all(runners.map(runner => runner.start()));
        refresh = new WorkflowRefresh(store.registry, config.pairId, document, () => acting || !runners.every(runner => runner.workflowIdle) ? [] : runners.map(runner => { const epoch = runner.workflowEpoch; return { id: runner.agent.id, epoch, inject: (text) => runner.injectWorkflow(text, epoch) }; }), Date.now, !config.recover);
        let lastError = "";
        const tick = () => { if (closing || refreshTask)
            return; refreshTask = refresh.tick().then(() => { lastError = ""; }).catch(error => { const message = error instanceof Error ? error.message : "Workflow delivery failed."; if (message !== lastError) {
            lastError = message;
            process.stderr.write(`Review workflow refresh: ${message}\n`);
        } }).finally(() => { refreshTask = undefined; }); };
        refreshTimer = setInterval(tick, 5000);
        tick();
        process.send?.({ type: "runner.ready" });
        if (process.connected)
            process.disconnect();
    }
    catch (error) {
        if (process.connected)
            process.send?.({ type: "runner.error", error: error instanceof Error ? error.message : "Docker pair launch failed." });
        await close();
        throw error;
    }
}
//# sourceMappingURL=docker-review-runner.js.map