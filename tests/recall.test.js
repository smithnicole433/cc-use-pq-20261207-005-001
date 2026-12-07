import assert from 'node:assert/strict';
import test from 'node:test';
import {
  authorized, connect, grant, issue, NOW, offer, pair, prepare,
} from './fixture.js';
import { closeReceipt, hash, sealWithdrawal, sealWithdrawalResponse } from '../exchange/wire.js';

// 合成场景：实验室就同一转诊发出原始报告与修订，在密封件已取出之后办理在途撤回。
function buildVersions(env, count = 2) {
  const { lab } = env;
  const messages = [];
  for (let version = 0; version < count; version++) {
    issue(lab, version);
    messages.push(offer(lab, prepare(lab, version + 1).message));
  }
  return messages;
}

function openRecall(env, messages, overrides = {}) {
  const { lab } = env;
  const opened = lab.recallOpen({
    peer: 'hospital',
    grantId: 'permission',
    reason: '患者撤回继续披露授权',
    messages: messages.map((entry) => entry.message),
    ...overrides,
  });
  return opened;
}

test('撤回经签名往返：未正式采用的来件终止且答复证明未应用，实验室可逐件区分状态', (t) => {
  const env = pair(t);
  authorized(env, { allowance: 5 });
  const { lab, hospital } = env;
  const [first, second] = buildVersions(env, 2);
  // 修订件先到，因缺前序而暂存；原始件尚未在医院正式采用。
  const held = hospital.receive(second.packet);
  assert.equal(held.outcome, 'DEFERRED');
  lab.acknowledge(held.receipt);

  const opened = openRecall(env, [first, second]);
  assert.equal(opened.notice.protocol, 'referral-withdrawal/1');
  assert.equal(opened.response, null);
  assert.deepEqual(opened.messages.map((entry) => entry.message).sort(),
    [first.message, second.message].sort());
  // 本地停发与撤回登记在同一事务内完成。
  assert.equal(lab.grants()[0].withdrawn !== null, true);
  assert.equal(offer(lab, first.message).packet, undefined);
  assert.equal(lab.recallStatus({ peer: 'hospital', message: first.message }).state, 'PENDING');

  const received = hospital.recallReceive(opened.notice);
  assert.equal(received.response.protocol, 'referral-withdrawal-receipt/1');
  const byMessage = new Map(received.response.body.results.map((result) => [result.message, result]));
  assert.equal(byMessage.get(first.message).disposition, 'NOT_RECEIVED');
  assert.equal(byMessage.get(second.message).disposition, 'NOT_APPLIED');
  assert.equal(byMessage.get(second.message).reason, 'WITHDRAWN');
  assert.equal(byMessage.get(second.message).receipt.body.outcome, 'REJECTED');

  const confirmed = lab.recallConfirm({ peer: 'hospital', response: received.response });
  assert.equal(confirmed.responseHash, hash(received.response));
  const statusFirst = lab.recallStatus({ peer: 'hospital', message: first.message });
  const statusSecond = lab.recallStatus({ peer: 'hospital', message: second.message });
  assert.equal(statusFirst.state, 'NOT_RECEIVED');
  assert.equal(statusSecond.state, 'NOT_APPLIED');
  assert.equal(statusFirst.withdrawalId, opened.id);
  // 暂存件已被关闭为撤回终局，可用报告中不存在任何版本。
  assert.equal(hospital.incoming({ deferred: true }).length, 0);
  assert.throws(() => hospital.report({ peer: 'lab', report: 'report-a' }), { code: 'UNKNOWN_REPORT' });
  assert.equal(lab.verify().withdrawals.confirmed, 1);
  assert.equal(hospital.verify().withdrawals.targets, 2);
});

