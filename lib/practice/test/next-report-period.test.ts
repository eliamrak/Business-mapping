import test from "node:test";
import assert from "node:assert/strict";
import { planNextReportPeriod, reconciliationServicePeriods, type StructuralReportRow, type StructuralSnapshot } from "../src/hub/next-report-period.ts";
import type { ImportDeclarations } from "../src/hub/import-declarations.ts";
import { prepareBillingChargeResolution } from "../src/hub/billing-evidence.ts";
import { billingChargeResolutionSchema, type BillingChargeResolution } from "../src/hub/billing-resolution.ts";

const ids = { oldAttendance: "attendance-00000001", oldBilling: "billing-00000001", attendance: "attendance-00000002", billing: "billing-00000002" };
const row = (clientId: string, serviceDate: string, sourceRowHash = clientId): StructuralReportRow => ({
  clientId, serviceDate, clinician: "Dr Lane", sourceRowHash, status: "show", location: "Room A", billingCode: "90837", totalFeeCharged: 100,
});
function fixture() {
  const carry = Array.from({ length: 25 }, (_, i) => row(`boundary-${i}`, "2026-10-07", `old-${i}`));
  const snapshots: StructuralSnapshot[] = [
    { id: ids.oldAttendance, kind: "attendance", sourceHash: "old-attendance", coverageStart: "2026-09-10", coverageEnd: "2026-10-12", rows: [...carry, row("overlap", "2026-10-12")] },
    { id: ids.oldBilling, kind: "billing", sourceHash: "old-billing", coverageStart: "2026-09-10", coverageEnd: "2026-10-12", rows: [row("billing-boundary", "2026-10-07"), row("overlap", "2026-10-12")] },
    { id: ids.attendance, kind: "attendance", sourceHash: "new-attendance", coverageStart: "2026-10-07", coverageEnd: "2026-10-21", rows: [...carry.map((r, i) => ({ ...r, sourceRowHash: `new-index-${i}` })), row("overlap", "2026-10-12", "new-overlap"), row("new", "2026-10-20")] },
    { id: ids.billing, kind: "billing", sourceHash: "new-billing", coverageStart: "2026-10-08", coverageEnd: "2026-10-21", rows: [row("overlap", "2026-10-12", "new-billing-overlap"), row("new", "2026-10-20")] },
  ];
  for (let i = 0; i < snapshots.length; i++) snapshots[i] = { ...snapshots[i], importedAt: i < 2 ? "2026-10-12T23:00:00Z" : "2026-10-22T09:00:00Z" };
  const data: ImportDeclarations = { version: 1, mappings: [{ sourceLabel: "Dr Lane", clinicianId: 1, clinicianLabel: "Dr Lane", teamId: 1 }],
    sourceSets: (["attendance", "billing"] as const).map((kind) => ({ kind, snapshotIds: [kind === "attendance" ? ids.oldAttendance : ids.oldBilling], clinicianIds: [1], start: "2026-09-10", end: "2026-10-12", complete: true })) };
  return { snapshots, storedDeclarations: { revision: 1, data, confirmedAt: "2026-10-13T00:00:00Z" },
    roster: [{ id: 1, label: "Dr Lane", goalId: 1 }], teamId: 1, newSourceIds: [ids.attendance, ids.billing], today: "2026-10-22" };
}
function changeRows(f: ReturnType<typeof fixture>, index: number, change: (rows: StructuralReportRow[]) => StructuralReportRow[]) {
  f.snapshots[index] = { ...f.snapshots[index], rows: change([...f.snapshots[index].rows]) };
}
function blocked(f: ReturnType<typeof fixture>, reason: RegExp) {
  const plan = planNextReportPeriod(f);
  assert.equal(plan.status, "blocked", JSON.stringify(plan));
  assert.equal(plan.data, undefined);
  assert.match(plan.reasons.join(" "), reason);
  return plan;
}

test("Oct 12 frozen sets imply Oct 7 fully ended, then Oct 8-21 with Oct 22 payday", () => {
  const f = fixture(), plan = planNextReportPeriod(f);
  assert.equal(plan.status, "ready", plan.reasons.join(" "));
  assert.deepEqual(plan.period, { start: "2026-10-08", end: "2026-10-21", payDate: "2026-10-22" });
  assert.deepEqual(plan.carryover, { rows: 25, matched: 25, conflicts: 0 });
  assert.deepEqual(plan.data!.sourceSets.slice(0, 2), f.storedDeclarations.data.sourceSets);
  assert.deepEqual(plan.data!.mappings, f.storedDeclarations.data.mappings);
  assert.deepEqual(plan.data!.sourceSets.slice(2).map((set) => [set.start, set.end, set.snapshotIds]), [
    ["2026-09-10", "2026-10-21", [ids.oldAttendance, ids.attendance]],
    ["2026-09-10", "2026-10-21", [ids.oldBilling, ids.billing]],
  ]);
});

function twoPeriodBatch() {
  const f = fixture();
  f.today = "2026-12-02";
  f.storedDeclarations.confirmedAt = "2026-10-22T10:00:00Z";
  for (const set of f.storedDeclarations.data.sourceSets) set.end = "2026-10-21";
  for (const i of [2, 3]) f.snapshots[i] = {
    ...f.snapshots[i], importedAt: "2026-12-02T18:35:04Z",
    coverageStart: "2026-10-22", coverageEnd: "2026-11-18",
    rows: [row("first", "2026-10-22"), row("second", "2026-11-05"), row("last", "2026-11-18")],
  };
  return f;
}

