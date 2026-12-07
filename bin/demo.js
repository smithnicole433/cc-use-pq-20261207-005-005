import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExchangeDesk } from '../desk/clinic.js';
import { newIdentity } from '../exchange/wire.js';

function setup(path) {
  const identities = {
    lab: newIdentity('demo-lab'),
    hospital: newIdentity('demo-hospital'),
  };
  let now = 1_800_000_000_000;
  const open = (name) => new ExchangeDesk(join(path, name + '.sqlite'), identities[name], { clock: () => now });
  return { open, advance: () => { now += 1000; }, get now() { return now; } };
}

function signReport(desk, expectedVersion, summary) {
  return desk.issue({
    report: 'demo-report',
    referral: 'demo-referral',
    subject: 'person-token',
    expectedVersion,
    content: { kind: 'synthetic-lab-summary', summary },
  });
}

function exchange(directory) {
  const environment = setup(directory);
  const lab = environment.open('lab');
  let hospital = environment.open('hospital');
  try {
    lab.connect(hospital.card());
    hospital.connect(lab.card());
    const access = {
      id: 'test-consult',
      referral: 'demo-referral',
      subject: 'person-token',
      purpose: 'consultation',
      starts: environment.now - 1000,
      ends: environment.now + 60_000,
      allowance: 2,
    };
    lab.grant({ ...access, peer: hospital.card().institution, direction: 'out' });
    hospital.grant({ ...access, peer: lab.card().institution, direction: 'in' });
    const issued = signReport(lab, 0, '示例原始结论');
    signReport(lab, 1, '示例补充说明');

    const first = lab.prepare({ grantId: access.id, report: issued.report, version: 1, ttlMs: 30_000 });
    const second = lab.prepare({ grantId: access.id, report: issued.report, version: 2, ttlMs: 30_000 });
    const late = lab.offer({ message: second.message });
    assert.equal(JSON.stringify(late.packet).includes('示例补充说明'), false);
    const pending = hospital.receive(late.packet);
    assert.equal(pending.reason, 'PREDECESSOR_MISSING');
    assert.equal(lab.acknowledge(pending.receipt).state, 'DEFERRED');
    hospital.close();
    hospital = null;
    hospital = environment.open('hospital');
    environment.advance();

    const earlier = hospital.receive(lab.offer({ message: first.message }).packet);
    assert.equal(earlier.outcome, 'APPLIED');
    assert.equal(lab.acknowledge(earlier.receipt).state, 'DELIVERED');
    const current = hospital.retry({ peer: lab.card().institution, message: second.message });
    assert.equal(current.outcome, 'APPLIED');
    assert.equal(lab.acknowledge(current.receipt).state, 'DELIVERED');
    assert.deepEqual(hospital.receive(late.packet).receipt, current.receipt);
    const report = hospital.report({ peer: lab.card().institution, report: issued.report });
    assert.equal(report.version, 2);

    const stopped = lab.withdraw({ id: access.id, direction: 'out', reason: '示例办理完成' });
    assert.equal(stopped.stopped, 0);
    return {
      firstReceivingDecision: pending.reason,
      repairedReportVersion: report.version,
      deliveredVersions: lab.outgoing({ state: 'DELIVERED' }).map((entry) => entry.version).sort(),
      receiverAudit: hospital.verify(),
      senderAudit: lab.verify(),
    };
  } finally {
    lab.close();
    hospital?.close();
  }
}