test('撤回时前序即使补齐，被撤回的暂存修订也不得再进入可用报告', (t) => {
  const env = pair(t);
  authorized(env, { allowance: 5 });
  const { lab, hospital } = env;
  const [first, second] = buildVersions(env, 2);
  hospital.receive(second.packet);
  const opened = openRecall(env, [first, second]);
  hospital.recallReceive(opened.notice);

  // 前序原始件随后才送达，但两份送件都是撤回目标，不能再被采用。
  const lateFirst = hospital.receive(first.packet);
  assert.equal(lateFirst.outcome, 'REJECTED');
  assert.equal(lateFirst.reason, 'WITHDRAWN');
  const retrySecond = hospital.retry({ peer: 'lab', message: second.message });
  assert.equal(retrySecond.reason, 'WITHDRAWN');
  assert.throws(() => hospital.report({ peer: 'lab', report: 'report-a' }), { code: 'UNKNOWN_REPORT' });
  assert.equal(hospital.grants()[0].used, 0);
});

test('医院已正式采用的原件及原回执保留，撤回答复明确告知先前已应用', (t) => {
  const env = pair(t);
  authorized(env, { allowance: 5 });
  const { lab, hospital } = env;
  const [first, second] = buildVersions(env, 2);
  const applied = hospital.receive(first.packet);
  assert.equal(applied.outcome, 'APPLIED');
  lab.acknowledge(applied.receipt);
  // 原始件已采用后，修订件具备完整前序，同样正式采用。
  const revised = hospital.receive(second.packet);
  assert.equal(revised.outcome, 'APPLIED');

  const opened = openRecall(env, [first, second]);
  const received = hospital.recallReceive(opened.notice);
  const byMessage = new Map(received.response.body.results.map((result) => [result.message, result]));
  assert.equal(byMessage.get(first.message).disposition, 'APPLIED');
  assert.equal(byMessage.get(first.message).receipt.body.outcome, 'APPLIED');
  assert.equal(byMessage.get(second.message).disposition, 'APPLIED');

  lab.recallConfirm({ peer: 'hospital', response: received.response });
  assert.equal(lab.recallStatus({ peer: 'hospital', message: first.message }).state, 'APPLIED');
  assert.equal(lab.recallStatus({ peer: 'hospital', message: second.message }).state, 'APPLIED');
  // 已正式采用的原件与原回执原样保留，当前版本停留在修订版。
  assert.equal(hospital.report({ peer: 'lab', report: 'report-a' }).version, 2);
  assert.deepEqual(hospital.incomingDetail({ peer: 'lab', message: first.message }).receipt, applied.receipt);
  const detail = lab.outgoingDetail({ message: first.message });
  assert.equal(detail.state, 'DELIVERED');
  assert.equal(detail.withdrawal.state, 'APPLIED');
});

test('没有医院处置证据时实验室只能显示本地停发与对端结果待确认', (t) => {
  const env = pair(t);
  authorized(env);
  const { lab, hospital } = env;
  const [first] = buildVersions(env, 1);
  hospital.receive(first.packet);
  const opened = openRecall(env, [first]);
  assert.equal(lab.recallStatus({ peer: 'hospital', message: first.message }).state, 'PENDING');
  const pending = lab.withdrawalDetail({ peer: 'hospital', id: opened.id });
  assert.equal(pending.response, null);
  assert.equal(pending.respondedAt, null);
  assert.equal(lab.withdrawals({ direction: 'out' })[0].responseHash, null);
  // 收到答复后才转为可核验的办理结果。
  const received = hospital.recallReceive(opened.notice);
  lab.recallConfirm({ peer: 'hospital', response: received.response });
  assert.notEqual(lab.recallStatus({ peer: 'hospital', message: first.message }).state, 'PENDING');
});

test('同一份送件的正式应用回执比撤回答复更晚抵达，仍按真实应用结果办理', (t) => {
  const env = pair(t);
  authorized(env, { allowance: 5 });
  const { lab, hospital } = env;
  const [first] = buildVersions(env, 1);
  const applied = hospital.receive(first.packet);
  assert.equal(applied.outcome, 'APPLIED');

  const opened = openRecall(env, [first]);
  const received = hospital.recallReceive(opened.notice);
  assert.equal(received.response.body.results[0].disposition, 'APPLIED');
  // 正式应用回执在撤回答复之后才由实验室登记，二者一致，不发生冲突。
  lab.recallConfirm({ peer: 'hospital', response: received.response });
  const ack = lab.acknowledge(applied.receipt);
  assert.equal(ack.state, 'DELIVERED');
  assert.equal(lab.recallStatus({ peer: 'hospital', message: first.message }).state, 'APPLIED');
  assert.deepEqual(lab.acknowledge(applied.receipt), ack);
});