test("a saved two-period file can reconcile together after explicit coverage confirmation", () => {
  const f = twoPeriodBatch(), before = structuredClone(f);
  const waiting = blocked(f, /confirm that both full reports/i);
  assert.equal(waiting.reviewBatchThrough, "2026-11-18");
  const plan = planNextReportPeriod({ ...f, confirmedBatchThrough: "2026-11-18" });
  assert.equal(plan.status, "ready", plan.reasons.join(" "));
  assert.deepEqual(plan.period, { start: "2026-10-22", end: "2026-11-18", payDate: "2026-11-19" });
  assert.deepEqual(reconciliationServicePeriods(plan.period!.start, plan.period!.end), [
    { start: "2026-10-22", end: "2026-11-04", payDate: "2026-11-05" },
    { start: "2026-11-05", end: "2026-11-18", payDate: "2026-11-19" },
  ]);
  assert.deepEqual(plan.data!.sourceSets.slice(0, 2), f.storedDeclarations.data.sourceSets);
  assert.ok(plan.data!.sourceSets.slice(2).every(set => set.end === "2026-11-18"));
  assert.equal(planNextReportPeriod({ ...f, confirmedBatchThrough: "2026-12-02" }).status, "blocked");
  assert.deepEqual(f, before);
  assert.equal(planNextReportPeriod({ ...f, storedDeclarations: {
    revision: 2, confirmedAt: "2026-12-02T19:00:00Z", data: plan.data!,
  } }).status, "up-to-date");
});

test("explicit source date ranges reconcile both periods without a separate confirmation", () => {
  const f = twoPeriodBatch();
  const proof = { start: "2026-10-22", end: "2026-11-18", complete: true } as const;
  for (const i of [2, 3]) f.snapshots[i] = { ...f.snapshots[i], reportCoverage: proof };
  assert.equal(planNextReportPeriod(f).status, "ready");
  f.snapshots[3] = { ...f.snapshots[3], reportCoverage: null };
  assert.equal(planNextReportPeriod(f).status, "blocked");
  f.snapshots[3] = { ...f.snapshots[3], reportCoverage: proof, coverageEnd: "2026-11-19",
    rows: [...f.snapshots[3].rows, row("unfinished", "2026-11-19")] };
  assert.equal(planNextReportPeriod(f).status, "blocked");
  assert.equal(planNextReportPeriod(f).reviewBatchThrough, undefined);
});

test("confirmed batch still blocks conflicting repeat rows in the second period", () => {
  const f = twoPeriodBatch();
  changeRows(f, 3, rows => [...rows, { ...row("second", "2026-11-05", "changed-fee"), totalFeeCharged: 150 }]);
  const plan = planNextReportPeriod({ ...f, confirmedBatchThrough: "2026-11-18" });
  assert.equal(plan.status, "blocked");
  assert.equal(plan.data, undefined);
  assert.match(plan.reasons.join(" "), /billing/i);
});

function historicalAttendanceFixture() {
  const f = fixture();
  const historical = { ...row("historical-only", "2026-09-23"), clinician: "(deleted) Synthetic Former" };
  changeRows(f, 0, rows => [...rows, historical]);
  changeRows(f, 1, rows => [...rows, historical]);
  f.storedDeclarations.data.historicalBillingProviders = [{
    id: "00000000-0000-4000-8000-000000000001", sourceLabel: historical.clinician,
    sourceSets: [{ snapshotIds: [ids.oldBilling], start: "2026-09-10", end: "2026-10-12", complete: true }],
  }];
  return f;
}

test("confirmed historical billing-only identity does not invalidate frozen attendance", () => {
  const f = historicalAttendanceFixture(), before = structuredClone(f);
  const plan = planNextReportPeriod(f);
  assert.equal(plan.status, "ready", plan.reasons.join(" "));
  assert.deepEqual(plan.period, { start: "2026-10-08", end: "2026-10-21", payDate: "2026-10-22" });
  assert.deepEqual(plan.carryover, { rows: 25, matched: 25, conflicts: 0 });
  assert.deepEqual(plan.data!.historicalBillingProviders, f.storedDeclarations.data.historicalBillingProviders);
  assert.deepEqual(plan.data!.sourceSets.slice(0, 2), f.storedDeclarations.data.sourceSets);
  assert.ok(plan.data!.sourceSets.every(set => set.clinicianIds.every(id => id === 1)));
  assert.deepEqual(plan.data!.mappings, f.storedDeclarations.data.mappings);
  assert.deepEqual(f, before);
});

test("frozen historical attendance still needs its existing explicit classification", () => {
  const f = historicalAttendanceFixture();
  f.storedDeclarations.data.historicalBillingProviders = [];
  const plan = blocked(f, /Frozen member attendance-00000001 has an unmapped or out-of-scope provider/);
  assert.ok(plan.reasons.some(reason => reason.includes(JSON.stringify("(deleted) Synthetic Former"))));
});

test("one confirmed historical identity never admits a different unmapped frozen provider", () => {
  const f = historicalAttendanceFixture();
  changeRows(f, 0, rows => [...rows, { ...row("genuinely-unmapped", "2026-09-23"), clinician: "Synthetic Unknown" }]);
  const plan = blocked(f, /Frozen member attendance-00000001 has an unmapped or out-of-scope provider/);
  assert.ok(plan.reasons.some(reason => reason.includes(JSON.stringify("Synthetic Unknown"))));
});

