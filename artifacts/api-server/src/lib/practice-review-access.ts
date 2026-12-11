/**
 * Server-side read-only policy for the dedicated Practice Viewer.
 * Match exact router-local paths (Express req.path, not req.url).
 * Never grant the reviewer owner rights or permit product mutations.
 */
// First pass only. Add a route after verifying its response projection.
const REVIEW_READ_PATHS = new Set([
  "/auth/me",
  "/hub",
  "/hub/context",
  "/practice-imports/capabilities",
  "/practice-imports",
  "/business-goals",
  "/scenarios",
]);

export function allowPracticeReviewRequest(method: string, path: string, enabled: boolean): boolean {
  return enabled && (method === "GET" || method === "HEAD") && REVIEW_READ_PATHS.has(path);
}


// Only fields used to display cost/session projections are surfaced to this role.
// These projections intentionally leave out share links, notes and attachments.
const CLINICIAN_FIELDS = [
  "id", "goalId", "label", "roleType", "classification", "sessionRate",
  "sessionsPerWeek", "weeksWorkedPerYear", "preCapClinicianSplit",
  "preCapPracticeSplit", "capEnabled", "capAmount", "postCapClinicianSplit",
  "postCapPracticeSplit", "w2EmployerFicaPct", "futaSutaPct", "workersCompPct",
  "otherEmployerBurdenPct", "nonClinicalHoursPerWeek", "nonClinicalHourlyRate",
] as const;
const STAFF_FIELDS = [
  "id", "goalId", "label", "roleType", "classification", "annualSalary",
  "hourlyRate", "hoursPerWeek", "weeksPerYear", "w2EmployerFicaPct",
  "futaSutaPct", "workersCompPct", "otherEmployerBurdenPct",
] as const;
const SESSION_FIELDS = [
  "id", "clinicianId", "start", "end", "completed", "desired", "cancelled",
  "noShow", "scheduled", "inPerson", "telehealth", "revision", "updatedAt",
] as const;

function selectFields(row: Record<string, unknown>, fields: readonly string[]) {
  return Object.fromEntries(fields.filter(key => Object.hasOwn(row,key)).map(key => [key,row[key]]));
}

export function practiceReviewContext(context: {
  clinicians: Record<string,unknown>[];
  staff: Record<string,unknown>[];
  sessions: Record<string,unknown>[];
}) {
  return {
    clinicians:context.clinicians.map(row=>selectFields(row,CLINICIAN_FIELDS)),
    staff:context.staff.map(row=>selectFields(row,STAFF_FIELDS)),
    sessions:context.sessions.map(row=>selectFields(row,SESSION_FIELDS)),
  };
}

const PRIVATE_TEXT_FIELDS = new Set(["notes", "correctionReason"]);
const PRIVATE_LINK_FIELDS = new Set(["attachmentId", "sourceAttachmentId", "shareToken"]);
/** Preserve the workspace schema and computed values without private notes or document references. */
export function practiceReviewWorkspace(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(practiceReviewWorkspace);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key,
    PRIVATE_TEXT_FIELDS.has(key) ? "" : PRIVATE_LINK_FIELDS.has(key) ? null : practiceReviewWorkspace(item),
  ]));
}
