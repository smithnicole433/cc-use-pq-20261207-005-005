import { randomBytes } from 'node:crypto';
import { ensure, hash, hex, id, int, shape, text } from '../exchange/wire.js';
import { json, parse } from './database.js';

export const sourceProtocol = 'representation-source/1';
export const disclosableFields = ['note', 'summary'];
const fieldLimits = { note: 5000, summary: 3500 };

export function canonicalFields(fields) {
  ensure(Array.isArray(fields) && fields.length >= 1 && fields.length <= disclosableFields.length,
    'FORMAT', '披露字段列表无效');
  ensure(fields.every((field) => disclosableFields.includes(field)), 'FORMAT', '披露字段超出可登记范围');
  ensure(new Set(fields).size === fields.length, 'FORMAT', '披露字段重复');
  const sorted = [...fields].sort();
  ensure(fields.every((field, index) => field === sorted[index]), 'FORMAT', '披露字段须按字典序登记');
  return fields;
}

export function viewOf(content, fields) {
  const view = { kind: content.kind };
  for (const field of fields) {
    view[field] = content[field] ?? null;
  }
  return view;
}

export function checkView(view, disclosed) {
  shape(view, ['kind', ...disclosed]);
  ensure(view.kind === 'synthetic-lab-summary', 'FORMAT', '报告类别无效');
  for (const field of disclosed) {
    if (view[field] !== null) {
      text(view[field], fieldLimits[field]);
    }
  }
  return view;
}

export function validateRepresentation(representation) {
  shape(representation,
    ['report', 'sequence', 'referral', 'subject', 'issuer', 'disclosed', 'view', 'source', 'previous', 'signedAt']);
  id(representation.report);
  int(representation.sequence, 1, 1_000_000);
  id(representation.referral);
  id(representation.subject);
  id(representation.issuer);
  int(representation.signedAt);
  canonicalFields(representation.disclosed);
  checkView(representation.view, representation.disclosed);
  hex(representation.source);
  if (representation.sequence === 1) {
    ensure(representation.previous === null, 'FORMAT', '首份受限表示不能携带前序摘要');
  } else {
    hex(representation.previous);
  }
  return representation;
}

function decision(outcome, reason) {
  return { outcome, reason };
}

export class Representations {
  constructor(db, institution, reports) {
    this.db = db;
    this.institution = institution;
    this.reports = reports;
  }

  derive(report, fields, now) {
    const spec = json(fields);
    const view = viewOf(report.content, fields);
    const viewDigest = hash(view);
    const existing = this.db.one('SELECT * FROM representations WHERE report=? AND spec=? AND view_hash=?',
      report.report, spec, viewDigest);
    if (existing) {
      return {
        representation: parse(existing.data),
        digest: existing.digest,
        created: false,
        sourceVersion: existing.source_version,
      };
    }
    const latest = this.db.one('SELECT * FROM representations WHERE report=? AND spec=? ORDER BY sequence DESC LIMIT 1',
      report.report, spec);
    const sourceDigest = hash(report);
    const salt = randomBytes(16).toString('base64');
    const representation = validateRepresentation({
      report: report.report,
      sequence: (latest?.sequence ?? 0) + 1,
      referral: report.referral,
      subject: report.subject,
      issuer: this.institution,
      disclosed: fields,
      view,
      source: hash([sourceProtocol, salt, sourceDigest]),
      previous: latest?.digest ?? null,
      signedAt: report.signedAt,
    });
    const digest = hash(representation);
    this.db.run(`INSERT INTO representations(digest,report,sequence,spec,view_hash,data,salt,source_version,source_digest,created)
      VALUES (?,?,?,?,?,?,?,?,?,?)`, digest, report.report, representation.sequence, spec, viewDigest,
    json(representation), salt, report.version, sourceDigest, now);
    return { representation, digest, created: true, sourceVersion: report.version };
  }