test('已确认未应用之后，后到的正式应用回执不能改写撤回处置结果', (t) => {
  const env = pair(t);
  authorized(env, { allowance: 5 });
  const { lab, hospital, endpoints } = env;
  const [first, second] = buildVersions(env, 2);
  hospital.receive(second.packet);
  const opened = openRecall(env, [first, second]);
  const received = hospital.recallReceive(opened.notice);
  lab.recallConfirm({ peer: 'hospital', response: received.response });

  const fabricated = closeReceipt(first.packet, { outcome: 'APPLIED', reason: 'REPORT_ACCEPTED' },
    endpoints.hospital, NOW + 10);
  assert.throws(() => lab.acknowledge(fabricated), { code: 'WITHDRAWAL_CONFLICT' });
  assert.equal(lab.recallStatus({ peer: 'hospital', message: first.message }).state, 'NOT_RECEIVED');
});

test('撤回只能由持有原披露许可的发送机构提出，医院核对许可与原送件范围', (t) => {
  const env = pair(t);
  authorized(env);
  const { lab, hospital, endpoints } = env;
  const [first] = buildVersions(env, 1);
  const opened = openRecall(env, [first]);

  // 未登记的机构不能作为撤回方：路由阶段即拒绝，且其签名也不可能通过核验。
  const stranger = endpoints.unknown;
  const foreign = structuredClone(opened.notice);
  foreign.body = { ...foreign.body, from: stranger.institution };
  assert.throws(() => hospital.recallReceive(foreign), { code: 'UNKNOWN_PEER' });
  // 即使冒充成已登记的实验室机构，异钥签名仍被拒绝。
  const spoofed = structuredClone(opened.notice);
  spoofed.body = { ...spoofed.body, reason: '伪造撤回' };
  assert.throws(() => hospital.recallReceive(reSign(spoofed, stranger)), { code: 'SIGNATURE' });

  // 撤回范围引用了医院本地不存在的许可（实验室重签，结构仍合法）。
  const wrongGrant = structuredClone(opened.notice);
  wrongGrant.body = { ...wrongGrant.body, grantId: 'unknown-permission' };
  assert.throws(() => hospital.recallReceive(reSign(wrongGrant, endpoints.lab)), { code: 'UNKNOWN_GRANT' });

  // 转诊、病例或用途与本地许可不一致时拒绝整份撤回。
  const wrongScope = structuredClone(opened.notice);
  wrongScope.body = { ...wrongScope.body, referral: 'other-referral' };
  assert.throws(() => hospital.recallReceive(reSign(wrongScope, endpoints.lab)), { code: 'WITHDRAWAL_SCOPE' });

  // 撤回清单包含不属于该许可的送件标识，不能扩大撤回范围。
  assert.throws(() => lab.recallOpen({
    peer: 'hospital', grantId: 'permission', reason: '越权撤回', messages: ['message-not-owned'],
  }), { code: 'WITHDRAWAL_SCOPE' });
});

function reSign(notice, identity) {
  return sealWithdrawal(notice.body, identity);
}

