import assert from 'node:assert/strict';
import test from 'node:test';
import { closeReceipt, hash, openEnvelope, publicCard, seal } from '../exchange/wire.js';
import {
  authorized, disclosure, issue, NOW, offer, pair, prepare, present, restricted,
} from './fixture.js';

function craftedView(env, overrides = {}) {
  return {
    report: 'report-a',
    sequence: 1,
    referral: 'referral-a',
    subject: 'case-token',
    issuer: 'lab',
    disclosed: ['summary'],
    view: { kind: 'synthetic-lab-summary', summary: '合成摘要 0' },
    source: '0'.repeat(64),
    previous: null,
    signedAt: NOW,
    ...overrides,
  };
}

function craftedPacket(env, representation, message) {
  return seal({
    from: env.endpoints.lab,
    to: publicCard(env.endpoints.qc),
    message,
    now: NOW,
    expires: NOW + 10_000,
    payload: { disclosureId: 'qc-disclosure', purpose: 'assurance', representation },
  });
}

test('受限交付登记绑定方向、病例与披露字段，重复登记不能改写', (t) => {
  const env = pair(t);
  const qc = env.open('qc');
  env.lab.connect(qc.card());
  const first = env.lab.registerDisclosure(disclosure());
  assert.equal(first.allowance, 4);
  assert.equal(first.fields, '["summary"]');
  assert.deepEqual(env.lab.registerDisclosure(disclosure()), first);
  assert.throws(() => env.lab.registerDisclosure(disclosure({ fields: ['note', 'summary'] })),
    { code: 'DISCLOSURE_CONFLICT' });
  assert.throws(() => env.lab.registerDisclosure(disclosure({ id: 'other', fields: ['summary', 'note'] })),
    { code: 'FORMAT' });
  assert.throws(() => env.lab.registerDisclosure(disclosure({ id: 'other', fields: ['signature'] })),
    { code: 'FORMAT' });
  assert.throws(() => env.lab.registerDisclosure(disclosure({ id: 'other', fields: [] })), { code: 'FORMAT' });
  assert.throws(() => env.lab.registerDisclosure(disclosure({ id: 'other', peer: 'stranger' })),
    { code: 'UNKNOWN_PEER' });
  assert.deepEqual(env.lab.disclosures({ peer: 'qc-office' }), [first]);
});

test('受限交付只含登记字段，回执标记为受限表示且不确认全文', (t) => {
  const env = pair(t);
  authorized(env);
  const qc = restricted(env);
  const { lab, hospital, endpoints } = env;
  issue(lab);
  const clinical = offer(lab, prepare(lab).message);
  const clinicalReceipt = hospital.receive(clinical.packet).receipt;
  assert.equal(clinicalReceipt.body.kind, undefined);

  const first = present(lab);
  const delivered = offer(lab, first.message);
  assert.equal(JSON.stringify(delivered.packet).includes('非临床数据'), false);
  const opened = openEnvelope(delivered.packet, endpoints.qc, publicCard(endpoints.lab));
  assert.equal(opened.purpose, 'assurance');
  assert.deepEqual(Object.keys(opened.representation.view).sort(), ['kind', 'summary']);
  assert.equal(opened.representation.view.summary, '合成摘要 0');
  assert.equal(opened.representation.version, undefined);

  const received = qc.receive(delivered.packet);
  assert.equal(received.outcome, 'APPLIED');
  assert.equal(received.reason, 'REPRESENTATION_ACCEPTED');
  assert.equal(received.receipt.body.kind, 'representation');
  assert.equal(JSON.stringify(received.receipt).includes('非临床数据'), false);
  assert.equal(lab.acknowledge(received.receipt).state, 'DELIVERED');

  const views = qc.representations({ peer: 'lab', report: 'report-a' });
  assert.equal(views.length, 1);
  assert.equal(views[0].sequence, 1);
  assert.equal(views[0].view.note, undefined);
  assert.equal(hospital.report({ peer: 'lab', report: 'report-a' }).content.note, '非临床数据');
  assert.equal(lab.disclosures()[0].used, 1);
  assert.equal(qc.disclosures()[0].used, 1);
  assert.equal(lab.verify().restricted.delivered, 1);
  assert.equal(qc.verify().receivedRepresentations, 1);
});

