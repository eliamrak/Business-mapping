import { createPublicKey, verify as verifySignature } from "node:crypto";

export const WORKFLOW_VIEWER_HEADER = "x-practice-workflow-identity";
export const WORKFLOW_VIEWER_HOST = "compensation-calculater-app.replit.app";
export const WORKFLOW_VIEWER_AUDIENCE = "https://compensation-calculater-app.replit.app/audiences/practice-viewer";
export const WORKFLOW_VIEWER_ISSUER = "https://token.actions.githubusercontent.com";
const JWKS = WORKFLOW_VIEWER_ISSUER + "/.well-known/jwks";
const POLICY = {
  repository: "eliamrak/AutoMedia",
  repository_id: "1479586500",
  repository_owner_id: "297427513",
  repository_visibility: "private",
  workflow_ref: "eliamrak/AutoMedia/.github/workflows/agent-debugger-pilot.yml@refs/heads/main",
  ref: "refs/heads/main",
  event_name: "workflow_dispatch",
  run_attempt: "1",
};
type Jwk = { kty?: string; n?: string; e?: string; kid?: string; alg?: string; use?: string };
let cached: { until: number; keys: Jwk[] } | undefined;
let pending: Promise<Jwk[]> | undefined;
async function keysFromGitHub(): Promise<Jwk[]> {
  const now = Date.now();
  if (cached && cached.until > now) return cached.keys;
  if (pending) return pending;
  pending = (async () => {
    const res = await fetch(JWKS, { redirect: "error", signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw Error("GitHub identity keys unavailable");
    const data = await res.json() as { keys?: Jwk[] };
    if (!Array.isArray(data.keys) || data.keys.length > 32) throw Error("Invalid GitHub identity keys");
    cached = { until: Date.now() + 300_000, keys: data.keys };
    return data.keys;
  })().finally(() => { pending = undefined; });
  return pending;
}

function decodeObject(encoded: string): Record<string, unknown> {
  const obj: unknown = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw Error("Invalid identity data");
  return obj as Record<string, unknown>;
}
export async function verifiedViewerWorkflow(
  raw: string,
  readKeys = keysFromGitHub,
  now = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  try {
    if (raw.length > 14_000 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(raw)) return false;
    const [head, body, signature] = raw.split(".");
    if (!head || !body || !signature) return false;
    const h = decodeObject(head);
    if (h.alg !== "RS256" || typeof h.kid !== "string" || !/^[\w-]{1,160}$/.test(h.kid) || "crit" in h) return false;
    const p = decodeObject(body);
    if (p.iss !== WORKFLOW_VIEWER_ISSUER || p.aud !== WORKFLOW_VIEWER_AUDIENCE ||
      !Object.entries(POLICY).every(([claim, value]) => p[claim] === value)) return false;
    if (typeof p.iat !== "number" || typeof p.exp !== "number" ||
      !Number.isSafeInteger(p.iat) || !Number.isSafeInteger(p.exp) ||
      p.iat > now + 30 || p.iat < now - 300 || p.exp <= now || p.exp > p.iat + 600 ||
      (p.nbf !== undefined && (typeof p.nbf !== "number" || !Number.isSafeInteger(p.nbf) || p.nbf > now + 30))) return false;
    const matches = (await readKeys()).filter(k => k.kid === h.kid && k.kty === "RSA" &&
      (!k.alg || k.alg === "RS256") && (!k.use || k.use === "sig"));
    if (matches.length !== 1 || !matches[0]) return false;
    const pub = createPublicKey({ key: matches[0], format: "jwk" });
    return verifySignature("RSA-SHA256", Buffer.from(head + "." + body), pub, Buffer.from(signature, "base64url"));
  } catch {
    return false;
  }
}
