import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ExchangeDesk } from '../desk/clinic.js';
import { newIdentity } from '../exchange/wire.js';

export const NOW = 1_800_002_000_000;

export function pair(t) {
  const directory = mkdtempSync(join(tmpdir(), 'clinical-desk-test-'));
  const lab = newIdentity('lab');
  const hospital = newIdentity('hospital');
  const unknown = newIdentity('other-hospital');
  const qc = newIdentity('qc-office');
  const endpoints = { lab, hospital, unknown, qc };
  const opened = new Set();
  let clock = NOW;
  const open = (endpoint, at = () => clock) => {
    const desk = new ExchangeDesk(join(directory, endpoint + '.sqlite'), endpoints[endpoint], { clock: at });
    opened.add(desk);
    return desk;
  };
  const close = (desk) => {
    opened.delete(desk);
    desk.close();
  };
  t.after(() => {
    for (const desk of opened) {
      desk.close();
    }
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    directory,
    endpoints,
    lab: open('lab'),
    hospital: open('hospital'),
    open,
    close,
    now: () => clock,
    advance: (amount = 1000) => { clock += amount; },
  };
}

export function grant(overrides = {}) {
  return {
    id: 'permission',
    direction: 'out',
    peer: 'hospital',
    referral: 'referral-a',
    subject: 'case-token',
    purpose: 'consultation',
    starts: NOW - 1000,
    ends: NOW + 100_000,
    allowance: 4,
    ...overrides,
  };
}

export function connect({ lab, hospital }) {
  lab.connect(hospital.card());
  hospital.connect(lab.card());
}

export function authorized(env, overrides = {}, inboundOverrides = {}) {
  connect(env);
  env.lab.grant(grant(overrides));
  env.hospital.grant(grant({ ...overrides, direction: 'in', peer: 'lab', ...inboundOverrides }));
}

export function issue(desk, version = 0, overrides = {}) {
  return desk.issue({
    report: 'report-a',
    referral: 'referral-a',
    subject: 'case-token',
    expectedVersion: version,
    content: { kind: 'synthetic-lab-summary', summary: '合成摘要 ' + version, note: '非临床数据' },
    ...overrides,
  });
}

export function prepare(desk, version = 1, overrides = {}) {
  return desk.prepare({ grantId: 'permission', report: 'report-a', version, ttlMs: 30_000, ...overrides });
}

export function offer(desk, message) {
  return desk.offer({ message });
}

export function disclosure(overrides = {}) {
  return {
    id: 'qc-disclosure',
    direction: 'out',
    peer: 'qc-office',
    referral: 'referral-a',
    subject: 'case-token',
    fields: ['summary'],
    starts: NOW - 1000,
    ends: NOW + 100_000,
    allowance: 4,
    ...overrides,
  };
}

export function restricted(env, overrides = {}, inboundOverrides = {}) {
  const qc = env.open('qc');
  env.lab.connect(qc.card());
  qc.connect(env.lab.card());
  env.lab.registerDisclosure(disclosure(overrides));
  qc.registerDisclosure(disclosure({ ...overrides, direction: 'in', peer: 'lab', ...inboundOverrides }));
  return qc;
}

export function present(desk, version = 1, overrides = {}) {
  return desk.present({ disclosureId: 'qc-disclosure', report: 'report-a', version, ttlMs: 30_000, ...overrides });
}