test('重复、重叠或乱序的撤回材料不能扩大撤回范围，重放返回同一凭据', (t) => {
  const env = pair(t);
  authorized(env, { allowance: 6 });
  const { lab, hospital } = env;
  const packets = buildVersions(env, 3);
  const first = openRecall(env, packets.slice(0, 2), { id: 'recall-1' });
  const answered = hospital.recallReceive(first.notice);
  lab.recallConfirm({ peer: 'hospital', response: answered.response });

  // 完全重复的撤回是幂等重放。
  assert.deepEqual(hospital.recallReceive(first.notice).response, answered.response);
  assert.deepEqual(lab.recallOpen({
    peer: 'hospital', grantId: 'permission', reason: '患者撤回继续披露授权',
    messages: packets.slice(0, 2).map((entry) => entry.message), id: 'recall-1',
  }).notice, first.notice);

  // 试图把已撤回送件并入第二份撤回会被阻断。
  assert.throws(() => openRecall(env, [packets[1], packets[2]], { id: 'recall-2' }),
    { code: 'WITHDRAWAL_CONFLICT' });
  // 同标识不同清单也不能改写范围。
  assert.throws(() => openRecall(env, packets.slice(2), { id: 'recall-1' }),
    { code: 'WITHDRAWAL_CONFLICT' });

  // 仅含新送件的撤回可以独立办理，医院乱序收到第二份也不影响第一份结果。
  const second = openRecall(env, packets.slice(2), { id: 'recall-3' });
  const secondAnswer = hospital.recallReceive(second.notice);
  assert.equal(secondAnswer.response.body.results[0].message, packets[2].message);
  assert.equal(hospital.verify().withdrawals.incoming, 2);
});

test('另一转诊的正常来件与回签不因本次撤回而暂停', (t) => {
  const env = pair(t);
  connect(env);
  const { lab, hospital } = env;
  // 转诊 A：撤回其全部送件。
  lab.grant(grant({ id: 'grant-a', referral: 'referral-a', allowance: 4 }));
  hospital.grant(grant({ id: 'grant-a', direction: 'in', peer: 'lab', referral: 'referral-a', allowance: 4 }));
  // 转诊 B：独立许可与独立报告，继续正常交换。
  lab.grant(grant({ id: 'grant-b', referral: 'referral-b', allowance: 4 }));
  hospital.grant(grant({ id: 'grant-b', direction: 'in', peer: 'lab', referral: 'referral-b', allowance: 4 }));

  issue(lab, 0, { report: 'report-a', referral: 'referral-a' });
  const packetA = offer(lab, prepare(lab, 1, { grantId: 'grant-a', report: 'report-a' }).message);
  issue(lab, 0, { report: 'report-b', referral: 'referral-b', subject: 'case-token' });
  const packetB = offer(lab, prepare(lab, 1, { grantId: 'grant-b', report: 'report-b' }).message);

  const opened = lab.recallOpen({
    peer: 'hospital', grantId: 'grant-a', reason: '转诊A撤回', messages: [packetA.message],
  });
  hospital.recallReceive(opened.notice);

  const acceptedB = hospital.receive(packetB.packet);
  assert.equal(acceptedB.outcome, 'APPLIED');
  assert.equal(lab.acknowledge(acceptedB.receipt).state, 'DELIVERED');
  assert.equal(hospital.report({ peer: 'lab', report: 'report-b' }).version, 1);
  // 转诊 A 的来件仍是撤回终局，转诊 B 不受阻断表影响。
  assert.equal(hospital.receive(packetA.packet).reason, 'WITHDRAWN');
});

test('两端关闭重开账本后按真实办理结果继续处理，查询区分三类结果', (t) => {
  const env = pair(t);
  authorized(env, { allowance: 6 });
  const { lab, hospital } = env;
  const packets = buildVersions(env, 3);
  hospital.receive(packets[1].packet); // 修订件缺前序，暂存待重审
  hospital.receive(packets[0].packet); // 原始件正式采用；暂存件保持不动
  // packets[2] 从未送到医院
  const opened = openRecall(env, packets);
  const answer = hospital.recallReceive(opened.notice);

  env.close(lab);
  env.close(hospital);
  const labAgain = env.open('lab');
  const hospitalAgain = env.open('hospital');

  const replayed = hospitalAgain.recallReceive(opened.notice);
  assert.deepEqual(replayed.response, answer.response);
  labAgain.recallConfirm({ peer: 'hospital', response: answer.response });
  assert.equal(labAgain.recallStatus({ peer: 'hospital', message: packets[0].message }).state, 'APPLIED');
  assert.equal(labAgain.recallStatus({ peer: 'hospital', message: packets[1].message }).state, 'NOT_APPLIED');
  assert.equal(labAgain.recallStatus({ peer: 'hospital', message: packets[2].message }).state, 'NOT_RECEIVED');
  assert.equal(labAgain.verify().withdrawals.confirmed, 1);
  assert.equal(hospitalAgain.verify().withdrawals.targets, 3);
  // 重开后迟到的撤回目标重送仍被拒绝。
  assert.equal(hospitalAgain.receive(packets[1].packet).reason, 'WITHDRAWN');
});