test("frozen historical exclusion does not admit incoming historical or new attendance providers", () => {
  for (const clinician of ["(deleted) Synthetic Former", "Synthetic Unknown"]) {
    const f = historicalAttendanceFixture();
    changeRows(f, 2, rows => [...rows, { ...row("incoming-other", "2026-10-20"), clinician }]);
    const plan = blocked(f, /Selected attendance provider lacks valid prior confirmed team scope/);
    assert.ok(plan.reasons.some(reason => reason.includes(JSON.stringify(clinician))));
  }
});

test("excluded historical carryover cannot masquerade as an admitted clinician visit", () => {
  const f = historicalAttendanceFixture();
  changeRows(f, 2, rows => [...rows, { ...row("historical-only", "2026-09-23"), clinician: "(deleted) Synthetic Former" }]);
  const plan = blocked(f, /Selected attendance provider lacks valid prior confirmed team scope/);
  assert.match(plan.reasons.join(" "), /novel facts without previously admitted complete source evidence/);
  assert.deepEqual(plan.carryover, { rows: 26, matched: 25, conflicts: 1 });
});

test("25 occupied Oct 7 rows cannot manufacture prior period proof", () => {
  const f = fixture();
  f.storedDeclarations.data.sourceSets = [];
  blocked(f, /previously confirmed provider scope/);
  const partial = fixture();
  for (const set of partial.storedDeclarations.data.sourceSets) set.start = "2026-10-07";
  blocked(partial, /No shared fully ended canonical period/);
});

test("period does not follow raw min/max, snapshot order or upload metadata", () => {
  const f = fixture();
  f.snapshots.reverse();
  assert.equal(planNextReportPeriod(f).period?.start, "2026-10-08");
  // The incoming export is sparse, with no occupied last service day.
  assert.ok(f.snapshots.every((source) => source.rows.every((r) => r.serviceDate !== "2026-10-21")));
  assert.equal(planNextReportPeriod(f).status, "ready");
});

test("carryover matching ignores source and index hashes but preserves exact multiplicity", () => {
  const f = fixture();
  changeRows(f, 0, (rows) => [...rows, { ...rows[0], sourceRowHash: "second-old-visit" }]);
  changeRows(f, 2, (rows) => [...rows, { ...rows[0], sourceRowHash: "second-new-visit" }]);
  const plan = planNextReportPeriod(f);
  assert.equal(plan.status, "ready", plan.reasons.join(" "));
  assert.deepEqual(plan.carryover, { rows: 26, matched: 26, conflicts: 0 });
  changeRows(f, 2, (rows) => [...rows, { ...rows[0], sourceRowHash: "third-visit" }]);
  assert.equal(blocked(f, /carryover.*changed facts or multiplicity/).carryover.conflicts, 3);
});

test("changed status, location, code and novel carryovers block with specific reasons", () => {
  for (const patch of [{ status: "cancelled" }, { location: "Room B" }, { billingCode: "90834" }, { clientId: "novel" }]) {
    const f = fixture();
    changeRows(f, 2, (rows) => rows.map((r, i) => i === 0 ? { ...r, ...patch } : r));
    const plan = blocked(f, /attendance carryover 2026-10-07: changed facts|novel facts/);
    assert.equal(plan.carryover.conflicts, 1);
  }
});

test("billing carryovers compare canonical fees and require admitted complete history", () => {
  const f = fixture();
  f.snapshots[3] = { ...f.snapshots[3], coverageStart: "2026-10-07", rows: [...f.snapshots[3].rows, row("billing-boundary", "2026-10-07", "different-index")] };
  assert.equal(planNextReportPeriod(f).status, "ready");
  changeRows(f, 3, (rows) => rows.map((r) => r.serviceDate === "2026-10-07" ? { ...r, totalFeeCharged: 101 } : r));
  blocked(f, /billing carryover.*changed facts/);
  const unadmitted = fixture();
  changeRows(unadmitted, 2, (rows) => rows.map((r, i) => i === 0 ? { ...r, serviceDate: "2026-09-09" } : r));
  unadmitted.snapshots[2] = { ...unadmitted.snapshots[2], coverageStart: "2026-09-09" };
  blocked(unadmitted, /novel facts without previously admitted complete source evidence/);
});

test("conflicting admitted sources cannot choose an arbitrary carryover winner", () => {
  const f = fixture();
  const id = "attendance-00000003";
  f.snapshots.push({ ...f.snapshots[0], id, sourceHash: "conflicting-old", rows: f.snapshots[0].rows.map((r, i) => i === 0 ? { ...r, status: "no show" } : r) });
  f.storedDeclarations.data.sourceSets[0].snapshotIds.push(id);
  blocked(f, /carryover.*changed facts/);
});

test("next-period overlap detects changed attendance status, billing fee and multiplicity", () => {
  for (const [index, patch] of [[2, { status: "cancelled" }], [3, { totalFeeCharged: 99 }]] as const) {
    const f = fixture();
    changeRows(f, index, (rows) => rows.map((r) => r.clientId === "overlap" ? { ...r, ...patch } : r));
    blocked(f, /overlapping facts\/status\/fees or multiplicity conflict/);
  }
  const f = fixture();
  changeRows(f, 2, (rows) => [...rows, { ...rows.find((r) => r.clientId === "overlap")!, sourceRowHash: "extra" }]);
  blocked(f, /multiplicity conflict/);
});

