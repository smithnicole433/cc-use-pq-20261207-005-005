import { Authority } from './authority.js';
import { Database, event } from './database.js';
import { Reports } from './reports.js';
import { Disclosures } from './disclosures.js';
import { Representations } from './representations.js';
import { Dispatch } from '../exchange/dispatch.js';
import { Presentations } from '../exchange/present.js';
import { Intake } from '../exchange/intake.js';
import { reconcile } from './reconcile.js';
import { referralView } from './case-view.js';
import { shape, validateIdentity, publicCard, hash, id, int } from '../exchange/wire.js';

export class ExchangeDesk {
  constructor(path, identity, { clock = Date.now } = {}) {
    this.identity = Object.freeze({ ...validateIdentity(identity) });
    this.db = new Database(path, identity.institution, hash(publicCard(identity)));
    this.clock = clock;
    this.authority = new Authority(this.db, identity.institution);
    this.reports = new Reports(this.db, identity.institution);
    this.disclosureRegistry = new Disclosures(this.db, identity.institution, this.authority);
    this.views = new Representations(this.db, identity.institution, this.reports);
    this.dispatch = new Dispatch(this.db, this.identity, this.authority, this.reports);
    this.presentations = new Presentations(this.db, this.identity, this.authority,
      this.disclosureRegistry, this.reports, this.views);
    this.intake = new Intake(this.db, this.identity, this.authority, this.reports,
      this.disclosureRegistry, this.views);
  }

  close() {
    this.db.close();
  }

  change(name, operation) {
    const now = this.clock();
    return this.db.write(now, name, () => operation(now));
  }

  card() {
    return publicCard(this.identity);
  }

  connect(card) {
    return this.change('peer-add', (now) => this.authority.addPeer(card, now));
  }

  disable(input) {
    return this.change('peer-disable', (now) => {
      const peer = this.authority.disablePeer(input, now);
      const stopped = this.dispatch.stopPeer(peer.institution, 'PEER_DISABLED')
        + this.presentations.stopPeer(peer.institution, 'PEER_DISABLED');
      return event(peer.institution, { peer, stopped }, { reason: input.reason, stopped });
    });
  }

  grant(input) {
    return this.change('grant-add', (now) => this.authority.addGrant(input, now));
  }

  withdraw(input) {
    return this.change('grant-withdraw', (now) => {
      const grant = this.authority.withdraw(input, now);
      const stopped = grant.direction === 'out' ? this.dispatch.stopGrant(grant.id, 'GRANT_WITHDRAWN') : 0;
      return event(grant.id, { grant, stopped }, { direction: grant.direction, stopped });
    });
  }

  registerDisclosure(input) {
    return this.change('disclosure-add', (now) => this.disclosureRegistry.add(input, now));
  }

  withdrawDisclosure(input) {
    return this.change('disclosure-withdraw', (now) => {
      const disclosure = this.disclosureRegistry.withdraw(input, now);
      const stopped = disclosure.direction === 'out'
        ? this.presentations.stopDisclosure(disclosure.id, 'DISCLOSURE_WITHDRAWN')
        : 0;
      return event(disclosure.id, { disclosure, stopped }, { direction: disclosure.direction, stopped });
    });
  }

  issue(input) {
    return this.change('report-issue', (now) => this.reports.issue(input, now));
  }

  prepare(input) {
    return this.change('outgoing-prepare', (now) => this.dispatch.prepare(input, now));
  }

  present(input) {
    return this.change('delivery-present', (now) => this.presentations.present(input, now));
  }

  offer(input) {
    shape(input, ['message']);
    return this.change('outgoing-offer', (now) => {
      try {
        return this.dispatch.offer(input.message, now);
      } catch (error) {
        if (error?.code !== 'UNKNOWN_MESSAGE') {
          throw error;
        }
        return this.presentations.offer(input.message, now);
      }
    });
  }

  receive(packet) {
    return this.change('incoming-receive', (now) => this.intake.receive(packet, now));
  }

  retry(input) {
    return this.change('incoming-retry', (now) => this.intake.retry(input, now));
  }

  expire(input = {}) {
    shape(input, [], ['peer', 'limit']);
    const peer = input.peer === undefined ? null : id(input.peer);
    const limit = int(input.limit ?? 100, 1, 500);
    return this.change('expiry-sweep', (now) => {
      if (peer !== null) {
        this.authority.peer(peer, false);
      }
      const stopped = [...this.dispatch.expire(peer, now, limit), ...this.presentations.expire(peer, now, limit)];
      const receipts = this.intake.expire(peer, now, limit);
      return event(peer ?? this.identity.institution, { stopped, receipts }, {
        stopped,
        closed: receipts.map(({ message, packetHash }) => ({ message, packetHash })),
      });
    });
  }

  acknowledge(receipt) {
    return this.change('receipt-record', (now) => {
      try {
        return this.dispatch.acceptReceipt(receipt, now);
      } catch (error) {
        if (error?.code !== 'UNKNOWN_MESSAGE') {
          throw error;
        }
        return this.presentations.acceptReceipt(receipt, now);
      }
    });
  }

  peers() {
    return this.authority.listPeers();
  }

  grants(query = {}) {
    shape(query, [], ['peer']);
    return this.authority.listGrants(query.peer);
  }

  disclosures(query = {}) {
    shape(query, [], ['peer']);
    return this.disclosureRegistry.list(query.peer);
  }

  outgoing(query = {}) {
    return this.dispatch.list(query);
  }

  outgoingDetail(query) {
    shape(query, ['message']);
    return this.dispatch.details(query.message);
  }

  deliveries(query = {}) {
    return this.presentations.list(query);
  }

  deliveryDetail(query) {
    shape(query, ['message']);
    return this.presentations.details(query.message);
  }

  representations(query) {
    return this.views.received(query);
  }

  representationBasis(query) {
    return this.views.basis(query);
  }

  incoming(query = {}) {
    return this.intake.list(query);
  }

  incomingDetail(query) {
    return this.intake.details(query);
  }

  report(query) {
    return this.reports.received(query);
  }

  referral(query) {
    return this.db.read(() => referralView(this.db, query));
  }

  timeline(query) {
    return this.reports.timeline(query);
  }

  audit(query = {}) {
    shape(query, [], ['after', 'limit']);
    return this.db.audit(query.after, query.limit);
  }

  verify() {
    return reconcile(this.db, this.authority, this.disclosureRegistry, this.identity);
  }
}