  decide(representation, peer, message, disclosureId, now) {
    if (representation.issuer !== peer) {
      return decision('REJECTED', 'ISSUER_MISMATCH');
    }
    const spec = json(representation.disclosed);
    const digest = hash(representation);
    const exact = this.db.one(`SELECT digest FROM received_representations
      WHERE peer=? AND report=? AND spec=? AND sequence=?`, peer, representation.report, spec, representation.sequence);
    if (exact) {
      return exact.digest === digest
        ? decision('ALREADY_CURRENT', 'SAME_REPRESENTATION')
        : decision('REJECTED', 'REPRESENTATION_CONFLICT');
    }
    const previous = this.db.one(`SELECT * FROM received_representations
      WHERE peer=? AND report=? AND spec=? ORDER BY sequence DESC LIMIT 1`, peer, representation.report, spec);
    if (previous && (previous.referral !== representation.referral || previous.subject !== representation.subject)) {
      return decision('REJECTED', 'REPORT_SCOPE');
    }
    if (representation.sequence !== (previous?.sequence ?? 0) + 1) {
      return decision('DEFERRED', 'PREDECESSOR_MISSING');
    }
    if ((previous?.digest ?? null) !== representation.previous
      || (previous && previous.signed_at > representation.signedAt)) {
      return decision('REJECTED', 'REPRESENTATION_CHAIN');
    }
    this.db.run(`INSERT INTO received_representations(peer,report,spec,sequence,referral,subject,digest,data,
      signed_at,issuer,received_at,source_message,disclosure_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    peer, representation.report, spec, representation.sequence, representation.referral, representation.subject,
    digest, json(representation), representation.signedAt, representation.issuer, now, message, disclosureId);
    return decision('APPLIED', 'REPRESENTATION_ACCEPTED');
  }

  received(query) {
    shape(query, ['peer', 'report'], ['sequence']);
    const peer = id(query.peer);
    const report = id(query.report);
    const rows = query.sequence === undefined
      ? this.db.all('SELECT * FROM received_representations WHERE peer=? AND report=? ORDER BY spec,sequence',
        peer, report)
      : this.db.all('SELECT * FROM received_representations WHERE peer=? AND report=? AND sequence=? ORDER BY spec',
        peer, report, int(query.sequence, 1));
    ensure(rows.length > 0, 'UNKNOWN_REPRESENTATION', '没有该接收受限表示');
    return rows.map((row) => {
      const representation = parse(row.data);
      ensure(hash(representation) === row.digest, 'INTEGRITY', '接收受限表示与摘要不一致');
      return { ...representation, digest: row.digest, receivedAt: row.received_at, sourceMessage: row.source_message };
    });
  }

  basis(query) {
    shape(query, ['report', 'sequence'], ['disclosed']);
    const report = id(query.report);
    const sequence = int(query.sequence, 1);
    const spec = query.disclosed === undefined ? null : json(canonicalFields(query.disclosed));
    const rows = this.db.all('SELECT * FROM representations WHERE report=? AND sequence=? AND (? IS NULL OR spec=?)',
      report, sequence, spec, spec);
    ensure(rows.length > 0, 'UNKNOWN_REPRESENTATION', '没有该受限表示');
    ensure(rows.length === 1, 'AMBIGUOUS_REPRESENTATION', '该序号对应多份受限表示，请指定披露字段');
    const row = rows[0];
    const representation = parse(row.data);
    ensure(hash(representation) === row.digest, 'INTEGRITY', '受限表示与摘要不一致');
    const source = this.reports.source(report, row.source_version);
    const sourceDigest = hash(source);
    ensure(sourceDigest === row.source_digest, 'INTEGRITY', '受限表示来源摘要不一致');
    ensure(hash([sourceProtocol, row.salt, sourceDigest]) === representation.source,
      'INTEGRITY', '受限表示来源承诺不一致');
    const viewDigest = hash(representation.view);
    const consistentVersions = this.db.all('SELECT version,content FROM reports WHERE report=? ORDER BY version', report)
      .filter((entry) => hash(viewOf(parse(entry.content), representation.disclosed)) === viewDigest)
      .map((entry) => entry.version);
    return {
      representation,
      digest: row.digest,
      sourceVersion: row.source_version,
      sourceDigest,
      salt: row.salt,
      consistentVersions,
    };
  }
}
