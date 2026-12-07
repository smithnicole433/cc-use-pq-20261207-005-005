import { randomUUID } from 'node:crypto';
import {
  checkReceipt, ensure, hash, id, int, seal, shape,
} from './wire.js';
import { event, json, parse } from '../desk/database.js';
import { maximumTtl } from './dispatch.js';

const active = ['READY', 'OFFERED', 'DEFERRED'];

function metadata(row) {
  return {
    message: row.message,
    peer: row.peer,
    disclosureId: row.disclosure_id,
    report: row.report,
    sequence: row.sequence,
    digest: row.digest,
    state: row.state,
    packetHash: row.packet_hash,
    expires: row.expires,
    offerCount: row.offer_count,
    offeredAt: row.offered_at,
    receiptAt: row.receipt_at,
    stopReason: row.stop_reason,
  };
}

export class Presentations {
  constructor(db, identity, authority, disclosures, reports, representations) {
    this.db = db;
    this.identity = identity;
    this.authority = authority;
    this.disclosures = disclosures;
    this.reports = reports;
    this.representations = representations;
  }

  row(message) {
    const value = this.db.one('SELECT * FROM deliveries WHERE message=?', id(message));
    ensure(value, 'UNKNOWN_MESSAGE', '找不到送件');
    return value;
  }

  present(input, now) {
    shape(input, ['disclosureId', 'report', 'version', 'ttlMs']);
    int(input.ttlMs, 1, maximumTtl);
    const disclosure = this.disclosures.require(input.disclosureId, 'out');
    const report = this.reports.source(input.report, input.version);
    ensure(report.referral === disclosure.referral && report.subject === disclosure.subject,
      'DISCLOSURE_SCOPE', '报告不符合受限交付登记');
    const found = this.representations.derive(report, parse(disclosure.fields), now);
    const before = this.db.one('SELECT * FROM deliveries WHERE disclosure_id=? AND report=? AND sequence=?',
      disclosure.id, report.report, found.representation.sequence);
    if (before) {
      const viewUnchanged = !found.created && found.sourceVersion !== report.version;
      return event(before.message, { ...metadata(before), viewUnchanged });
    }
    const violation = this.disclosures.active(disclosure, {
      peer: disclosure.peer,
      referral: report.referral,
      subject: report.subject,
      fields: disclosure.fields,
    }, now, { consume: true });
    ensure(!violation, violation, '报告不符合受限交付登记');
    const peer = this.authority.peer(disclosure.peer);
    const message = randomUUID();
    const expires = Math.min(now + input.ttlMs, disclosure.ends);
    const packet = seal({
      message, expires, now,
      payload: { disclosureId: disclosure.id, purpose: 'assurance', representation: found.representation },
      from: this.identity,
      to: peer,
    });
    this.disclosures.consume(disclosure);
    const digest = hash(packet);
    this.db.run(`INSERT INTO deliveries(message,peer,disclosure_id,report,sequence,digest,packet,packet_hash,created,expires,state)
      VALUES (?,?,?,?,?,?,?,?,?,?,'READY')`, message, peer.institution, disclosure.id, report.report,
    found.representation.sequence, found.digest, json(packet), digest, now, expires);
    return event(message, metadata(this.row(message)),
      { digest, disclosureId: disclosure.id, sequence: found.representation.sequence });
  }

  unavailable(row, now) {
    const peer = this.authority.peerRow(row.peer);
    if (peer.disabled !== null) {
      return 'PEER_DISABLED';
    }
    const disclosure = this.disclosures.require(row.disclosure_id, 'out');
    if (disclosure.withdrawn !== null) {
      return 'DISCLOSURE_WITHDRAWN';
    }
    if (now >= row.expires) {
      return 'EXPIRED';
    }
    return null;
  }

  offer(message, now) {
    const row = this.row(message);
    if (!active.includes(row.state)) {
      return event(message, metadata(row));
    }
    const stopped = this.unavailable(row, now);
    if (stopped) {
      this.db.run("UPDATE deliveries SET state='STOPPED',stop_reason=? WHERE message=?", stopped, message);
      return event(message, metadata(this.row(message)));
    }
    const packet = parse(row.packet);
    ensure(hash(packet) === row.packet_hash, 'INTEGRITY', '待送密封件摘要不一致');
    const next = row.state === 'DEFERRED' ? row.state : 'OFFERED';
    this.db.run('UPDATE deliveries SET state=?,offer_count=offer_count+1,offered_at=? WHERE message=?',
      next, now, message);
    return event(message, { ...metadata(this.row(message)), packet }, { digest: row.packet_hash, state: next });
  }