test("one export's October 14 show and cancellation remain intact without a false contradiction", () => {
  const f = fixture();
  const show = row("same-day-observations", "2026-10-14", "same-day-show");
  changeRows(f, 2, rows => [...rows, show, { ...show, sourceRowHash: "same-day-cancel", status: "cancelled" }]);
  const before = structuredClone(f), plan = planNextReportPeriod(f);
  assert.equal(plan.status, "ready", plan.reasons.join(" "));
  assert.deepEqual(plan.carryover, { rows: 25, matched: 25, conflicts: 0 });
  assert.deepEqual(f, before);
  changeRows(f, 2, rows => [...rows, { ...rows.find(r => r.clientId === "overlap")!, status: "cancelled", sourceRowHash: "other-status" }]);
  blocked(f, /attendance overlapping facts\/status\/fees or multiplicity conflict on 2026-10-12/);
});

test("billing conflict diagnostics expose changed field names, source IDs and counts only", () => {
  for (const patch of [{ totalFeeCharged: 987.65 }, { billingCode: "PRIVATE-CODE" }, { visitKind: "PRIVATE-KIND" }, { cancellationSubtype: "PRIVATE-SUBTYPE" }]) {
    const f = fixture();
    changeRows(f, 3, rows => rows.map(r => r.clientId === "overlap" ? { ...r, ...patch } : r));
    for (let index = 0; index < f.snapshots.length; index++) changeRows(f, index, rows => rows.map(r => ({ ...r, clientId: `PRIVATE-CLIENT-${r.clientId}`, sourceRowHash: `PRIVATE-HASH-${r.sourceRowHash}` })));
    const before = structuredClone(f), plan = blocked(f, /billing overlapping facts\/status\/fees or multiplicity conflict/);
    const reason = plan.reasons.find(r => r.startsWith("billing overlapping"))!;
    assert.ok(reason.includes(`Fields: ${Object.keys(patch)[0]}.`), reason);
    assert.ok(reason.includes(`Sources: ${ids.oldBilling} (1 row), ${ids.billing} (1 row).`), reason);
    for (const value of ["overlap", "PRIVATE-CODE", "PRIVATE-KIND", "PRIVATE-SUBTYPE", "987.65"]) assert.ok(!reason.includes(value === "overlap" ? '"overlap"' : value));
    for (const source of f.snapshots) for (const r of source.rows) { assert.ok(!reason.includes(r.sourceRowHash)); assert.ok(!reason.includes(r.clientId)); }
    assert.deepEqual(f, before);
  }
});

test("billing diagnostic distinguishes row-count changes from changed field values", () => {
  const f = fixture();
  changeRows(f, 3, rows => [...rows, { ...rows.find(r => r.clientId === "overlap")!, sourceRowHash: "extra-charge-copy" }]);
  const plan = blocked(f, /billing overlapping facts/), reason = plan.reasons.find(r => r.startsWith("billing overlapping"))!;
  assert.match(reason, /Fields: rowCount\./);
  assert.ok(reason.includes(`${ids.oldBilling} (1 row), ${ids.billing} (2 rows)`));
});

test("billing association changes remain blocked even when individual value sets match", () => {
  const f = fixture();
  for (const index of [1, 3]) changeRows(f, index, rows => [...rows.filter(r => r.clientId !== "overlap"),
    { ...row("association-private", "2026-10-12", `first-${index}`), billingCode: "90837", totalFeeCharged: index === 1 ? 100 : 125 },
    { ...row("association-private", "2026-10-12", `second-${index}`), billingCode: "90785", totalFeeCharged: index === 1 ? 125 : 100 }]);
  const plan = blocked(f, /billing overlapping facts/), reason = plan.reasons.find(r => r.startsWith("billing overlapping"))!;
  assert.match(reason, /Fields: rowAssociation\./);
  assert.ok(!reason.includes("association-private"));
});

test("billing reconciler blocks ambiguous repeated charges and hash collisions", () => {
  const f = fixture();
  changeRows(f, 3, (rows) => [...rows, { ...rows[1], sourceRowHash: "second-charge" }]);
  blocked(f, /Billing evidence requires reconciliation/);
  const collision = fixture();
  changeRows(collision, 3, (rows) => rows.map((r) => ({ ...r, sourceRowHash: "collision" })));
  blocked(collision, /Billing evidence requires reconciliation/);
});

test("missing members, invalid dates and all-member containment revalidate old proof", () => {
  const missing = fixture(); missing.snapshots.shift(); blocked(missing, /missing member/);
  for (const serviceDate of ["2026-09-09", "2026-10-13", "2026-02-30"]) {
    const f = fixture();
    changeRows(f, 0, (rows) => [...rows, row("outside", serviceDate)]);
    blocked(f, /outside its confirmed bounds/);
  }
  const duplicate = fixture(); duplicate.snapshots.push(duplicate.snapshots[0]); blocked(duplicate, /Duplicate snapshot identity/);
});

test("stale, moved, renamed, absent and different-team mappings cannot advance", () => {
  const edits = [
    (f: ReturnType<typeof fixture>) => { f.roster[0].goalId = 2; },
    (f: ReturnType<typeof fixture>) => { f.roster[0].label = "Renamed"; },
    (f: ReturnType<typeof fixture>) => { f.roster = []; },
    (f: ReturnType<typeof fixture>) => { f.teamId = 2; },
    (f: ReturnType<typeof fixture>) => { f.storedDeclarations.data.mappings = []; },
  ];
  for (const edit of edits) { const f = fixture(); edit(f); blocked(f, /mapping|mapped source evidence/); }
});