test('仅备注修订不产生质控交付，可见结论修订推进受限链且不等待中间版本', (t) => {
  const env = pair(t);
  authorized(env);
  const qc = restricted(env);
  const { lab, hospital } = env;
  issue(lab);
  const clinicalFirst = offer(lab, prepare(lab).message);
  const clinicalFirstReceipt = hospital.receive(clinicalFirst.packet).receipt;
  lab.acknowledge(clinicalFirstReceipt);

  const first = present(lab);
  const firstPacket = offer(lab, first.message).packet;
  const firstReceipt = qc.receive(firstPacket).receipt;
  lab.acknowledge(firstReceipt);

  issue(lab, 1, { content: { kind: 'synthetic-lab-summary', summary: '合成摘要 0', note: '内部复核备注乙' } });
  lab.acknowledge(hospital.receive(offer(lab, prepare(lab, 2).message).packet).receipt);
  const noteOnly = present(lab, 2);
  assert.equal(noteOnly.viewUnchanged, true);
  assert.equal(noteOnly.message, first.message);
  assert.equal(lab.deliveries().length, 1);
  assert.equal(lab.disclosures()[0].used, 1);
  assert.equal(qc.incoming().length, 1);

  issue(lab, 2, { content: { kind: 'synthetic-lab-summary', summary: '可见结论修订', note: '内部复核备注乙' } });
  lab.acknowledge(hospital.receive(offer(lab, prepare(lab, 3).message).packet).receipt);
  const second = present(lab, 3);
  assert.equal(second.sequence, 2);
  assert.notEqual(second.message, first.message);
  const secondReceipt = qc.receive(offer(lab, second.message).packet).receipt;
  assert.equal(secondReceipt.body.outcome, 'APPLIED');
  lab.acknowledge(secondReceipt);

  const views = qc.representations({ peer: 'lab', report: 'report-a' });
  assert.deepEqual(views.map((view) => view.sequence), [1, 2]);
  assert.equal(views[1].previous, views[0].digest);
  assert.equal(views[1].view.summary, '可见结论修订');
  assert.equal(JSON.stringify(views).includes('内部复核备注乙'), false);
  assert.equal(qc.incoming({ deferred: true }).length, 0);
  assert.equal(hospital.report({ peer: 'lab', report: 'report-a' }).version, 3);

  const basisFirst = lab.representationBasis({ report: 'report-a', sequence: 1 });
  assert.equal(basisFirst.sourceVersion, 1);
  assert.deepEqual(basisFirst.consistentVersions, [1, 2]);
  const basisSecond = lab.representationBasis({ report: 'report-a', sequence: 2 });
  assert.equal(basisSecond.sourceVersion, 3);
  assert.deepEqual(basisSecond.consistentVersions, [3]);

  assert.deepEqual(qc.receive(firstPacket).receipt, firstReceipt);
  assert.deepEqual(hospital.receive(clinicalFirst.packet).receipt, clinicalFirstReceipt);
  assert.equal(lab.acknowledge(firstReceipt).state, 'DELIVERED');
  assert.equal(lab.acknowledge(clinicalFirstReceipt).state, 'DELIVERED');
  assert.deepEqual(lab.deliveryDetail({ message: first.message }).receipt, firstReceipt);
  assert.equal(lab.verify().restricted.delivered, 2);
  assert.equal(qc.verify().receive.representations, 2);
  assert.equal(hospital.verify().receivedVersions, 3);
});

test('受限表示回执与全文回执不通用', (t) => {
  const env = pair(t);
  authorized(env);
  const qc = restricted(env);
  const { lab, hospital, endpoints } = env;
  issue(lab);
  const clinical = offer(lab, prepare(lab).message);
  const view = offer(lab, present(lab).message);
  const clinicalReceipt = hospital.receive(clinical.packet).receipt;
  lab.acknowledge(clinicalReceipt);
  const viewReceipt = qc.receive(view.packet).receipt;
  const misKindClinical = closeReceipt(clinical.packet,
    { outcome: 'APPLIED', reason: 'REPRESENTATION_ACCEPTED', kind: 'representation' }, endpoints.hospital, NOW);
  assert.throws(() => lab.acknowledge(misKindClinical), { code: 'RECEIPT_KIND' });
  const noKindView = closeReceipt(view.packet,
    { outcome: 'APPLIED', reason: 'REPRESENTATION_ACCEPTED' }, endpoints.qc, NOW);
  assert.throws(() => lab.acknowledge(noKindView), { code: 'RECEIPT_KIND' });
  assert.equal(lab.acknowledge(viewReceipt).state, 'DELIVERED');
  assert.equal(lab.outgoingDetail({ message: clinical.message }).state, 'DELIVERED');
  assert.equal(lab.deliveryDetail({ message: view.message }).state, 'DELIVERED');
});