test('撤回答复的签名、范围与逐件回执均受核验，篡改不能被确认', (t) => {
  const env = pair(t);
  authorized(env, { allowance: 5 });
  const { lab, hospital, endpoints } = env;
  const [first, second] = buildVersions(env, 2);
  hospital.receive(first.packet);
  const opened = openRecall(env, [first, second]);
  const answer = hospital.recallReceive(opened.notice);

  // 篡改处置结果且不重签：破坏的通知无法通过格式或签名核验。
  const tampered = structuredClone(answer.response);
  tampered.body = {
    ...tampered.body,
    results: tampered.body.results.map((result) => ({ ...result, disposition: 'NOT_RECEIVED' })),
  };
  assert.throws(() => lab.recallConfirm({ peer: 'hospital', response: tampered }), { code: 'FORMAT' });

  // 持医院密钥重签一份结构合法但处置被翻转的答复，逐件交叉核验仍会拦截。
  const flipped = structuredClone(answer.response);
  flipped.body = {
    ...flipped.body,
    results: flipped.body.results.map((result) => (
      result.disposition === 'APPLIED'
        ? { ...result, disposition: 'NOT_APPLIED' }
        : result
    )),
  };
  assert.throws(() => lab.recallConfirm({ peer: 'hospital', response: reSeal(flipped, endpoints.hospital) }),
    { code: 'WITHDRAWAL_CONFLICT' });

  // 答复清单缺少原撤回中的送件。
  const dropped = structuredClone(answer.response);
  dropped.body = { ...dropped.body, results: dropped.body.results.slice(0, 1) };
  assert.throws(() => lab.recallConfirm({ peer: 'hospital', response: reSeal(dropped, endpoints.hospital) }),
    { code: 'WITHDRAWAL_SCOPE' });

  // 同撤回重复确认必须提交完全相同的答复，不能替换处置证据。
  lab.recallConfirm({ peer: 'hospital', response: answer.response });
  const replacement = structuredClone(answer.response);
  replacement.body = { ...replacement.body, time: replacement.body.time + 1 };
  assert.throws(() => lab.recallConfirm({ peer: 'hospital', response: reSeal(replacement, endpoints.hospital) }),
    { code: 'WITHDRAWAL_CONFLICT' });
  // 原答复仍可幂等确认。
  assert.deepEqual(lab.recallConfirm({ peer: 'hospital', response: answer.response }).responseHash,
    hash(answer.response));
});

function reSeal(response, identity) {
  return sealWithdrawalResponse(response.body, identity);
}

test('撤回通知格式受约束：清单非空、去重且不超过上限，理由为受限文本', (t) => {
  const env = pair(t);
  authorized(env);
  const { lab } = env;
  const [first] = buildVersions(env, 1);
  assert.throws(() => lab.recallOpen({ peer: 'hospital', grantId: 'permission', reason: '', messages: [first.message] }),
    { code: 'FORMAT' });
  assert.throws(() => lab.recallOpen({
    peer: 'hospital', grantId: 'permission', reason: '重复', messages: [first.message, first.message],
  }), { code: 'FORMAT' });
  assert.throws(() => lab.recallOpen({ peer: 'hospital', grantId: 'permission', reason: '空清单', messages: [] }),
    { code: 'FORMAT' });
  // 该许可下没有任何送件时，默认撤回没有可办理对象。
  lab.grant(grant({ id: 'unused-permission' }));
  assert.throws(() => lab.recallOpen({ peer: 'hospital', grantId: 'unused-permission', reason: '无送件' }),
    { code: 'WITHDRAWAL_SCOPE' });
  assert.throws(() => lab.recallOpen({ peer: 'stranger', grantId: 'permission', reason: '未知对端', messages: [first.message] }),
    { code: 'UNKNOWN_PEER' });
});