test("common frozen provider scope permits sparse next reports without inventing a new provider", () => {
  const f = fixture();
  f.roster.push({ id: 2, label: "Dr Quiet", goalId: 1 });
  f.storedDeclarations.data.mappings.push({ sourceLabel: "Dr Quiet", clinicianId: 2, clinicianLabel: "Dr Quiet", teamId: 1 });
  for (const set of f.storedDeclarations.data.sourceSets) set.clinicianIds.push(2);
  for (const i of [0, 1]) changeRows(f, i, (rows) => [...rows, { ...row("quiet", "2026-09-24"), clinician: "Dr Quiet" }]);
  const plan = planNextReportPeriod(f);
  assert.equal(plan.status, "ready", plan.reasons.join(" "));
  assert.deepEqual(plan.data!.sourceSets.at(-1)!.clinicianIds, [1, 2]);
  f.storedDeclarations.data.sourceSets[1].clinicianIds = [1];
  blocked(f, /out-of-scope provider|common previously confirmed provider scope/);
});

test("gapped history cannot become a new combined complete range", () => {
  const f = fixture();
  for (const kind of ["attendance", "billing"] as const) {
    const id = `${kind}-00000004`;
    f.snapshots.push({ id, kind, sourceHash: id, coverageStart: "2026-08-01", coverageEnd: "2026-08-02", rows: [row("earlier", "2026-08-01")] });
    f.storedDeclarations.data.sourceSets.push({ kind, snapshotIds: [id], clinicianIds: [1], start: "2026-08-01", end: "2026-08-02", complete: true });
  }
  blocked(f, /coverage gap/);
});

test("unfinished period and future out-of-period billing cannot be declared complete", () => {
  const f = fixture(); f.today = "2026-10-14"; blocked(f, /has not ended/);
  const future = fixture();
  future.snapshots[3] = { ...future.snapshots[3], coverageEnd: "2026-10-22", rows: [...future.snapshots[3].rows, row("future", "2026-10-22")] };
  blocked(future, /future\/out-of-period facts/);
  const advancedOld = fixture();
  advancedOld.snapshots[0] = { ...advancedOld.snapshots[0], coverageEnd: "2026-11-04", rows: [...advancedOld.snapshots[0].rows, row("advanced", "2026-11-04")] };
  advancedOld.storedDeclarations.data.sourceSets[0].end = "2026-11-04";
  advancedOld.today = "2026-11-05";
  blocked(advancedOld, /cannot contain all frozen and selected member rows/);
});

test("a stale saved package cannot extend the calendar using occupied old rows", () => {
  const f = fixture();
  f.snapshots[2] = { ...f.snapshots[2], coverageEnd: "2026-10-07", rows: f.snapshots[2].rows.filter((r) => r.serviceDate === "2026-10-07") };
  blocked(f, /coverage does not intersect the next period/);
});

test("contractor Sep 24 payday remains the day after Sep 10-23 canonical service", () => {
  const f = fixture();
  for (const i of [0, 1]) {
    f.snapshots[i] = { ...f.snapshots[i], coverageEnd: "2026-09-23", rows: [row("previous", "2026-09-23")] };
    f.storedDeclarations.data.sourceSets[i].end = "2026-09-23";
  }
  for (const i of [2, 3]) f.snapshots[i] = { ...f.snapshots[i], coverageStart: "2026-09-24", coverageEnd: "2026-10-07", rows: [row("next", "2026-10-06")] };
  f.today = "2026-10-08";
  const plan = planNextReportPeriod(f);
  assert.equal(plan.status, "ready", plan.reasons.join(" "));
  assert.deepEqual(plan.period, { start: "2026-09-24", end: "2026-10-07", payDate: "2026-10-08" });
});

test("invalid calendar and absent confirmation produce blocked results without throwing", () => {
  const f = fixture(); f.today = "2026-02-30"; blocked(f, /valid calendar today/);
  assert.equal(planNextReportPeriod({ ...fixture(), storedDeclarations: null }).status, "blocked");
});

test("only the exact saved pair is selected; unchecked older sources remain excluded", () => {
  const f = fixture();
  f.snapshots.push({ ...f.snapshots[2], id: "attendance-00000005", sourceHash: "excluded", rows: [row("unchecked", "2026-12-31")] });
  const plan = planNextReportPeriod(f);
  assert.equal(plan.status, "ready", plan.reasons.join(" "));
  assert.ok(plan.data!.sourceSets.every((set) => !set.snapshotIds.includes("attendance-00000005")));
  for (const selected of [[], [ids.attendance], [ids.attendance, ids.attendance], [ids.attendance, "billing-ffffffff"], [ids.attendance, ids.billing, ids.oldBilling]]) {
    f.newSourceIds = selected; blocked(f, /exact saved next-period source pair|missing|exactly one billing/);
  }
});

test("an already included package is up-to-date and returns no proposal", () => {
  const f = fixture(), first = planNextReportPeriod(f);
  f.storedDeclarations = { ...f.storedDeclarations, revision: 2, data: first.data! };
  const again = planNextReportPeriod(f);
  assert.equal(again.status, "up-to-date");
  assert.equal(again.data, undefined);
  assert.deepEqual(again.period, first.period);
});

