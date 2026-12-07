import { checkEnvelope, checkReceipt, ensure, hash, publicCard } from '../exchange/wire.js';
import { json, parse } from './database.js';
import { sourceProtocol, viewOf } from './representations.js';

function integrity(condition, message) {
  ensure(condition, 'INTEGRITY', message);
}

function reconcileOutgoing(db, authority, identity) {
  let outgoing = 0;
  let offered = 0;
  let stopped = 0;
  let delivered = 0;
  for (const row of db.all('SELECT * FROM outgoing')) {
    outgoing++;
    const packet = parse(row.packet);
    const header = checkEnvelope(packet, publicCard(identity), row.peer);
    integrity(hash(packet) === row.packet_hash && header.message === row.message
      && header.from === identity.institution && header.to === row.peer
      && header.issued === row.created && header.expires === row.expires, '送件引用与密封件不符');
    if (row.offer_count > 0) {
      offered++;
    }
    integrity((row.offer_count === 0) === (row.offered_at === null), '送件取出次数与时间不符');
    const grant = authority.requireGrant(row.grant_id, 'out');
    const report = db.one('SELECT referral,subject FROM reports WHERE report=? AND version=?', row.report, row.version);
    integrity(grant.peer === row.peer && report?.referral === grant.referral && report.subject === grant.subject,
      '送件关联病例与本地许可不符');
    if (row.receipt !== null) {
      const body = checkReceipt(parse(row.receipt), authority.peer(row.peer, false), identity);
      integrity(body.message === row.message && body.packetHash === row.packet_hash && row.offer_count > 0,
        '送达回执并非当前送件的已取出密文');
      const state = ['APPLIED', 'ALREADY_CURRENT'].includes(body.outcome) ? 'DELIVERED' : body.outcome;
      integrity(row.state === state || (state === 'DEFERRED' && row.state === 'STOPPED'),
        '回执结果与送件状态不符');
    } else {
      integrity(['READY', 'OFFERED', 'STOPPED'].includes(row.state), '送件终态缺少回执');
    }
    if (row.stop_reason !== null) {
      stopped++;
    }
    if (row.state === 'DELIVERED') {
      delivered++;
    }
  }
  return { outgoing, offered, stopped, delivered };
}

function reconcileIncoming(db, authority, identity) {
  let incoming = 0;
  let deferred = 0;
  let applied = 0;
  let representations = 0;
  for (const row of db.all('SELECT * FROM incoming')) {
    incoming++;
    const body = checkReceipt(parse(row.receipt), publicCard(identity), authority.peer(row.peer, false));
    integrity(body.message === row.message && body.packetHash === row.packet_hash
      && body.outcome === row.outcome && body.reason === row.reason && body.time === row.last_attempt,
    '收件回执与收件记录不符');
    if (row.outcome === 'DEFERRED') {
      deferred++;
      integrity(row.packet !== null && hash(parse(row.packet)) === row.packet_hash, '待重审密文已丢失或损坏');
      const header = checkEnvelope(parse(row.packet), authority.peer(row.peer, false), identity.institution);
      integrity(header.message === row.message && header.expires === row.expires, '待重审密封件的送件身份不符');
    } else {
      integrity(row.packet === null, '终态收件不应继续保留待重审密文');
    }
    const report = db.one('SELECT COUNT(*) AS total FROM received_reports WHERE peer=? AND source_message=?',
      row.peer, row.message);
    const view = db.one('SELECT COUNT(*) AS total FROM received_representations WHERE peer=? AND source_message=?',
      row.peer, row.message);
    if (row.outcome === 'APPLIED') {
      integrity(report.total + view.total === 1, '正式收取回执缺少唯一的业务记录');
      integrity((view.total === 1) === (body.kind === 'representation'), '回执类别与正式收取记录不符');
      if (view.total === 1) {
        representations++;
      } else {
        applied++;
      }
    } else {
      integrity(report.total === 0 && view.total === 0, '非正式应用收件关联了正式记录');
    }
  }
  return { incoming, deferred, applied, representations };
}

