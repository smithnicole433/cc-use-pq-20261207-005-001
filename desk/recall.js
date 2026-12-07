import { randomUUID } from 'node:crypto';
import {
  checkWithdrawal, checkWithdrawalResponse, closeReceipt, ensure, hash, id, int,
  sealWithdrawal, sealWithdrawalResponse, shape, text,
} from '../exchange/wire.js';
import { event, json, parse } from './database.js';

export const recallStates = {
  APPLIED: 'APPLIED',
  NOT_APPLIED: 'NOT_APPLIED',
  NOT_RECEIVED: 'NOT_RECEIVED',
  PENDING: 'PENDING',
};

function sortedMessages(messages) {
  return [...new Set(messages.map((message) => id(message)))].sort();
}

function withdrawalSummary(row) {
  return {
    id: row.id,
    direction: row.direction,
    peer: row.peer,
    grantId: row.grant_id,
    referral: row.referral,
    subject: row.subject,
    purpose: row.purpose,
    reason: row.reason,
    created: row.created,
    noticeHash: row.notice_hash,
    responseHash: row.response_hash,
    respondedAt: row.responded_at,
  };
}

export class Recall {
  constructor(db, identity, authority, dispatch, intake) {
    this.db = db;
    this.identity = identity;
    this.authority = authority;
    this.dispatch = dispatch;
    this.intake = intake;
  }

  withdrawalRow(identifier, direction, peer) {
    return this.db.one('SELECT * FROM withdrawals WHERE id=? AND direction=? AND peer=?',
      id(identifier), direction, id(peer));
  }

  messageRows(identifier, direction, peer) {
    return this.db.all(`SELECT * FROM withdrawal_messages WHERE withdrawal_id=? AND direction=? AND peer=?
      ORDER BY ordinal`, id(identifier), direction, id(peer));
  }