  expire(peer, now, limit) {
    const rows = this.db.all(`SELECT message FROM deliveries WHERE state IN ('READY','OFFERED','DEFERRED')
      AND expires<=? AND (? IS NULL OR peer=?) ORDER BY expires,message LIMIT ?`, now, peer, peer, limit);
    for (const { message } of rows) {
      this.db.run("UPDATE deliveries SET state='STOPPED',stop_reason='EXPIRED' WHERE message=?", message);
    }
    return rows.map(({ message }) => message);
  }

  stopDisclosure(disclosure, reason) {
    return this.db.run(`UPDATE deliveries SET state='STOPPED',stop_reason=?
      WHERE disclosure_id=? AND state IN ('READY','OFFERED','DEFERRED')`, reason, disclosure).changes;
  }

  stopPeer(peer, reason) {
    return this.db.run(`UPDATE deliveries SET state='STOPPED',stop_reason=?
      WHERE peer=? AND state IN ('READY','OFFERED','DEFERRED')`, reason, peer).changes;
  }

  acceptReceipt(receipt, now) {
    shape(receipt, ['protocol', 'body', 'signature']);
    shape(receipt.body, ['from', 'to', 'message', 'packetHash', 'outcome', 'reason', 'time'], ['kind']);
    const row = this.row(receipt.body.message);
    const other = this.authority.peer(row.peer, false);
    const body = checkReceipt(receipt, other, this.identity);
    ensure(body.kind === 'representation', 'RECEIPT_KIND', '受限交付回执缺少受限表示标记');
    ensure(body.packetHash === row.packet_hash && row.offer_count > 0, 'RECEIPT_MISMATCH',
      '回执未对应已实际取出的同一密封件');
    ensure(body.time >= row.created - 300_000 && body.time <= now + 300_000,
      'RECEIPT_TIME', '回执时间超出可接受时差');
    const record = json(receipt);
    if (row.receipt === record) {
      return event(row.message, metadata(row), { digest: hash(receipt), replay: true });
    }
    if (row.receipt !== null) {
      const previous = parse(row.receipt).body;
      if (previous.outcome !== 'DEFERRED') {
        if (body.outcome === 'DEFERRED' && body.time <= previous.time) {
          return event(row.message, metadata(row), { digest: hash(receipt), late: true });
        }
        ensure(false, 'RECEIPT_CONFLICT', '已经登记不同的终局回执');
      }
      if (body.time < previous.time) {
        return event(row.message, metadata(row), { digest: hash(receipt), late: true });
      }
    }
    let state;
    if (body.outcome === 'DEFERRED') {
      state = row.state === 'STOPPED' ? row.state : 'DEFERRED';
    } else if (body.outcome === 'REJECTED') {
      state = 'REJECTED';
    } else {
      state = 'DELIVERED';
    }
    this.db.run('UPDATE deliveries SET state=?,receipt=?,receipt_at=? WHERE message=?',
      state, record, now, row.message);
    return event(row.message, metadata(this.row(row.message)), { digest: hash(receipt), outcome: body.outcome });
  }

  list(query) {
    shape(query, [], ['peer', 'state', 'limit']);
    const peer = query.peer === undefined ? null : id(query.peer);
    const state = query.state ?? null;
    ensure(state === null || [...active, 'DELIVERED', 'REJECTED', 'STOPPED'].includes(state),
      'FORMAT', '未知送件状态');
    const limit = int(query.limit ?? 100, 1, 500);
    return this.db.all(`SELECT * FROM deliveries WHERE (? IS NULL OR peer=?) AND (? IS NULL OR state=?)
      ORDER BY created,message LIMIT ?`, peer, peer, state, state, limit).map(metadata);
  }

  details(message) {
    const row = this.row(message);
    const representation = parse(this.db.one('SELECT data FROM representations WHERE digest=?', row.digest).data);
    return { ...metadata(row), representation, receipt: row.receipt ? parse(row.receipt) : null };
  }
}