function reconcileDeliveries(db, authority, disclosures, identity) {
  let deliveries = 0;
  let offered = 0;
  let stopped = 0;
  let delivered = 0;
  for (const row of db.all('SELECT * FROM deliveries')) {
    deliveries++;
    const packet = parse(row.packet);
    const header = checkEnvelope(packet, publicCard(identity), row.peer);
    integrity(hash(packet) === row.packet_hash && header.message === row.message
      && header.from === identity.institution && header.to === row.peer
      && header.issued === row.created && header.expires === row.expires, '受限交付引用与密封件不符');
    integrity((row.offer_count === 0) === (row.offered_at === null), '受限交付取出次数与时间不符');
    if (row.offer_count > 0) {
      offered++;
    }
    const disclosure = disclosures.require(row.disclosure_id, 'out');
    const stored = db.one('SELECT * FROM representations WHERE digest=?', row.digest);
    integrity(stored, '受限交付缺少对应的受限表示');
    const representation = parse(stored.data);
    integrity(hash(representation) === row.digest && representation.report === row.report
      && representation.sequence === row.sequence, '受限交付与受限表示不符');
    integrity(representation.referral === disclosure.referral && representation.subject === disclosure.subject
      && json(representation.disclosed) === disclosure.fields, '受限交付关联范围与登记不符');
    if (row.receipt !== null) {
      const body = checkReceipt(parse(row.receipt), authority.peer(row.peer, false), identity);
      integrity(body.kind === 'representation' && body.message === row.message && body.packetHash === row.packet_hash
        && row.offer_count > 0, '受限交付回执并非当前送件的已取出密文');
      const state = ['APPLIED', 'ALREADY_CURRENT'].includes(body.outcome) ? 'DELIVERED' : body.outcome;
      integrity(row.state === state || (state === 'DEFERRED' && row.state === 'STOPPED'),
        '受限交付回执结果与送件状态不符');
    } else {
      integrity(['READY', 'OFFERED', 'STOPPED'].includes(row.state), '受限交付终态缺少回执');
    }
    if (row.stop_reason !== null) {
      stopped++;
    }
    if (row.state === 'DELIVERED') {
      delivered++;
    }
  }
  return { deliveries, offered, stopped, delivered };
}

function verifyRepresentations(db, identity) {
  let previous;
  let count = 0;
  for (const row of db.all('SELECT * FROM representations ORDER BY report,spec,sequence')) {
    count++;
    const representation = parse(row.data);
    integrity(hash(representation) === row.digest && hash(representation.view) === row.view_hash
      && representation.report === row.report && representation.sequence === row.sequence
      && json(representation.disclosed) === row.spec && representation.issuer === identity.institution,
    '受限表示与本地索引不符');
    const source = db.one('SELECT * FROM reports WHERE report=? AND version=?', row.report, row.source_version);
    integrity(source, '受限表示缺少来源报告版本');
    const origin = {
      report: source.report,
      version: source.version,
      referral: source.referral,
      subject: source.subject,
      content: parse(source.content),
      previous: source.previous,
      signedAt: source.signed_at,
      issuer: source.issuer,
    };
    integrity(hash(origin) === source.content_hash && source.content_hash === row.source_digest
      && hash([sourceProtocol, row.salt, row.source_digest]) === representation.source, '受限表示来源承诺不符');
    integrity(hash(viewOf(origin.content, representation.disclosed)) === row.view_hash
      && representation.signedAt === source.signed_at && representation.referral === source.referral
      && representation.subject === source.subject, '受限表示视图与来源报告不符');
    const same = previous && previous.report === row.report && previous.spec === row.spec;
    if (same) {
      integrity(row.sequence === previous.sequence + 1 && representation.previous === previous.digest,
        '受限表示链不连续');
    } else {
      integrity(row.sequence === 1 && representation.previous === null, '受限表示链缺少起点');
    }
    previous = row;
  }
  return count;
}

