import { ensure, id, int, shape, text } from '../exchange/wire.js';
import { event, json } from './database.js';
import { canonicalFields } from './representations.js';

const maxDisclosureDuration = 90 * 24 * 3600 * 1000;

function requireDirection(value) {
  ensure(value === 'in' || value === 'out', 'FORMAT', '登记方向需为 in 或 out');
  return value;
}

export class Disclosures {
  constructor(db, institution, authority) {
    this.db = db;
    this.institution = institution;
    this.authority = authority;
  }

  add(input, now) {
    shape(input, ['id', 'direction', 'peer', 'referral', 'subject', 'fields', 'starts', 'ends', 'allowance']);
    const disclosure = id(input.id);
    const direction = requireDirection(input.direction);
    this.authority.peer(input.peer);
    id(input.referral);
    id(input.subject);
    const fields = json(canonicalFields(input.fields));
    int(input.starts);
    int(input.ends);
    int(input.allowance, 1, 100);
    ensure(input.ends > Math.max(now, input.starts) && input.ends - input.starts <= maxDisclosureDuration,
      'FORMAT', '登记生效范围无效');
    const previous = this.get(disclosure, direction);
    if (previous) {
      const same = previous.peer === input.peer && previous.referral === input.referral
        && previous.subject === input.subject && previous.fields === fields
        && previous.starts === input.starts && previous.ends === input.ends
        && previous.allowance === input.allowance;
      ensure(same, 'DISCLOSURE_CONFLICT', '已有登记不能用同一标识改写');
      return event(disclosure, previous);
    }
    this.db.run(
      'INSERT INTO disclosures(id,direction,peer,referral,subject,fields,starts,ends,allowance) VALUES (?,?,?,?,?,?,?,?,?)',
      disclosure, direction, input.peer, input.referral, input.subject, fields,
      input.starts, input.ends, input.allowance,
    );
    return event(disclosure, this.get(disclosure, direction));
  }

  get(disclosure, direction) {
    return this.db.one('SELECT * FROM disclosures WHERE id=? AND direction=?', id(disclosure), requireDirection(direction));
  }

  require(disclosure, direction) {
    const result = this.get(disclosure, direction);
    ensure(result, 'UNKNOWN_DISCLOSURE', '受限交付登记不存在');
    return result;
  }

  withdraw(input, now) {
    shape(input, ['id', 'direction', 'reason']);
    text(input.reason, 300);
    const disclosure = this.require(input.id, input.direction);
    if (disclosure.withdrawn !== null) {
      ensure(input.reason === disclosure.reason, 'DISCLOSURE_CONFLICT', '登记已撤回且理由不同');
      return disclosure;
    }
    this.db.run('UPDATE disclosures SET withdrawn=?,reason=? WHERE id=? AND direction=?',
      now, input.reason, disclosure.id, disclosure.direction);
    return this.require(disclosure.id, disclosure.direction);
  }

  active(disclosure, scope, now, { consume = false } = {}) {
    if (!disclosure) {
      return 'UNKNOWN_DISCLOSURE';
    }
    if (disclosure.peer !== scope.peer || disclosure.subject !== scope.subject
      || disclosure.referral !== scope.referral || disclosure.fields !== scope.fields) {
      return 'DISCLOSURE_SCOPE';
    }
    if (disclosure.withdrawn !== null) {
      return 'DISCLOSURE_WITHDRAWN';
    }
    if (now < disclosure.starts || now >= disclosure.ends) {
      return 'DISCLOSURE_WINDOW';
    }
    if (consume && disclosure.used >= disclosure.allowance) {
      return 'DISCLOSURE_LIMIT';
    }
    return null;
  }

  consume(disclosure) {
    const result = this.db.run('UPDATE disclosures SET used=used+1 WHERE id=? AND direction=? AND used<allowance',
      disclosure.id, disclosure.direction);
    ensure(result.changes === 1, 'DISCLOSURE_LIMIT', '受限交付次数已耗尽');
  }

  list(peer) {
    if (peer === undefined) {
      return this.db.all('SELECT * FROM disclosures ORDER BY direction,id');
    }
    return this.db.all('SELECT * FROM disclosures WHERE peer=? ORDER BY direction,id', id(peer));
  }
}
