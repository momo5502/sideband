import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";

/** Local protocol fixture only: never connects to a model provider. */
export async function claudeShellSmoke(scrub) {
  await mkdir(`${process.env.HOME}/.claude`, { recursive: true });
  await writeFile(`${process.env.HOME}/.claude/settings.json`, JSON.stringify({ skipDangerousModePermissionPrompt: true, permissions: { allow: ["Bash"] } }));
  await writeFile("/workspace/sideband-env-smoke.mjs", 'process.stdout.write(process.env.ANTHROPIC_API_KEY ? "sideband-scrub-visible" : "sideband-scrub-ok");\n');
  let step = 0, toolResult = "";
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", chunk => { body += chunk; });
    request.on("end", () => {
      if (request.url?.includes("count_tokens")) { response.end(JSON.stringify({ input_tokens: 1 })); return; }
      if (!request.url?.startsWith("/v1/messages")) { response.writeHead(404); response.end(); return; }
      const input = JSON.parse(body);
      for (const message of input.messages ?? []) for (const block of Array.isArray(message.content) ? message.content : []) if (block.type === "tool_result") toolResult += JSON.stringify(block);
      const tool = step++ === 0;
      const command = "node /workspace/sideband-env-smoke.mjs";
      const content = tool ? { type: "tool_use", id: "toolu_smoke", name: "Bash", input: { command, description: "Check synthetic environment scrubbing" } } : { type: "text", text: "Fixture complete." };
      const message = { id: "msg_smoke", type: "message", role: "assistant", model: input.model, content: [content], stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
      if (!input.stream) { response.setHeader("Content-Type", "application/json"); response.end(JSON.stringify(message)); return; }
      response.setHeader("Content-Type", "text/event-stream");
      const send = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      send("message_start", { message: { ...message, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } });
      send("content_block_start", { index: 0, content_block: tool ? { ...content, input: {} } : { type: "text", text: "" } });
      send("content_block_delta", { index: 0, delta: tool ? { type: "input_json_delta", partial_json: JSON.stringify(content.input) } : { type: "text_delta", text: content.text } });
      send("content_block_stop", { index: 0 });
      send("message_delta", { delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage: { output_tokens: 1 } });
      send("message_stop", {}); response.end();
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const child = spawn("claude", ["-p", "Run the shell smoke fixture", "--verbose", "--output-format", "json", "--model", "claude-sonnet-4-6",
    "--dangerously-skip-permissions", "--allowedTools", "Bash", "--tools", "Bash", "--setting-sources", "user", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}'],
  { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ANTHROPIC_API_KEY: "sideband-image-smoke-not-a-real-key",
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: scrub ? "1" : "0" } });
  let errors = ""; child.stdout.resume(); child.stderr.on("data", chunk => { errors = (errors + chunk.toString()).slice(-8000); });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("Claude shell fixture timed out.")); }, 120000);
      child.once("error", error => { clearTimeout(timer); reject(error); });
      child.once("close", code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`Claude shell fixture exited (${code}): ${errors}`)); });
    });
    return { shell: toolResult.includes("sideband-scrub-ok") || toolResult.includes("sideband-scrub-visible"), scrubbed: toolResult.includes("sideband-scrub-ok"), result: toolResult.slice(0, 1000) };
  } finally { child.kill("SIGKILL"); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}
