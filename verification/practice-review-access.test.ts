import { test } from "node:test";
import assert from "node:assert/strict";
import { allowPracticeReviewRequest as allowed, practiceReviewContext, practiceReviewWorkspace } from "../artifacts/api-server/src/lib/practice-review-access.ts";

test("disabled unless explicitly configured", () => {
  assert.equal(allowed("GET", "/auth/me", false), false);
  assert.equal(allowed("GET", "/hub", false), false);
});
test("can read the named dashboard routes and compensation contexts", () => {
  for (const path of ["/auth/me", "/hub", "/hub/context", "/practice-imports/capabilities", "/business-goals", "/scenarios", "/practice-imports"]) {
    assert.equal(allowed("GET", path, true), true, path);
  }
});
test("cannot save edits, upload, change access or restore", () => {
  for (const path of ["/hub", "/auth/users", "/practice-imports/package", "/practice-imports/declarations", "/hub/backup/restore", "/session-records"]) {
    for (const verb of ["POST", "PUT", "PATCH", "DELETE"])
      assert.equal(allowed(verb, path, true), false, `${verb} ${path}`);
  }
});
test("cannot read bulk backups, attachments, accounts, or detail endpoints outside scope", () => {
  for (const path of ["/hub/backup", "/hub/export", "/hub/history", "/hub/attachments", "/hub/attachments/x/preview", "/auth/users", "/session-records/1/history", "/clinicians/by-token/x", "/practice-imports/billing-code-candidates", "/practice-imports/billing-resolution-candidates", "/scenarios/1", "/clinicians", "/staff", "/other"]) {
    assert.equal(allowed("GET", path, true), false, path);
  }
});

test("projects estimates and counts without share tokens, notes, attachments, or other data", () => {
  const canary = "fixture-must-not-cross";
  assert.deepEqual(practiceReviewContext({
    clinicians:[{id:1,label:"Fictional",sessionRate:125,shareToken:canary,notes:canary,unreviewed:canary}],
    staff:[{id:2,annualSalary:23,notes:canary}],
    sessions:[{id:3,clinicianId:1,completed:12,sourceAttachmentId:canary}],
  }),{clinicians:[{id:1,label:"Fictional",sessionRate:125}],staff:[{id:2,annualSalary:23}],sessions:[{id:3,clinicianId:1,completed:12}]});
});

test("preserves browser data shape without notes, links, or source attachments", () => {
  const current = { rows:[{id:1, billed:175, notes:"private", attachmentId:"file", shareToken:"token"}],
    correctionReason:"private", untouched:{name:"Fictional", amount:12}, updatedAt:null };
  assert.deepEqual(practiceReviewWorkspace(current), { rows:[{id:1,billed:175,notes:"",attachmentId:null,shareToken:null}],
    correctionReason:"", untouched:{name:"Fictional",amount:12}, updatedAt:null });
  assert.equal(current.rows[0]?.notes,"private");
});
