// Docs: ../README.md#tests
//
// End-to-end tests against the real runtime. Spawns `wrangler dev` for examples/worker (workerd,
// no cloud deploy), then drives the sandbox over HTTP.
//
// Proves what unit tests cannot: LOADER really loads the module, the wrapper's RPC method runs
// the handler, env arrives, `ctx.exports` interception was active, and the CPU/wall limits hold.

import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const wrangler = join(root, "node_modules", ".bin", "wrangler");

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitReady(child, timeoutMs = 60_000) {
  let output = "";
  const started = Date.now();
  const onData = (chunk) => { output += chunk.toString(); };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  while (Date.now() - started < timeoutMs) {
    if (output.includes("Ready on")) return;
    if (child.exitCode !== null) throw new Error(`wrangler exited early:\n${output.slice(-3000)}`);
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`wrangler did not become ready:\n${output.slice(-3000)}`);
}

let failures = 0;
let passes = 0;
function check(name, ok, detail) {
  if (ok) {
    passes += 1;
    console.log(`ok   ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

async function main() {
  const port = await freePort();
  const child = spawn(wrangler, ["dev", "-c", join(root, "examples/worker/wrangler.jsonc"), "--port", String(port), "--ip", "127.0.0.1"], {
    cwd: root,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const stop = () => {
    try { process.kill(-child.pid, "SIGTERM"); } catch {}
    try { child.kill("SIGKILL"); } catch {}
  };
  const onExit = () => stop();
  process.once("exit", onExit);
  process.once("SIGINT", () => { stop(); process.exit(130); });

  try {
    await waitReady(child);
    const base = `http://127.0.0.1:${port}`;

    const run = async (body) => {
      const response = await fetch(`${base}/run`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return response.json();
    };

    const health = await fetch(`${base}/health`).then((r) => r.json());
    check("health responds", health.ok === true);

    const ok = await run({
      id: "test:ok",
      code: `export async function onEmail(email, env) {
        console.log("hello", email.subject);
        return { answer: 42, subject: email.subject };
      }`,
      payload: { subject: "hi" },
    });
    check("handler runs, logs captured, result returned", ok.status === "ok" && ok.result?.answer === 42 && ok.logs.includes("log: hello hi"), JSON.stringify(ok));

    const secret = await run({
      id: "test:secret",
      code: `export async function onEmail(_e, env) { return { secret: env.SECRET, keys: Object.keys(env) }; }`,
      env: { SECRET: "s3cret-value" },
    });
    check("env reaches the sandbox and only what was passed", secret.status === "ok" && secret.result?.secret === "s3cret-value" && secret.result.keys.join(",") === "SECRET", JSON.stringify(secret));

    const allowed = await run({
      id: "test:allow",
      code: `export async function onEmail() {
        const r = await fetch("https://api.example.com/x");
        return { status: r.status, text: await r.text() };
      }`,
      allowHosts: ["api.example.com"],
      gatewayExport: "TestEgress",
    });
    check("allowlisted host is reachable through the gateway", allowed.status === "ok" && allowed.result?.text === "allowed api.example.com", JSON.stringify(allowed));

    const denied = await run({
      id: "test:deny",
      code: `export async function onEmail() {
        const r = await fetch("https://other.example.com/x");
        return { status: r.status, text: await r.text() };
      }`,
      allowHosts: ["api.example.com"],
      gatewayExport: "TestEgress",
    });
    check("non-allowlisted host is blocked", denied.status === "ok" && denied.result?.status === 403 && /not in the allowlist/.test(denied.result.text), JSON.stringify(denied));

    const noList = await run({
      id: "test:nolist",
      code: `export async function onEmail() {
        const r = await fetch("https://api.example.com/x");
        return { status: r.status, text: await r.text() };
      }`,
      gatewayExport: "TestEgress",
    });
    check("empty allowlist blocks every host", noList.status === "ok" && noList.result?.status === 403 && /no allowlist/.test(noList.result.text), JSON.stringify(noList));

    const noGateway = await run({
      id: "test:nogateway",
      code: `export async function onEmail() { await fetch("https://api.example.com/x"); return "unreachable"; }`,
      allowHosts: ["api.example.com"],
      gatewayExport: "NotExported",
    });
    check("no gateway means no network", noGateway.status === "error", JSON.stringify(noGateway));

    const thrown = await run({
      id: "test:throw",
      code: `export async function onEmail() { throw new Error("handler exploded"); }`,
    });
    check("a throw becomes an error result", thrown.status === "error" && /handler exploded/.test(thrown.error), JSON.stringify(thrown));

    const broken = await run({
      id: "test:syntax",
      code: `export async function onEmail( {`,
    });
    check("a module that does not parse fails cleanly", broken.status === "error" && Boolean(broken.error), JSON.stringify(broken));

    const timedOut = await run({
      id: "test:timeout",
      code: `export async function onEmail() { await new Promise((r) => setTimeout(r, 5000)); return "late"; }`,
      timeoutMs: 300,
    });
    check("a hung handler becomes a timeout", timedOut.status === "timeout", JSON.stringify(timedOut));

    const capped = await run({
      id: "test:logs",
      code: `export async function onEmail() { for (let i = 0; i < 30; i++) console.log("line " + i); return "done"; }`,
    });
    check("logs are capped at 20", capped.status === "ok" && capped.logs.length === 20, `logs=${capped.logs?.length}`);

    const redacted = await run({
      id: "test:redact",
      code: `export async function onEmail(_e, env) { throw new Error("failed with " + env.SECRET); }`,
      env: { SECRET: "s3cret-value" },
    });
    check("secret values are redacted from errors", redacted.status === "error" && redacted.error.includes("[secret]") && !redacted.error.includes("s3cret-value"), JSON.stringify(redacted));

    const custom = await run({
      id: "test:handler",
      code: `export async function onRun(run) { return { runId: run.runId }; }`,
      handler: "onRun",
      payload: { runId: "run_1" },
    });
    check("a custom handler name is honoured", custom.status === "ok" && custom.result?.runId === "run_1", JSON.stringify(custom));

    const nested = await run({
      id: "test:payload",
      code: `export async function onEmail(email) { return { from: email.from.address, count: email.attachments.length }; }`,
      payload: { from: { address: "a@b.co" }, attachments: [{ name: "x" }] },
    });
    check("nested payload survives structured clone", nested.status === "ok" && nested.result?.from === "a@b.co" && nested.result.count === 1, JSON.stringify(nested));

    const artifacts = await run({
      id: "test:artifacts",
      code: `export async function onRun() { return { text: "done", artifacts: [{ name: "a.txt", contentBase64: "eA==" }] }; }`,
      handler: "onRun",
    });
    check("an artifact-shaped result passes through", artifacts.status === "ok" && artifacts.result?.artifacts?.[0]?.name === "a.txt", JSON.stringify(artifacts));
  } finally {
    stop();
    process.removeListener("exit", onExit);
  }

  console.log(`\n${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error(error?.stack ?? error);
  process.exit(1);
});