test("planner never mutates readonly inputs, mappings, source sets or historical registry", () => {
  const f = fixture();
  f.storedDeclarations.data.historicalBillingProviders = [];
  const before = structuredClone(f);
  function freeze(value: unknown) {
    if (value && typeof value === "object") { Object.values(value).forEach(freeze); Object.freeze(value); }
  }
  freeze(f);
  const plan = planNextReportPeriod(f);
  assert.equal(plan.status, "ready", plan.reasons.join(" "));
  plan.data!.mappings[0].clinicianLabel = "Proposal-only edit";
  assert.deepEqual(f, before);
  assert.deepEqual(plan.data!.historicalBillingProviders, []);
});

test("late versus ordinary cancellation is a changed carryover fact and reasons omit client keys", () => {
  const f = fixture();
  changeRows(f, 0, (rows) => rows.map((r, i) => i === 0 ? { ...r, status: "cancelled", cancellationSubtype: "late" } : r));
  changeRows(f, 2, (rows) => rows.map((r, i) => i === 0 ? { ...r, status: "cancelled", cancellationSubtype: "ordinary" } : r));
  const plan = blocked(f, /attendance carryover 2026-10-07: changed facts/);
  assert.equal(plan.carryover.conflicts, 1);
  for (const source of f.snapshots) for (const r of source.rows) assert.ok(!plan.reasons.some((reason) => reason.includes(r.clientId)));
});

test("late-cancel differences between exports block while one export retains multiple appointments", () => {
  const f = fixture();
  for (const index of [0, 2]) changeRows(f, index, (rows) => rows.map((r) => r.clientId === "overlap"
    ? { ...r, status: "cancelled", cancellationSubtype: index === 0 ? "late" : "ordinary" } : r));
  blocked(f, /overlapping facts/);
  const within = fixture();
  changeRows(within, 2, (rows) => [...rows.map((r) => r.clientId === "new" ? { ...r, status: "cancelled", cancellationSubtype: "late" } : r),
    { ...row("new", "2026-10-20", "other-cancel"), status: "cancelled", cancellationSubtype: "ordinary" }]);
  const before = structuredClone(within), plan = planNextReportPeriod(within);
  assert.equal(plan.status, "ready", plan.reasons.join(" "));
  assert.deepEqual(within, before);
});

function approvedFixture(amounts: readonly number[]) {
  const f = fixture();
  const charges = amounts.map((amount, i) => ({ ...row("approved-encounter", "2026-10-12", `approved-anchor-${i}`), totalFeeCharged: amount }));
  changeRows(f, 1, (rows) => [...rows.filter((r) => r.clientId !== "overlap"), ...charges]);
  changeRows(f, 3, (rows) => [...rows.filter((r) => r.clientId !== "overlap"), ...charges.map((r, i) => ({ ...r, sourceRowHash: `shifted-charge-${i}` }))]);
  const draft = prepareBillingChargeResolution(charges.map((r) => ({ row: { ...r, totalFeeCharged: r.totalFeeCharged! }, snapshotId: ids.oldBilling })));
  assert.ok(draft);
  const approval = billingChargeResolutionSchema.parse({ ...draft, clinicianId: 1, id: "00000000-0000-4000-8000-000000000001", approvalToken: "a".repeat(64),
    confirmedAt: "2026-10-16T00:00:00Z", approvalNote: "Synthetic approved two-charge encounter" });
  return { ...f, billingResolutions: [approval] as readonly BillingChargeResolution[] };
}

test("approved two-charge evidence keeps labels, original anchors and the journal unchanged", () => {
  for (const amounts of [[135, 150], [175, 175], [150, 150], [100, 125], [200, 200]]) {
    const f = approvedFixture(amounts), before = structuredClone(f);
    const plan = planNextReportPeriod(f);
    assert.equal(plan.status, "ready", plan.reasons.join(" "));
    assert.deepEqual(f, before);
    assert.ok(!("billingResolutions" in plan.data!));
    assert.equal(planNextReportPeriod({ ...f, billingResolutions: [] }).status, "blocked");
  }
});

test("a valid approval can cover a partial re-export but cannot forgive changed clinical facts", () => {
  const f = approvedFixture([135, 150]);
  changeRows(f, 3, (rows) => rows.filter((r) => r.sourceRowHash !== "shifted-charge-1"));
  assert.equal(planNextReportPeriod(f).status, "ready");
  changeRows(f, 3, (rows) => rows.map((r) => r.clientId === "approved-encounter" ? { ...r, cancellationSubtype: "late" } : r));
  assert.equal(planNextReportPeriod(f).status, "blocked");
});

test("approvals never cover extra charges, stale mappings or multiple competing approvals", () => {
  const f = approvedFixture([175, 175]);
  changeRows(f, 3, (rows) => [...rows, { ...rows.find((r) => r.clientId === "approved-encounter")!, sourceRowHash: "unapproved-third" }]);
  assert.equal(planNextReportPeriod(f).status, "blocked");
  const moved = approvedFixture([135, 150]); moved.roster[0].goalId = 2;
  assert.equal(planNextReportPeriod(moved).status, "blocked");
  const competing = approvedFixture([135, 150]);
  competing.billingResolutions = [...competing.billingResolutions, { ...competing.billingResolutions[0], id: "00000000-0000-4000-8000-000000000002" }];
  assert.equal(planNextReportPeriod(competing).status, "blocked");
});

