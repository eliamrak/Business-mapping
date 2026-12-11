import {
  randomBytes,
  scryptSync,
  randomUUID,
} from "node:crypto";
import { Router, type RequestHandler } from "express";
import { clerkClient, getAuth } from "@clerk/express";
import { eq } from "drizzle-orm";
import { db, hubUsersTable } from "@workspace/db";
import { z } from "@workspace/practice";
import { logger } from "./logger";
import { allowPracticeReviewRequest } from "./practice-review-access";
import { WORKFLOW_VIEWER_HEADER, WORKFLOW_VIEWER_HOST, verifiedViewerWorkflow } from "./workflow-viewer";

const hash = (password: string) => {
  const salt = randomBytes(16).toString("hex");
  return salt + ":" + scryptSync(password, salt, 64).toString("hex");
};

export const authRouter = Router();
authRouter.get("/auth/status", (_req, res) =>
  res.json({ localPreview: false, configured: true, provider: "clerk" }),
);

export const requireAccess: RequestHandler = async (req, res, next) => {
  // This short-lived GitHub credential is separate from Clerk login. It maps only
  // to the existing Viewer and is checked against the same live read allowlist.
  const workflowIdentity = req.get(WORKFLOW_VIEWER_HEADER);
  if (workflowIdentity !== undefined) {
    res.set("Cache-Control", "no-store");
    const email = process.env.PRACTICE_WORKFLOW_VIEWER_EMAIL?.trim().toLowerCase();
    const owner = process.env.EMC_OWNER_EMAIL?.trim().toLowerCase();
    if (process.env.PRACTICE_WORKFLOW_VIEWER_ENABLED !== "true" ||
      req.hostname.toLowerCase() !== WORKFLOW_VIEWER_HOST || !email || !owner || email === owner ||
      !allowPracticeReviewRequest(req.method, req.path, process.env.PRACTICE_AUDIT_VIEWER_ENABLED === "true") ||
      !await verifiedViewerWorkflow(workflowIdentity)) {
      return res.status(403).json({ error: "This workflow is not authorized for this Viewer action." });
    }
    try {
      const [account] = await db.select({ role: hubUsersTable.role, disabled: hubUsersTable.disabled })
        .from(hubUsersTable).where(eq(hubUsersTable.email, email));
      if (account?.role !== "audit_viewer" || account.disabled !== 0) {
        return res.status(403).json({ error: "The Practice Viewer is not active." });
      }
      res.locals.actor = email;
      res.locals.role = "audit_viewer";
      return next();
    } catch {
      return res.status(503).json({ error: "Could not verify the Practice Viewer." });
    }
  }

  if (
    req.path === "/healthz" ||
    (req.method === "GET" && /^\/clinicians\/by-token\/[^/]+$/.test(req.path))
  )
    return next();

  const auth = getAuth(req);
  if (!auth.isAuthenticated || !auth.userId)
    return res
      .status(401)
      .json({ error: "Sign in to continue.", code: "SIGN_IN_REQUIRED" });

  const claims = auth.sessionClaims as Record<string, unknown> | null;
  let email =
    typeof claims?.email === "string" ? claims.email.toLowerCase() : null;
  if (!email) {
    try {
      const user = await clerkClient.users.getUser(auth.userId);
      email = user.primaryEmailAddress?.emailAddress?.toLowerCase() ?? null;
    } catch (err) {
      logger.error({ err, userId: auth.userId }, "Failed to resolve Clerk user");
      return res.status(503).json({
        error: "Authentication is temporarily unavailable. Try again shortly.",
        code: "AUTH_LOOKUP_FAILED",
      });
    }
  }
  const ownerEmail = process.env.EMC_OWNER_EMAIL?.trim().toLowerCase();
  if (!ownerEmail)
    return res.status(503).json({
      error: "The dashboard owner has not been configured.",
      code: "AUTH_SETUP_REQUIRED",
    });
  let role = "owner";
  let actor = email ?? auth.userId;
  if (!email || email !== ownerEmail) {
    let user;
    try {
      [user] = await db
        .select()
        .from(hubUsersTable)
        .where(eq(hubUsersTable.email, email ?? ""));
    } catch (err) {
      logger.warn(
        { err, email },
        "Could not check invited user because the authorization table is unavailable",
      );
      user = undefined;
    }
    if (!user || user.disabled)
      return res.status(403).json({
        error: "This Google account has not been invited to the dashboard.",
        code: "INVITATION_REQUIRED",
      });
    role = user.role;
    actor = user.email;
  }
  if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
    const origin = req.get("origin"),
      allowed = process.env.APP_ORIGIN;
    if (allowed && (!origin || origin !== allowed))
      return res.status(403).json({
        error: "This request must come from the configured app origin.",
      });
  }
  res.locals.actor = actor;
  res.locals.role = role;
  if (role === "audit_viewer") {
    if (!allowPracticeReviewRequest(req.method, req.path, process.env.PRACTICE_AUDIT_VIEWER_ENABLED === "true")) {
      return res.status(403).json({ error: "The review account is read-only and this route is outside its scope." });
    }
    try {
      const identity = await clerkClient.users.getUser(auth.userId);
      const primary = identity.primaryEmailAddress;
      if (primary?.verification?.status !== "verified" || primary.emailAddress.toLowerCase() !== actor) {
        return res.status(403).json({ error: "The Viewer requires a verified primary email that matches the invitation." });
      }
    } catch {
      return res.status(503).json({ error: "Viewer identity could not be verified." });
    }
    res.set("Cache-Control", "no-store");
    return next();
  }
  if (
    role !== "owner" &&
    req.path !== "/auth/me" &&
    !/^\/(session-records|hub\/entry)(\/|$)/.test(req.path)
  )
    return res.status(403).json({
      error: "Owner access is required for financial and planning data.",
    });
  return next();
};
authRouter.get("/auth/me", requireAccess, (_req, res) =>
  res.json({
    actor: res.locals.actor,
    role: res.locals.role,
    ...(res.locals.role === "owner" && process.env.PRACTICE_AUDIT_VIEWER_ENABLED === "true"
      ? { auditViewerEnabled: true } : {}),
  }),
);
authRouter.get("/auth/users", requireAccess, async (_req, res) => {
  if (res.locals.role !== "owner") return res.sendStatus(403);
  return res.json(
    await db
      .select({
        id: hubUsersTable.id,
        email: hubUsersTable.email,
        name: hubUsersTable.name,
        role: hubUsersTable.role,
        disabled: hubUsersTable.disabled,
      })
      .from(hubUsersTable),
  );
});
authRouter.post("/auth/users", requireAccess, async (req, res) => {
  if (res.locals.role !== "owner") return res.sendStatus(403);
  const parsed = z
    .object({
      email: z.email(),
      name: z.string().trim().min(1).max(100),
      password: z.string().min(12).max(256).optional(),
      role: z.enum(["owner", "data_entry", "audit_viewer"]),
    })
    .safeParse(req.body);
  if (!parsed.success || (parsed.data.role !== "audit_viewer" && !parsed.data.password))
    return res.status(400).json({
      error:
        "Use a valid email, name, role and password of at least 12 characters (Google-only Viewer does not use a local password).",
    });
  if (parsed.data.role === "audit_viewer" && process.env.PRACTICE_AUDIT_VIEWER_ENABLED !== "true")
    return res.status(403).json({ error: "Read-only audit access is not enabled." });
  try {
    await db.insert(hubUsersTable).values({
      id: randomUUID(),
      email: parsed.data.email.toLowerCase(),
      name: parsed.data.name,
      role: parsed.data.role,
      passwordHash: hash(parsed.data.role === "audit_viewer" ? randomBytes(32).toString("hex") : parsed.data.password!),
    });
    return res.status(201).json({ ok: true });
  } catch {
    return res
      .status(409)
      .json({ error: "That email already has an account." });
  }
});
authRouter.patch("/auth/users/:id", requireAccess, async (req, res) => {
  if (res.locals.role !== "owner") return res.sendStatus(403);
  const parsed = z.object({ disabled: z.boolean() }).safeParse(req.body);
  if (!parsed.success || !z.uuid().safeParse(req.params.id).success)
    return res.status(400).json({ error: "Invalid account update." });
  const [user] = await db
    .update(hubUsersTable)
    .set({ disabled: parsed.data.disabled ? 1 : 0 })
    .where(eq(hubUsersTable.id, String(req.params.id)))
    .returning({ id: hubUsersTable.id });
  return user ? res.json(user) : res.sendStatus(404);
});