function verifyReceivedRepresentations(db) {
  let previous;
  let count = 0;
  for (const row of db.all('SELECT * FROM received_representations ORDER BY peer,report,spec,sequence')) {
    count++;
    const representation = parse(row.data);
    integrity(hash(representation) === row.digest && representation.report === row.report
      && representation.sequence === row.sequence && json(representation.disclosed) === row.spec
      && representation.referral === row.referral && representation.subject === row.subject
      && representation.signedAt === row.signed_at && representation.issuer === row.issuer,
    '接收受限表示与索引不符');
    integrity(json(Object.keys(representation.view).sort()) === json(['kind', ...representation.disclosed].sort()),
      '接收受限表示视图超出登记字段');
    const same = previous && previous.peer === row.peer && previous.report === row.report
      && previous.spec === row.spec;
    if (same) {
      integrity(row.sequence === previous.sequence + 1 && representation.previous === previous.digest
        && row.signed_at >= previous.signed_at, '接收受限表示链不连续');
    } else {
      integrity(row.sequence === 1 && representation.previous === null, '接收受限表示链缺少起点');
    }
    previous = row;
  }
  return count;
}

function verifyReportChains(rows, received) {
  let previous;
  for (const row of rows) {
    const report = {
      report: row.report,
      version: row.version,
      referral: row.referral,
      subject: row.subject,
      content: parse(row.content),
      previous: row.previous,
      signedAt: row.signed_at,
      issuer: row.issuer,
    };
    integrity(hash(report) === row.content_hash, '报告内容摘要不符');
    const same = previous && previous.report === row.report && (!received || previous.peer === row.peer);
    if (same) {
      integrity(row.version === previous.version + 1 && row.previous === previous.content_hash
        && row.referral === previous.referral && row.subject === previous.subject
        && row.signed_at >= previous.signed_at, '报告修订链不连续');
    } else {
      integrity(row.version === 1 && row.previous === null, '报告修订链缺少起点');
    }
    previous = row;
  }
  return rows.length;
}

export function reconcile(db, authority, disclosures, identity) {
  return db.read(() => {
    const audit = db.verifyAudit();
    const send = reconcileOutgoing(db, authority, identity);
    const receive = reconcileIncoming(db, authority, identity);
    const restricted = reconcileDeliveries(db, authority, disclosures, identity);
    const issuedVersions = verifyReportChains(db.all('SELECT * FROM reports ORDER BY report,version'), false);
    const receivedVersions = verifyReportChains(db.all('SELECT * FROM received_reports ORDER BY peer,report,version'), true);
    const issuedRepresentations = verifyRepresentations(db, identity);
    const receivedRepresentations = verifyReceivedRepresentations(db);
    for (const grant of authority.listGrants()) {
      if (grant.direction === 'out') {
        const count = db.one('SELECT COUNT(*) AS total FROM outgoing WHERE grant_id=?', grant.id);
        integrity(count.total === grant.used, '发送许可计数与密封记录不一致');
      } else {
        const count = db.one('SELECT COUNT(*) AS total FROM received_reports WHERE grant_id=?', grant.id);
        integrity(count.total === grant.used, '接收许可计数与正式收取记录不一致');
      }
    }
    for (const disclosure of disclosures.list()) {
      if (disclosure.direction === 'out') {
        const count = db.one('SELECT COUNT(*) AS total FROM deliveries WHERE disclosure_id=?', disclosure.id);
        integrity(count.total === disclosure.used, '受限交付登记计数与密封记录不一致');
      } else {
        const count = db.one('SELECT COUNT(*) AS total FROM received_representations WHERE disclosure_id=?',
          disclosure.id);
        integrity(count.total === disclosure.used, '受限接收登记计数与正式收取记录不一致');
      }
    }
    for (const row of db.all('SELECT peer,grant_id,referral,subject FROM received_reports')) {
      const grant = authority.requireGrant(row.grant_id, 'in');
      integrity(grant.peer === row.peer && grant.referral === row.referral && grant.subject === row.subject,
        '正式收取关联许可范围不一致');
    }
    for (const row of db.all('SELECT peer,disclosure_id,referral,subject,spec FROM received_representations')) {
      const disclosure = disclosures.require(row.disclosure_id, 'in');
      integrity(disclosure.peer === row.peer && disclosure.referral === row.referral
        && disclosure.subject === row.subject && disclosure.fields === row.spec,
      '正式收取受限表示关联登记范围不一致');
    }
    integrity(receivedVersions === receive.applied, '正式报告版本与有效收取次数不符');
    integrity(receivedRepresentations === receive.representations, '正式受限表示与有效收取次数不符');
    return { audit, send, receive, restricted, issuedVersions, receivedVersions, issuedRepresentations, receivedRepresentations };
  });
}