const codeSourceA = "billing-00000003", codeSourceB = "billing-00000004";
function codeConflictFixture(codeA: StructuralReportRow["billingCode"], codeB: StructuralReportRow["billingCode"], incomingCodes: StructuralReportRow["billingCode"][]) {
  const f = fixture();
  const charge = { ...row("PRIVATE-DIAGNOSTIC-CLIENT", "2026-10-12", "PRIVATE-DIAGNOSTIC-HASH-A"), billingCode: codeA, totalFeeCharged: 987.65 };
  for (const [id, billingCode] of [[codeSourceA, codeA], [codeSourceB, codeB]] as const) {
    f.snapshots.push({ ...f.snapshots[1], id, sourceHash: `PRIVATE-SOURCE-HASH-${id}`, rows: [{ ...charge, billingCode, sourceRowHash: `PRIVATE-ROW-HASH-${id}` }] });
    f.storedDeclarations.data.sourceSets[1].snapshotIds.push(id);
  }
  changeRows(f, 3, rows => [...rows, ...incomingCodes.map((billingCode, index) => ({ ...charge, billingCode, sourceRowHash: `PRIVATE-INCOMING-HASH-${index}` }))]);
  return f;
}

function codeConflictReason(f: ReturnType<typeof fixture>) {
  const before = structuredClone(f), plan = blocked(f, /billing overlapping facts\/status\/fees or multiplicity conflict/);
  const reason = plan.reasons.find(reason => reason.includes(`Sources: ${codeSourceA} (1 row), ${codeSourceB} (1 row).`));
  assert.ok(reason, JSON.stringify(plan.reasons));
  assert.match(reason, /Fields: billingCode\./);
  assert.deepEqual(plan.carryover, { rows: 25, matched: 25, conflicts: 0 });
  assert.deepEqual(f, before);
  const diagnostics = JSON.stringify(plan.reasons);
  for (const source of f.snapshots) for (const r of source.rows) {
    assert.ok(!diagnostics.includes(JSON.stringify(r.clientId)), diagnostics);
    assert.ok(!diagnostics.includes(JSON.stringify(r.sourceRowHash)), diagnostics);
    for (const value of [r.clientId, r.sourceRowHash]) if (/PRIVATE|approved-|shifted-charge/.test(value)) assert.ok(!diagnostics.includes(value), diagnostics);
    if (r.billingCode?.trim() && r.billingCode.trim() !== "0") assert.ok(!diagnostics.toLowerCase().includes(r.billingCode.trim().toLowerCase()), diagnostics);
    if (r.totalFeeCharged && !Number.isInteger(r.totalFeeCharged)) assert.ok(!diagnostics.includes(String(r.totalFeeCharged)), diagnostics);
  }
  return reason;
}

// Blank-code rows with distinct hashes form ambiguous canonical evidence: unknown applicability is unverified, not none.
for (const [name, incomingCodes, counts, applicabilityA] of [
  ["A", [undefined], [1, 1, 0, 0], "unverified"],
  ["B", ["0"], [1, 0, 1, 0], "none"],
  ["neither", ["PRIVATE-CODE-NEITHER"], [1, 0, 0, 1], "none"],
  ["absent", [], [0, 0, 0, 0], "none"],
  ["multiple", [null, "0", "PRIVATE-CODE-NEITHER", "  "], [4, 2, 1, 1], "unverified"],
] as const) test(`old-old missing versus explicit zero code diagnostic counts incoming ${name}`, () => {
  const f = codeConflictFixture(undefined, "0", [...incomingCodes]);
  const reason = codeConflictReason(f);
  assert.match(reason, /Code classification A: missing; B: explicit 0\./);
  const [total, a, b, neither] = counts;
  assert.ok(reason.includes(`Incoming rows: ${total}; code matches A: ${a}, B: ${b}, neither: ${neither}.`), reason);
  assert.ok(reason.includes(`Approval applicability A: ${applicabilityA}; B: none.`), reason);
});

for (const [name, codeA, codeB, classificationA, classificationB, applicabilityB] of [
  ["null and nonempty", null, "PRIVATE-CODE-B", "missing", "nonempty", "none"],
  ["blank and zero", " \t ", " 0 ", "missing", "explicit 0", "none"],
  ["zero and nonempty", "0", "PRIVATE-CODE-B", "explicit 0", "nonempty", "none"],
  ["nonempty and missing", "PRIVATE-CODE-A", undefined, "nonempty", "missing", "unverified"],
  ["two nonempty codes", "PRIVATE-CODE-A", "PRIVATE-CODE-B", "nonempty", "nonempty", "none"],
] as const) test(`billing code classifications expose categories only for ${name}`, () => {
  const reason = codeConflictReason(codeConflictFixture(codeA, codeB, [codeB]));
  assert.ok(reason.includes(`Code classification A: ${classificationA}; B: ${classificationB}.`), reason);
  assert.match(reason, /Incoming rows: 1; code matches A: 0, B: 1, neither: 0\./);
  assert.ok(reason.includes(`Approval applicability A: none; B: ${applicabilityB}.`), reason);
});

