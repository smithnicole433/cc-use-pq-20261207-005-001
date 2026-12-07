import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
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

// 第二阶段：密封件已取出之后的在途撤回。原始件已正式采用，修订件仍在待重审，
// 另一份送件从未到达；撤回答复必须逐件区分先前已应用、未应用与未收到。
function withdrawal(directory) {
  const environment = setup(directory);
  const lab = environment.open('lab');
  let hospital = environment.open('hospital');
  try {
    lab.connect(hospital.card());
    hospital.connect(lab.card());
    const access = {
      id: 'recall-consult',
      referral: 'recall-referral',
      subject: 'person-token',
      purpose: 'consultation',
      starts: environment.now - 1000,
      ends: environment.now + 60_000,
      allowance: 4,
    };
    lab.grant({ ...access, peer: hospital.card().institution, direction: 'out' });
    hospital.grant({ ...access, peer: lab.card().institution, direction: 'in' });
    const base = { report: 'recall-report', referral: access.referral, subject: access.subject };
    signReportAt(lab, 0, '撤回演示原始结论', base);
    signReportAt(lab, 1, '撤回演示修订结论', base);
    signReportAt(lab, 2, '撤回演示补充结论', base);

    const original = lab.prepare({ grantId: access.id, report: base.report, version: 1, ttlMs: 30_000 });
    const revision = lab.prepare({ grantId: access.id, report: base.report, version: 2, ttlMs: 30_000 });
    const undelivered = lab.prepare({ grantId: access.id, report: base.report, version: 3, ttlMs: 30_000 });
    const originalPacket = lab.offer({ message: original.message }).packet;
    const revisionPacket = lab.offer({ message: revision.message }).packet;
    // undelivered 从未 offer/送达，用于演示 NOT_RECEIVED 处置。
    assert.equal(undelivered.state, 'READY');

    // 修订件先到而暂存；原始件随后正式采用，成为不可撤回的已应用数据。
    const held = hospital.receive(revisionPacket);
    assert.equal(held.outcome, 'DEFERRED');
    const applied = hospital.receive(originalPacket);
    assert.equal(applied.outcome, 'APPLIED');

    // 实验室本地停发并提出在途撤回，默认覆盖该许可下的全部送件（含一份从未送达的）。
    const opened = lab.recallOpen({
      peer: hospital.card().institution,
      grantId: access.id,
      reason: '患者撤回后续披露',
    });
    assert.equal(lab.recallStatus({ peer: hospital.card().institution, message: original.message }).state,
      'PENDING');
    assert.equal(lab.offer({ message: revision.message }).packet, undefined);

    const answer = hospital.recallReceive(opened.notice);
    const dispositions = Object.fromEntries(
      answer.response.body.results.map((result) => [result.message, result.disposition]),
    );
    assert.equal(dispositions[original.message], 'APPLIED');
    assert.equal(dispositions[revision.message], 'NOT_APPLIED');
    // 暂存修订已被撤回关闭，即使前序已齐也不得再进入可用报告。
    const closed = hospital.retry({ peer: lab.card().institution, message: revision.message });
    assert.equal(closed.outcome, 'REJECTED');
    assert.equal(closed.reason, 'WITHDRAWN');
    assert.equal(hospital.report({ peer: lab.card().institution, report: base.report }).version, 1);

    // 重开两端账本后，实验室仍可凭签名答复核验真实办理结果。
    hospital.close();
    hospital = environment.open('hospital');
    assert.deepEqual(hospital.recallReceive(opened.notice).response, answer.response);
    lab.recallConfirm({ peer: hospital.card().institution, response: answer.response });
    const statuses = answer.response.body.results.map((result) => lab.recallStatus({
      peer: hospital.card().institution,
      message: result.message,
    }).state);
    assert.deepEqual([...statuses].sort(), ['APPLIED', 'NOT_APPLIED', 'NOT_RECEIVED']);
    return {
      dispositions,
      confirmedStates: statuses,
      retainedReportVersion: hospital.report({ peer: lab.card().institution, report: base.report }).version,
      receiverAudit: hospital.verify(),
      senderAudit: lab.verify(),
    };
  } finally {
    lab.close();
    hospital?.close();
  }
}

function signReportAt(desk, expectedVersion, summary, base) {
  return desk.issue({ ...base, expectedVersion, content: { kind: 'synthetic-lab-summary', summary } });
}

const directory = mkdtempSync(join(tmpdir(), 'clinical-exchange-demo-'));
try {
  const redeliveryPath = join(directory, 'redelivery');
  const withdrawalPath = join(directory, 'withdrawal');
  mkdirSync(redeliveryPath);
  mkdirSync(withdrawalPath);
  console.log(JSON.stringify({
    orderedRedelivery: exchange(redeliveryPath),
    inTransitWithdrawal: withdrawal(withdrawalPath),
  }, null, 2));
} finally {
  rmSync(directory, { force: true, recursive: true });
}