test('未登记字段不能进入受限交付，越字段来件被拒且不泄露备注', (t) => {
  const env = pair(t);
  const qc = restricted(env);
  issue(env.lab);
  const leaked = craftedView(env, {
    disclosed: ['note', 'summary'],
    view: { kind: 'synthetic-lab-summary', summary: '合成摘要 0', note: '非临床数据' },
  });
  const denied = qc.receive(craftedPacket(env, leaked, 'leak-1'));
  assert.equal(denied.outcome, 'REJECTED');
  assert.equal(denied.reason, 'DISCLOSURE_SCOPE');
  assert.equal(JSON.stringify(denied.receipt).includes('非临床数据'), false);
  assert.throws(() => qc.representations({ peer: 'lab', report: 'report-a' }), { code: 'UNKNOWN_REPRESENTATION' });
  const inconsistent = craftedView(env, {
    view: { kind: 'synthetic-lab-summary', summary: '合成摘要 0', note: '非临床数据' },
  });
  assert.throws(() => qc.receive(craftedPacket(env, inconsistent, 'leak-2')), { code: 'FORMAT' });
  assert.equal(qc.verify().receivedRepresentations, 0);
});

test('受限表示乱序到达时暂存，前序到达后重审提升', (t) => {
  const env = pair(t);
  const qc = restricted(env);
  const { lab } = env;
  issue(lab);
  issue(lab, 1, { content: { kind: 'synthetic-lab-summary', summary: '可见结论二', note: '非临床数据' } });
  const first = present(lab, 1);
  const second = present(lab, 2);
  const held = qc.receive(offer(lab, second.message).packet);
  assert.equal(held.outcome, 'DEFERRED');
  assert.equal(held.reason, 'PREDECESSOR_MISSING');
  assert.equal(lab.acknowledge(held.receipt).state, 'DEFERRED');
  const firstReceipt = qc.receive(offer(lab, first.message).packet).receipt;
  assert.equal(firstReceipt.body.outcome, 'APPLIED');
  env.advance();
  const promoted = qc.retry({ peer: 'lab', message: second.message });
  assert.equal(promoted.outcome, 'APPLIED');
  assert.equal(promoted.receipt.body.kind, 'representation');
  assert.equal(lab.acknowledge(promoted.receipt).state, 'DELIVERED');
  assert.deepEqual(qc.representations({ peer: 'lab', report: 'report-a' }).map((view) => view.sequence), [1, 2]);
  assert.equal(qc.verify().receive.representations, 2);
});

test('同一序号的受限表示不能改写，前序摘要必须衔接', (t) => {
  const env = pair(t);
  const qc = restricted(env);
  const { lab, endpoints } = env;
  issue(lab);
  const first = present(lab, 1);
  const packet = offer(lab, first.message).packet;
  const opened = openEnvelope(packet, endpoints.qc, publicCard(endpoints.lab));
  qc.receive(packet);
  const conflict = craftedView(env, {
    ...opened.representation,
    view: { kind: 'synthetic-lab-summary', summary: '被改写的结论' },
  });
  assert.equal(qc.receive(craftedPacket(env, conflict, 'conflict-1')).reason, 'REPRESENTATION_CONFLICT');
  const wrongChain = craftedView(env, {
    ...opened.representation,
    sequence: 2,
    previous: '0'.repeat(64),
  });
  assert.equal(qc.receive(craftedPacket(env, wrongChain, 'conflict-2')).reason, 'REPRESENTATION_CHAIN');
  assert.equal(qc.representations({ peer: 'lab', report: 'report-a' }).length, 1);
  assert.equal(qc.disclosures()[0].used, 1);
});

test('受限交付次数在发送侧与接收侧分别执行', (t) => {
  const env = pair(t);
  const qc = restricted(env, { allowance: 2 }, { allowance: 1 });
  const { lab } = env;
  issue(lab);
  issue(lab, 1, { content: { kind: 'synthetic-lab-summary', summary: '可见结论二', note: '非临床数据' } });
  const first = present(lab, 1);
  const second = present(lab, 2);
  assert.equal(qc.receive(offer(lab, first.message).packet).outcome, 'APPLIED');
  const denied = qc.receive(offer(lab, second.message).packet);
  assert.equal(denied.outcome, 'REJECTED');
  assert.equal(denied.reason, 'DISCLOSURE_LIMIT');
  assert.equal(lab.acknowledge(denied.receipt).state, 'REJECTED');
  assert.equal(qc.disclosures()[0].used, 1);

  const outbound = pair(t);
  restricted(outbound, { allowance: 1 });
  issue(outbound.lab);
  issue(outbound.lab, 1, { content: { kind: 'synthetic-lab-summary', summary: '可见结论二', note: '非临床数据' } });
  present(outbound.lab, 1);
  assert.throws(() => present(outbound.lab, 2), { code: 'DISCLOSURE_LIMIT' });
  assert.equal(outbound.lab.deliveries().length, 1);
  assert.equal(outbound.lab.disclosures()[0].used, 1);
});