test('撤回与送件视图、审计及完整性核对相互一致', (t) => {
  const env = pair(t);
  authorized(env, { allowance: 5 });
  const { lab, hospital } = env;
  const [first, second] = buildVersions(env, 2);
  hospital.receive(first.packet);
  const opened = openRecall(env, [first, second]);
  const answer = hospital.recallReceive(opened.notice);
  const auditBefore = lab.audit().length;
  lab.recallConfirm({ peer: 'hospital', response: answer.response });
  assert.equal(lab.audit().length, auditBefore + 1);

  const view = lab.referral({ peer: 'hospital', referral: 'referral-a' });
  assert.deepEqual(view.outgoing.map((entry) => entry.withdrawalId), [opened.id, opened.id]);
  assert.deepEqual(lab.withdrawals().map((entry) => entry.id), [opened.id]);
  assert.equal(hospital.withdrawals({ direction: 'in' })[0].noticeHash, hash(opened.notice));
  assert.equal(lab.verify().audit.events, lab.audit().length);
  assert.equal(hospital.verify().receive.applied, 1);
});

test('撤回关闭后的待重审件不再被到期清理重复办理，撤回处理失败整体回滚', (t) => {
  const env = pair(t);
  authorized(env, { allowance: 5, ends: NOW + 100_000 });
  const { lab, hospital } = env;
  const [first, second] = buildVersions(env, 2);
  hospital.receive(second.packet); // 暂存
  const opened = openRecall(env, [first, second]);
  hospital.recallReceive(opened.notice);
  env.advance(60_000); // 密封件到期
  const sweep = hospital.expire({ peer: 'lab' });
  assert.deepEqual(sweep.receipts, []);
  assert.equal(hospital.incomingDetail({ peer: 'lab', message: second.message }).reason, 'WITHDRAWN');

  // 接收侧处理一份范围不符的撤回时，任何已做的关闭都随事务整体回滚。
  lab.grant(grant({ id: 'second-permission' }));
  hospital.grant(grant({ id: 'second-permission', direction: 'in', peer: 'lab' }));
  issue(lab, 2);
  const thirdPrepared = prepare(lab, 3, { grantId: 'second-permission' });
  const third = offer(lab, thirdPrepared.message);
  hospital.receive(third.packet);
  const bad = structuredClone(opened.notice);
  bad.body = { ...bad.body, id: 'recall-bad', referral: 'other-referral', messages: [third.message] };
  assert.throws(() => hospital.recallReceive(sealWithdrawal(bad.body, env.endpoints.lab)),
    { code: 'WITHDRAWAL_SCOPE' });
  // 回滚后第三份送件仍是待重审，且未被加入阻断表。
  assert.equal(hospital.incoming({ deferred: true }).some((entry) => entry.message === third.message), true);
  assert.equal(hospital.verify().withdrawals.incoming, 1);
});

test('撤回目标上的密文改动无法绕过来源签名骗取撤回回执', (t) => {
  const env = pair(t);
  authorized(env, { allowance: 5 });
  const { lab, hospital } = env;
  const [first] = buildVersions(env, 1);
  const opened = openRecall(env, [first]);
  hospital.recallReceive(opened.notice);
  // 篡改密文后签名失效：不能诱导医院为撤回目标签发任何回执。
  const forged = structuredClone(first.packet);
  forged.ciphertext = forged.ciphertext.slice(0, -2)
    + (forged.ciphertext.endsWith('AA') ? 'BB' : 'AA');
  assert.throws(() => hospital.receive(forged), { code: 'SIGNATURE' });
  // 原始合法重送仍得到认证后的撤回终局。
  const legit = hospital.receive(first.packet);
  assert.equal(legit.outcome, 'REJECTED');
  assert.equal(legit.reason, 'WITHDRAWN');
});