  // 发送机构：在本地停发的同时，向接收机构提出可核验的在途撤回。
  open(input, now) {
    shape(input, ['peer', 'grantId', 'reason'], ['id', 'messages']);
    const peerName = id(input.peer);
    const grantId = id(input.grantId);
    text(input.reason, 300);
    this.authority.peer(peerName);
    const grant = this.authority.requireGrant(grantId, 'out');
    ensure(grant.peer === peerName, 'WITHDRAWAL_SCOPE', '撤回许可与对端不匹配');
    const all = this.db.all('SELECT message,grant_id,report,version,state FROM outgoing WHERE grant_id=?', grantId);
    let chosen;
    if (input.messages === undefined) {
      chosen = all.map((row) => row.message).sort();
      ensure(chosen.length >= 1, 'WITHDRAWAL_SCOPE', '该许可下没有可撤回的送件');
    } else {
      ensure(Array.isArray(input.messages) && input.messages.length >= 1, 'FORMAT', '撤回送件清单不能为空');
      const raw = input.messages.map((message) => id(message));
      ensure(new Set(raw).size === raw.length, 'FORMAT', '撤回清单存在重复送件');
      const requested = sortedMessages(raw);
      for (const message of requested) {
        const row = all.find((candidate) => candidate.message === message);
        ensure(row, 'WITHDRAWAL_SCOPE', '撤回送件不属于该发送许可');
      }
      chosen = requested;
    }
    const identifier = input.id === undefined ? randomUUID() : id(input.id);
    const existing = this.withdrawalRow(identifier, 'out', peerName);
    if (existing) {
      ensure(existing.grant_id === grantId && existing.reason === input.reason,
        'WITHDRAWAL_CONFLICT', '同一撤回标识已用于不同范围或理由');
      const prior = this.messageRows(identifier, 'out', peerName).map((row) => row.message).sort();
      ensure(JSON.stringify(prior) === JSON.stringify(chosen), 'WITHDRAWAL_CONFLICT', '同一撤回标识的送件清单不同');
      return event(identifier, this.details({ peer: peerName, id: identifier }), { replay: true });
    }
    // 本地停发与撤回登记在同一事务内完成；已停发的许可沿用原理由，避免覆盖原始原因。
    if (grant.withdrawn === null) {
      this.authority.withdraw({ id: grantId, direction: 'out', reason: input.reason }, now);
    }
    this.dispatch.stopGrant(grantId, 'GRANT_WITHDRAWN');
    for (const message of chosen) {
      const bound = this.db.one('SELECT withdrawal_id FROM withdrawal_messages WHERE peer=? AND message=?',
        peerName, message);
      ensure(!bound, 'WITHDRAWAL_CONFLICT', '该送件已纳入另一撤回，重复材料不能扩大撤回范围');
    }
    const body = {
      id: identifier,
      from: this.identity.institution,
      to: peerName,
      grantId,
      referral: grant.referral,
      subject: grant.subject,
      purpose: grant.purpose,
      reason: input.reason,
      messages: chosen,
      time: now,
    };
    const notice = sealWithdrawal(body, this.identity);
    const digest = hash(notice);
    this.db.run(`INSERT INTO withdrawals(id,direction,peer,grant_id,referral,subject,purpose,reason,notice,
      notice_hash,created) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    identifier, 'out', peerName, grantId, grant.referral, grant.subject, grant.purpose, input.reason,
    json(notice), digest, now);
    chosen.forEach((message, ordinal) => {
      this.db.run(`INSERT INTO withdrawal_messages(withdrawal_id,direction,peer,ordinal,message)
        VALUES (?,?,?,?,?)`, identifier, 'out', peerName, ordinal, message);
    });
    return event(identifier, this.details({ peer: peerName, id: identifier }), { digest, messages: chosen.length });
  }

  dispositionFor(incoming) {
    if (!incoming) {
      return { disposition: recallStates.NOT_RECEIVED, reason: 'NOT_RECEIVED' };
    }
    if (incoming.outcome === 'APPLIED' || incoming.outcome === 'ALREADY_CURRENT') {
      return {
        disposition: recallStates.APPLIED,
        reason: incoming.reason,
        receipt: parse(incoming.receipt),
      };
    }
    return {
      disposition: recallStates.NOT_APPLIED,
      reason: incoming.reason,
      receipt: parse(incoming.receipt),
    };
  }

  // 接收机构：核对撤回方、许可与原送件，给出逐件处置证据并阻止后续采用。
  receive(notice, now) {
    shape(notice, ['protocol', 'body', 'signature']);
    const sender = this.authority.peer(notice.body?.from, false);
    const body = checkWithdrawal(notice, sender, this.identity);
    const existing = this.withdrawalRow(body.id, 'in', body.from);
    if (existing) {
      ensure(existing.notice_hash === hash(notice), 'WITHDRAWAL_CONFLICT', '同一撤回标识的签名内容不同');
      return event(body.id, this.details({ peer: body.from, id: body.id }), { replay: true });
    }
    const grant = this.authority.grant(body.grantId, 'in');
    ensure(grant, 'UNKNOWN_GRANT', '撤回涉及的接收许可不存在');
    ensure(grant.peer === body.from && grant.referral === body.referral
      && grant.subject === body.subject && grant.purpose === body.purpose,
      'WITHDRAWAL_SCOPE', '撤回范围与本地登记许可不一致');
    const messages = sortedMessages(body.messages);
    for (const message of messages) {
      const bound = this.db.one('SELECT withdrawal_id FROM withdrawal_targets WHERE peer=? AND message=?',
        body.from, message);
      ensure(!bound, 'WITHDRAWAL_CONFLICT', '该送件已纳入另一撤回，重复或重叠材料不能扩大撤回范围');
    }
    const results = [];
    for (const message of messages) {
      let incoming = this.intake.incoming(body.from, message);
      // 尚未正式采用的待重审来件立即终局，即使前序之后补齐也不得再进入可用报告。
      if (incoming && incoming.outcome === 'DEFERRED') {
        incoming = this.closeWithheld(body.from, message, now);
      }
      const result = this.dispositionFor(incoming);
      results.push({ message, ...result });
    }
    const responseBody = {
      id: body.id,
      from: this.identity.institution,
      to: body.from,
      grantId: body.grantId,
      results,
      time: now,
    };
    const response = sealWithdrawalResponse(responseBody, this.identity);
    const noticeDigest = hash(notice);
    const responseDigest = hash(response);
    this.db.run(`INSERT INTO withdrawals(id,direction,peer,grant_id,referral,subject,purpose,reason,notice,
      notice_hash,created,response,response_hash,responded_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    body.id, 'in', body.from, body.grantId, body.referral, body.subject, body.purpose, body.reason,
    json(notice), noticeDigest, body.time, json(response), responseDigest, now);
    results.forEach((result, ordinal) => {
      this.db.run(`INSERT INTO withdrawal_messages(withdrawal_id,direction,peer,ordinal,message,disposition,reason)
        VALUES (?,?,?,?,?,?,?)`, body.id, 'in', body.from, ordinal, result.message, result.disposition, result.reason);
      this.db.run('INSERT INTO withdrawal_targets(peer,message,withdrawal_id,created) VALUES (?,?,?,?)',
        body.from, result.message, body.id, now);
    });
    return event(body.id, this.details({ peer: body.from, id: body.id }),
      { digest: responseDigest, messages: results.length });
  }

  // 待重审件因撤回而关闭：以原密封件签发终局回执并清除保留密文。
  closeWithheld(peer, message, now) {
    const row = this.intake.incoming(peer, message);
    ensure(row?.packet, 'INTEGRITY', '待重审收件缺少原密文');
    const packet = parse(row.packet);
    ensure(hash(packet) === row.packet_hash, 'INTEGRITY', '待重审密封件摘要不一致');
    const receipt = closeReceipt(packet, { outcome: 'REJECTED', reason: 'WITHDRAWN' }, this.identity, now);
    this.db.run(`UPDATE incoming SET packet=NULL,outcome='REJECTED',reason='WITHDRAWN',last_attempt=?,receipt=?
      WHERE peer=? AND message=?`, now, json(receipt), peer, message);
    return this.intake.incoming(peer, message);
  }

  // 发送机构：核验对端签署的处置结果，并登记其中随附的逐件回执。
  confirm(input, now) {
    shape(input, ['peer', 'response']);
    const peerName = id(input.peer);
    const sender = this.authority.peer(peerName, false);
    const body = checkWithdrawalResponse(input.response, sender, this.identity);
    const withdrawal = this.withdrawalRow(body.id, 'out', peerName);
    ensure(withdrawal, 'UNKNOWN_WITHDRAWAL', '找不到对应的在途撤回');
    ensure(withdrawal.grant_id === body.grantId, 'WITHDRAWAL_SCOPE', '撤回答复许可不匹配');
    if (withdrawal.response !== null) {
      ensure(withdrawal.response_hash === hash(input.response), 'WITHDRAWAL_CONFLICT',
        '同一撤回已登记不同的处置结果');
      return event(body.id, this.details({ peer: peerName, id: body.id }), { replay: true });
    }
    const expected = this.messageRows(body.id, 'out', peerName).map((row) => row.message).sort();
    const actual = body.results.map((result) => result.message).sort();
    ensure(JSON.stringify(expected) === JSON.stringify(actual), 'WITHDRAWAL_SCOPE',
      '撤回答复覆盖的送件清单与原撤回不一致');
    for (const result of body.results) {
      const outgoing = this.dispatch.row(result.message);
      ensure(outgoing.peer === peerName && outgoing.grant_id === withdrawal.grant_id,
        'WITHDRAWAL_SCOPE', '撤回答复涉及非本撤回的送件');
      if (result.disposition === recallStates.NOT_RECEIVED) {
        ensure(result.receipt === undefined, 'FORMAT', '未收到的来件不能附回执');
      } else {
        const receipt = result.receipt;
        ensure(receipt && receipt.body.message === result.message
          && receipt.body.packetHash === outgoing.packet_hash, 'RECEIPT_MISMATCH',
          '撤回处置回执未绑定原送件密封件');
        // 先核验对端处置证据，再让本地送件状态机吸收随附回执；重复回执保持幂等。
        this.dispatch.acceptReceipt(receipt, now);
        const saved = this.dispatch.row(result.message);
        const actual = saved.receipt ? parse(saved.receipt).body.outcome : null;
        const wasApplied = ['APPLIED', 'ALREADY_CURRENT'].includes(actual);
        // 处置状态必须与回执的真实办理结果一致，任一方向的翻转都不可接受。
        ensure(result.disposition === recallStates.APPLIED ? wasApplied : !wasApplied,
          'WITHDRAWAL_CONFLICT', '撤回处置状态与随附回执的办理结果不一致');
      }
    }
    const digest = hash(input.response);
    this.db.run('UPDATE withdrawals SET response=?,response_hash=?,responded_at=? WHERE id=? AND direction=? AND peer=?',
      json(input.response), digest, now, body.id, 'out', peerName);
    body.results.forEach((result, ordinal) => {
      this.db.run('UPDATE withdrawal_messages SET disposition=?,reason=? WHERE withdrawal_id=? AND direction=? AND peer=? AND ordinal=?',
        result.disposition, result.reason, body.id, 'out', peerName, ordinal);
    });
    return event(body.id, this.details({ peer: peerName, id: body.id }),
      { digest, results: body.results.length });
  }

  status(input) {
    shape(input, ['peer', 'message']);
    const peerName = id(input.peer);
    const message = id(input.message);
    const binding = this.db.one(`SELECT w.id AS id,w.response_hash AS response_hash,m.disposition AS disposition
      FROM withdrawal_messages m JOIN withdrawals w
        ON w.id=m.withdrawal_id AND w.direction=m.direction AND w.peer=m.peer
      WHERE m.peer=? AND m.message=? AND m.direction='out'`, peerName, message);
    if (!binding) {
      return { peer: peerName, message, state: recallStates.NOT_RECEIVED, withdrawalId: null };
    }
    const state = binding.response_hash === null
      ? recallStates.PENDING
      : (binding.disposition ?? recallStates.PENDING);
    return { peer: peerName, message, withdrawalId: binding.id, state };
  }

  list(query = {}) {
    shape(query, [], ['peer', 'direction', 'limit']);
    const peer = query.peer === undefined ? null : id(query.peer);
    const direction = query.direction ?? null;
    ensure(direction === null || direction === 'in' || direction === 'out', 'FORMAT', '撤回方向需为 in 或 out');
    const limit = int(query.limit ?? 100, 1, 500);
    return this.db.all(`SELECT * FROM withdrawals WHERE (? IS NULL OR peer=?) AND (? IS NULL OR direction=?)
      ORDER BY created,id LIMIT ?`, peer, peer, direction, direction, limit).map(withdrawalSummary);
  }

  details(input) {
    shape(input, ['peer', 'id']);
    const peerName = id(input.peer);
    const identifier = id(input.id);
    const row = this.withdrawalRow(identifier, 'out', peerName) ?? this.withdrawalRow(identifier, 'in', peerName);
    ensure(row, 'UNKNOWN_WITHDRAWAL', '找不到撤回记录');
    const messages = this.messageRows(identifier, row.direction, peerName).map((entry) => ({
      message: entry.message,
      disposition: entry.disposition,
      reason: entry.reason,
    }));
    return {
      ...withdrawalSummary(row),
      notice: parse(row.notice),
      response: row.response ? parse(row.response) : null,
      messages,
    };
  }
}