for (const applicability of ["accepted", "stale"] as const) test(`a safely computed ${applicability} approval never unblocks a billing code conflict`, () => {
  const f = approvedFixture([913.27, 927.41]);
  const charge = f.snapshots[1].rows.find(r => r.clientId === "approved-encounter")!;
  for (const [id, billingCode] of [[codeSourceA, charge.billingCode], [codeSourceB, "PRIVATE-CODE-B"]] as const) {
    f.snapshots.push({ ...f.snapshots[1], id, sourceHash: `PRIVATE-SOURCE-HASH-${id}`, rows: [{ ...charge, billingCode, sourceRowHash: `PRIVATE-PARTIAL-HASH-${id}` }] });
    f.storedDeclarations.data.sourceSets[1].snapshotIds.push(id);
  }
  changeRows(f, 3, rows => rows.filter(r => r.sourceRowHash !== "shifted-charge-1"));
  if (applicability === "stale") changeRows(f, 1, rows => rows.map(r => r.sourceRowHash === "approved-anchor-1" ? { ...r, sourceRowHash: "PRIVATE-CHANGED-ANCHOR" } : r));
  const reason = codeConflictReason(f);
  assert.match(reason, /Code classification A: nonempty; B: nonempty\./);
  assert.match(reason, /Incoming rows: 1; code matches A: 1, B: 0, neither: 0\./);
  assert.ok(reason.includes(`Approval applicability A: ${applicability}; B: none.`), reason);
  assert.equal(planNextReportPeriod({ ...f, billingResolutions: [] }).status, "blocked");
});

test("a hash group joining different billing codes reports unverified applicability on both sides", () => {
  const f = codeConflictFixture(undefined, "0", []);
  for (const index of [4, 5]) changeRows(f, index, rows => rows.map(r => ({ ...r, sourceRowHash: "PRIVATE-COLLIDING-HASH" })));
  assert.match(codeConflictReason(f), /Approval applicability A: unverified; B: unverified\./);
});

test("a hash group joining different clients with the same code reports unverified applicability", () => {
  const f = codeConflictFixture("PRIVATE-CODE-A", "PRIVATE-CODE-B", []);
  changeRows(f, 4, rows => [...rows, { ...rows[0], clientId: "ZZZ-PRIVATE-OTHER-CLIENT" }]);
  assert.match(codeConflictReason(f), /Approval applicability A: unverified; B: none\./);
});

test("code classifications and approval applicability are limited to single-row code-only conflicts", () => {
  for (const patch of [{ totalFeeCharged: 654.32 }, { visitKind: "PRIVATE-VISIT-KIND" }]) {
    const f = codeConflictFixture(undefined, "0", []);
    changeRows(f, 5, rows => rows.map(r => ({ ...r, ...patch })));
    const plan = blocked(f, /billing overlapping facts\/status\/fees or multiplicity conflict/);
    const reason = plan.reasons.find(reason => reason.includes(`Sources: ${codeSourceA} (1 row), ${codeSourceB} (1 row).`))!;
    assert.ok(reason);
    assert.ok(!reason.includes("Code classification"), reason);
    assert.ok(!reason.includes("Approval applicability"), reason);
  }
  const f = codeConflictFixture(undefined, "0", []);
  changeRows(f, 5, rows => [...rows, { ...rows[0], sourceRowHash: "PRIVATE-SECOND-ROW-HASH" }]);
  const plan = blocked(f, /billing overlapping facts\/status\/fees or multiplicity conflict/);
  const reason = plan.reasons.find(reason => reason.includes(`Sources: ${codeSourceA} (1 row), ${codeSourceB} (2 rows).`))!;
  assert.ok(reason);
  assert.match(reason, /Fields: billingCode, rowCount\./);
  assert.ok(!reason.includes("Code classification"), reason);
  assert.ok(!reason.includes("Approval applicability"), reason);
});

test("selected sources present before or at the latest confirmation cannot auto-enable an old exclusion", () => {
  for (const index of [2, 3]) for (const importedAt of ["2026-10-12T23:59:59Z", "2026-10-13T00:00:00Z", "2026-10-12T20:00:00-04:00"]) {
    const f = fixture();
    f.snapshots[index] = { ...f.snapshots[index], importedAt };
    const before = structuredClone(f);
    blocked(f, /existing excluded or previously reviewed source.*last declaration confirmation/);
    assert.deepEqual(f, before);
  }
});

test("new Oct 22 imports after Oct 13 confirmation remain ready with calendar-derived dates", () => {
  const f = fixture();
  const plan = planNextReportPeriod(f);
  assert.equal(plan.status, "ready", plan.reasons.join(" "));
  assert.deepEqual(plan.period, { start: "2026-10-08", end: "2026-10-21", payDate: "2026-10-22" });
  // A later upload timestamp cannot move the canonical period.
  for (const i of [2, 3]) f.snapshots[i] = { ...f.snapshots[i], importedAt: "2026-10-23T09:00:00Z" };
  assert.deepEqual(planNextReportPeriod(f).period, plan.period);
});

test("already included package stays up-to-date after a later declaration confirmation", () => {
  const f = fixture(), first = planNextReportPeriod(f);
  f.storedDeclarations = { revision: 2, data: first.data!, confirmedAt: "2026-10-22T10:00:00Z" };
  assert.equal(planNextReportPeriod(f).status, "up-to-date");
});

test("available but malformed provenance blocks; optional absent timestamps remain supported", () => {
  const f = fixture();
  f.snapshots[2] = { ...f.snapshots[2], importedAt: "invalid" };
  blocked(f, /provenance timestamps require review/);
  for (const i of [2, 3]) f.snapshots[i] = { ...f.snapshots[i], importedAt: undefined };
  assert.equal(planNextReportPeriod(f).status, "ready");
});