test('接收方未登记受限交付时暂存密文，登记后重审收取', (t) => {
  const env = pair(t);
  const qc = env.open('qc');
  env.lab.connect(qc.card());
  qc.connect(env.lab.card());
  env.lab.registerDisclosure(disclosure());
  issue(env.lab);
  const first = present(env.lab, 1);
  const held = qc.receive(offer(env.lab, first.message).packet);
  assert.equal(held.outcome, 'DEFERRED');
  assert.equal(held.reason, 'UNKNOWN_DISCLOSURE');
  qc.registerDisclosure(disclosure({ direction: 'in', peer: 'lab' }));
  env.advance();
  const accepted = qc.retry({ peer: 'lab', message: held.message });
  assert.equal(accepted.outcome, 'APPLIED');
  assert.equal(env.lab.acknowledge(accepted.receipt).state, 'DELIVERED');
  assert.equal(qc.representations({ peer: 'lab', report: 'report-a' })[0].view.summary, '合成摘要 0');
});

test('撤回受限登记停止未完成的交付，已收取表示与回执保留', (t) => {
  const env = pair(t);
  const qc = restricted(env);
  const { lab } = env;
  issue(lab);
  const first = present(lab, 1);
  const receipt = qc.receive(offer(lab, first.message).packet).receipt;
  lab.acknowledge(receipt);
  issue(lab, 1, { content: { kind: 'synthetic-lab-summary', summary: '可见结论二', note: '非临床数据' } });
  const second = present(lab, 2);
  const withdrawn = lab.withdrawDisclosure({ id: 'qc-disclosure', direction: 'out', reason: '质控授权结束' });
  assert.equal(withdrawn.stopped, 1);
  const stopped = offer(lab, second.message);
  assert.equal(stopped.stopReason, 'DISCLOSURE_WITHDRAWN');
  assert.equal(stopped.packet, undefined);
  const again = present(lab, 2);
  assert.equal(again.message, second.message);
  assert.equal(again.state, 'STOPPED');
  issue(lab, 2, { content: { kind: 'synthetic-lab-summary', summary: '可见结论三', note: '非临床数据' } });
  assert.throws(() => present(lab, 3), { code: 'DISCLOSURE_WITHDRAWN' });
  assert.equal(lab.deliveryDetail({ message: first.message }).receipt.body.kind, 'representation');
  assert.equal(qc.representations({ peer: 'lab', report: 'report-a' }).length, 1);
  assert.equal(lab.verify().restricted.stopped, 1);
});

test('到期清理同时覆盖两类送件，停用对端保留各自历史回执', (t) => {
  const env = pair(t);
  authorized(env);
  const qc = restricted(env);
  const { lab, hospital } = env;
  issue(lab);
  const clinical = offer(lab, prepare(lab, 1, { ttlMs: 100 }).message);
  const view = offer(lab, present(lab, 1, { ttlMs: 100 }).message);
  const clinicalReceipt = hospital.receive(clinical.packet).receipt;
  lab.acknowledge(clinicalReceipt);
  const viewReceipt = qc.receive(view.packet).receipt;
  lab.acknowledge(viewReceipt);
  issue(lab, 1, { content: { kind: 'synthetic-lab-summary', summary: '可见结论二', note: '非临床数据' } });
  prepare(lab, 2, { ttlMs: 100 });
  present(lab, 2, { ttlMs: 100 });
  env.advance(100);
  const swept = lab.expire({ peer: 'hospital' });
  assert.equal(swept.stopped.length, 1);
  assert.equal(lab.expire({ peer: 'qc-office' }).stopped.length, 1);
  assert.equal(lab.outgoing({ state: 'STOPPED' }).length, 1);
  assert.equal(lab.deliveries({ state: 'STOPPED' }).length, 1);
  const disabled = lab.disable({ institution: 'qc-office', reason: '通道复核' });
  assert.equal(disabled.stopped, 0);
  assert.equal(lab.deliveryDetail({ message: view.message }).receipt.body.kind, 'representation');
  assert.equal(lab.verify().restricted.delivered, 1);
  assert.equal(hospital.verify().receivedVersions, 1);
});