function assurance(directory) {
  const identities = {
    lab: newIdentity('demo-lab'),
    hospital: newIdentity('demo-hospital'),
    qc: newIdentity('demo-qc'),
  };
  let now = 1_800_100_000_000;
  const open = (name) => new ExchangeDesk(join(directory, name + '.sqlite'), identities[name], { clock: () => now });
  const lab = open('lab');
  const hospital = open('hospital');
  const qc = open('qc');
  const advance = () => { now += 1000; };
  try {
    lab.connect(hospital.card());
    hospital.connect(lab.card());
    lab.connect(qc.card());
    qc.connect(lab.card());
    const access = {
      id: 'demo-consult',
      referral: 'demo-referral',
      subject: 'person-token',
      purpose: 'consultation',
      starts: now - 1000,
      ends: now + 3_600_000,
      allowance: 4,
    };
    lab.grant({ ...access, peer: 'demo-hospital', direction: 'out' });
    hospital.grant({ ...access, peer: 'demo-lab', direction: 'in' });
    const restrictedView = {
      id: 'demo-qc-view',
      referral: 'demo-referral',
      subject: 'person-token',
      fields: ['summary'],
      starts: now - 1000,
      ends: now + 3_600_000,
      allowance: 4,
    };
    lab.registerDisclosure({ ...restrictedView, peer: 'demo-qc', direction: 'out' });
    qc.registerDisclosure({ ...restrictedView, peer: 'demo-lab', direction: 'in' });

    const issueContent = (expectedVersion, summary, note) => lab.issue({
      report: 'demo-report',
      referral: 'demo-referral',
      subject: 'person-token',
      expectedVersion,
      content: { kind: 'synthetic-lab-summary', summary, note },
    });
    const clinically = (version) => {
      const prepared = lab.prepare({ grantId: access.id, report: 'demo-report', version, ttlMs: 120_000 });
      const packet = lab.offer({ message: prepared.message }).packet;
      const receipt = hospital.receive(packet).receipt;
      lab.acknowledge(receipt);
      return { message: prepared.message, packet, receipt };
    };

    issueContent(0, '示例结论一', '内部备注甲');
    const clinicalFirst = clinically(1);
    const viewFirst = lab.present({ disclosureId: restrictedView.id, report: 'demo-report', version: 1, ttlMs: 120_000 });
    const viewFirstPacket = lab.offer({ message: viewFirst.message }).packet;
    assert.equal(JSON.stringify(viewFirstPacket).includes('内部备注甲'), false);
    const viewFirstReceipt = qc.receive(viewFirstPacket).receipt;
    assert.equal(viewFirstReceipt.body.kind, 'representation');
    assert.equal(viewFirstReceipt.body.reason, 'REPRESENTATION_ACCEPTED');
    lab.acknowledge(viewFirstReceipt);
    advance();

    issueContent(1, '示例结论一', '内部备注乙');
    clinically(2);
    const noteOnly = lab.present({ disclosureId: restrictedView.id, report: 'demo-report', version: 2, ttlMs: 120_000 });
    assert.equal(noteOnly.viewUnchanged, true);
    assert.equal(noteOnly.message, viewFirst.message);
    const deliveriesAfterNoteOnly = lab.deliveries().length;
    assert.equal(deliveriesAfterNoteOnly, 1);
    assert.equal(lab.disclosures()[0].used, 1);
    assert.equal(qc.incoming().length, 1);
    advance();

    issueContent(2, '示例结论二', '内部备注乙');
    clinically(3);
    const viewSecond = lab.present({ disclosureId: restrictedView.id, report: 'demo-report', version: 3, ttlMs: 120_000 });
    assert.equal(viewSecond.sequence, 2);
    const viewSecondReceipt = qc.receive(lab.offer({ message: viewSecond.message }).packet).receipt;
    assert.equal(viewSecondReceipt.body.outcome, 'APPLIED');
    lab.acknowledge(viewSecondReceipt);

    const views = qc.representations({ peer: 'demo-lab', report: 'demo-report' });
    assert.deepEqual(views.map((view) => view.sequence), [1, 2]);
    assert.equal(views[1].previous, views[0].digest);
    assert.equal(views[1].view.summary, '示例结论二');
    assert.equal(JSON.stringify(views).includes('内部备注'), false);
    assert.equal(qc.incoming({ deferred: true }).length, 0);
    assert.equal(hospital.report({ peer: 'demo-lab', report: 'demo-report' }).version, 3);

    assert.deepEqual(qc.receive(viewFirstPacket).receipt, viewFirstReceipt);
    assert.deepEqual(hospital.receive(clinicalFirst.packet).receipt, clinicalFirst.receipt);
    assert.equal(lab.acknowledge(viewFirstReceipt).state, 'DELIVERED');
    assert.equal(lab.acknowledge(clinicalFirst.receipt).state, 'DELIVERED');
    assert.deepEqual(lab.deliveryDetail({ message: viewFirst.message }).receipt, viewFirstReceipt);

    const basisFirst = lab.representationBasis({ report: 'demo-report', sequence: 1 });
    const basisSecond = lab.representationBasis({ report: 'demo-report', sequence: 2 });
    assert.deepEqual(basisFirst.consistentVersions, [1, 2]);
    assert.deepEqual(basisSecond.consistentVersions, [3]);

    return {
      clinicalDeliveredVersions: lab.outgoing({ state: 'DELIVERED' }).map((entry) => entry.version),
      restrictedDeliveredSequences: lab.deliveries({ state: 'DELIVERED' }).map((entry) => entry.sequence),
      noteOnlyRevisionSkipped: noteOnly.viewUnchanged === true && deliveriesAfterNoteOnly === 1,
      qcVisibleSummaries: views.map((view) => view.view.summary),
      qcReceiptKind: viewFirstReceipt.body.kind,
      oldReceiptsRechecked: true,
      basis: { first: basisFirst.consistentVersions, second: basisSecond.consistentVersions },
      labAudit: lab.verify(),
      hospitalAudit: hospital.verify(),
      qcAudit: qc.verify(),
    };
  } finally {
    lab.close();
    hospital.close();
    qc.close();
  }
}

const clinicalDirectory = mkdtempSync(join(tmpdir(), 'clinical-exchange-demo-'));
const assuranceDirectory = mkdtempSync(join(tmpdir(), 'clinical-assurance-demo-'));
try {
  console.log(JSON.stringify({
    clinical: exchange(clinicalDirectory),
    qualityControl: assurance(assuranceDirectory),
  }, null, 2));
} finally {
  rmSync(clinicalDirectory, { force: true, recursive: true });
  rmSync(assuranceDirectory, { force: true, recursive: true });
}
