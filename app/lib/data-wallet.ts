import 'server-only';
import { ObjectId } from 'mongodb';
import clientPromise from './mongodb';
import { FileAttachment, Movement, PendingWithdraw, UserOption } from './definitions';
import type { LedgerEvent } from './positions';
import { MASTER_ADMIN_EMAIL, isMasterAdmin } from './master-admin';

// Só quem já tem carteira custodiada — seletor do depósito, que não cria
// carteira (ver createCustodialWallet em stellar.ts).
export async function listUsersWithCustodialWallet(): Promise<UserOption[]> {
  const client = await clientPromise;
  const db = client.db();
  // find em vez de distinct: o cliente usa a Stable API estrita
  // (mongodb.ts, apiStrict), que não aceita o comando distinct.
  const owners = await db
    .collection('wallet')
    .find({ type: { $in: ['main', 'stellar'] }, secret: { $nin: [null, ''] } }, { projection: { user: 1 } })
    .toArray();
  const ids = [...new Map(owners.filter((w) => w.user).map((w) => [w.user.toString(), w.user])).values()];
  if (ids.length === 0) return [];
  const docs = await db
    .collection('user')
    .find({ _id: { $in: ids }, isActive: { $ne: false } }, { projection: { name: 1, email: 1 } })
    .sort({ name: 1 })
    .toArray();
  return docs.map((d) => ({ _id: d._id.toString(), name: d.name, email: d.email }));
}

export type WalletUserAdminRow = {
  userId: string;
  name: string;
  email: string;
  // Tem o papel 'wallet' (dado no web, em Configurações > Usuários) ou é admin.
  enabled: boolean;
  isActive: boolean;
  custodialKey: string | null;
};

// Tela Usuários: quem está habilitado a usar o wallet e/ou já tem carteira
// custodiada (inclusive quem perdeu o papel depois — a carteira continua lá).
export async function listWalletUsersAdmin(): Promise<WalletUserAdminRow[]> {
  const client = await clientPromise;
  const db = client.db();
  const custodial = await db
    .collection('wallet')
    .find({ type: { $in: ['main', 'stellar'] }, secret: { $nin: [null, ''] } }, { projection: { user: 1, key: 1, type: 1 } })
    .toArray();
  // 'main' tem prioridade sobre 'stellar' (mesma regra de getUserMainWallet).
  const keyByUser = new Map<string, string>();
  for (const w of custodial.sort((a, b) => (a.type === 'main' ? 1 : 0) - (b.type === 'main' ? 1 : 0))) {
    if (w.user) keyByUser.set(w.user.toString(), w.key as string);
  }

  const or: Record<string, unknown>[] = [
    { roles: 'wallet' },
    { globalRole: 'admin' },
    { _id: { $in: [...keyByUser.keys()].map((id) => new ObjectId(id)) } },
  ];
  if (MASTER_ADMIN_EMAIL) or.push({ email: MASTER_ADMIN_EMAIL });

  const docs = await db
    .collection('user')
    .find({ $or: or }, { projection: { name: 1, email: 1, roles: 1, globalRole: 1, isActive: 1 } })
    .sort({ name: 1 })
    .toArray();
  return docs.map((d) => {
    const userId = d._id.toString();
    const roles: unknown[] = Array.isArray(d.roles) ? d.roles : [];
    return {
      userId,
      name: d.name || '(sem nome)',
      email: d.email || '',
      enabled: roles.includes('wallet') || d.globalRole === 'admin' || isMasterAdmin(d.email),
      isActive: d.isActive !== false,
      custodialKey: keyByUser.get(userId) ?? null,
    };
  });
}

// Nome de um usuário por id.
export async function getUserName(userId: string): Promise<{ name: string; email: string } | null> {
  const client = await clientPromise;
  const d = await client
    .db()
    .collection('user')
    .findOne({ _id: new ObjectId(userId) }, { projection: { name: 1, email: 1 } });
  if (!d) return null;
  return { name: d.name, email: d.email };
}

// Todas as wallets cadastradas (sem secrets) — usado na visão geral do admin.
export async function listAllWallets(): Promise<
  { userId: string; key: string; type: string }[]
> {
  const client = await clientPromise;
  const docs = await client
    .db()
    .collection('wallet')
    .find({}, { projection: { user: 1, key: 1, type: 1 } })
    .toArray();
  return docs
    .filter((d) => d.user && d.key)
    .map((d) => ({
      userId: d.user.toString(),
      key: d.key as string,
      type: (d.type as string) || 'desconhecido',
    }));
}

// Usuários por lista de ids (nome/email apenas).
export async function getUsersByIds(ids: string[]): Promise<UserOption[]> {
  if (ids.length === 0) return [];
  const client = await clientPromise;
  const docs = await client
    .db()
    .collection('user')
    .find(
      { _id: { $in: ids.map((id) => new ObjectId(id)) } },
      { projection: { name: 1, email: 1 } },
    )
    .toArray();
  return docs.map((d) => ({
    _id: d._id.toString(),
    name: d.name || '(sem nome)',
    email: d.email || '',
  }));
}

// Issuers com nome e chave pública — identifica quais ativos são emitidos por nós.
export async function listIssuerKeys(): Promise<{ name: string; publicKey: string }[]> {
  const client = await clientPromise;
  const docs = await client
    .db()
    .collection('issuer')
    .find({}, { projection: { name: 1, public_key: 1 } })
    .toArray();
  return docs
    .filter((d) => d.public_key)
    .map((d) => ({ name: d.name as string, publicKey: d.public_key as string }));
}

// Metadados dos issuers para a tela de gerenciamento (admin). NUNCA retorna o
// `secret` — só um booleano indicando se ele está presente.
export type IssuerAdminRow = {
  name: string;
  publicKey: string;
  displayName: string | null;
  mirror: string | null;
  hasSecret: boolean;
};

export async function listIssuersAdmin(): Promise<IssuerAdminRow[]> {
  const client = await clientPromise;
  const docs = await client
    .db()
    .collection('issuer')
    .find({}, { projection: { name: 1, public_key: 1, displayName: 1, mirror: 1, secret: 1 } })
    .sort({ name: 1 })
    .toArray();
  return docs.map((d) => ({
    name: d.name as string,
    publicKey: (d.public_key as string) ?? '',
    displayName: (d.displayName as string | undefined) ?? null,
    mirror: (d.mirror as string | undefined) ?? null,
    hasSecret: Boolean(d.secret),
  }));
}

// Emails dos administradores (para notificações de pedidos).
export async function getAdminEmails(): Promise<string[]> {
  const client = await clientPromise;
  const docs = await client
    .db()
    .collection('user')
    .find({ globalRole: 'admin' }, { projection: { email: 1 } })
    .toArray();
  return docs.map((d) => d.email as string).filter(Boolean);
}

// Registra um pedido de saque (status 'requested') — cumprido depois pelo admin.
// `destination` é a chave PIX (BRL) ou o endereço da cripto informado pelo usuário.
export async function recordWithdrawRequest(params: {
  userId: string;
  amount: string;
  coin: string;
  destination: string;
  desc?: string;
  // Valor em BRL no momento do pedido — mesmo raciocínio de recordDeposit.
  valueBrl?: number | null;
}): Promise<void> {
  const client = await clientPromise;
  await client.db().collection('withdraw').insertOne({
    user: new ObjectId(params.userId),
    amount: params.amount,
    coin: params.coin,
    destination: params.destination,
    desc: params.desc || null,
    valueBrl: params.valueBrl ?? null,
    status: 'requested',
    timestamp: new Date(),
  });
}

// Soma dos pedidos de saque ainda pendentes ('requested') de um usuário numa
// moeda — usado para não deixar pedir mais do que o saldo já comprometido em
// outros pedidos abertos.
export async function getPendingWithdrawTotal(userId: string, coin: string): Promise<number> {
  const client = await clientPromise;
  const docs = await client
    .db()
    .collection('withdraw')
    .find(
      { user: new ObjectId(userId), coin, status: 'requested' },
      { projection: { amount: 1 } },
    )
    .toArray();
  return docs.reduce((sum, d) => sum + (Number(d.amount) || 0), 0);
}

// Cancela um pedido de saque do PRÓPRIO usuário, só se ainda estiver pendente
// ('requested'). Update condicional atômico: se o admin já processou (status
// mudou) ou o pedido não é do usuário, não mexe. Nada on-chain foi reservado no
// pedido, então cancelar é só marcar o status. Retorna true se cancelou.
export async function cancelWithdrawRequest(params: { id: string; userId: string }): Promise<boolean> {
  if (!ObjectId.isValid(params.id)) return false;
  const client = await clientPromise;
  const res = await client.db().collection('withdraw').updateOne(
    { _id: new ObjectId(params.id), user: new ObjectId(params.userId), status: 'requested' },
    { $set: { status: 'cancelled', cancelledAt: new Date() } },
  );
  return res.modifiedCount > 0;
}

// Pedidos de saque pendentes, com dados do solicitante.
export async function listPendingWithdrawals(): Promise<PendingWithdraw[]> {
  const client = await clientPromise;
  const db = client.db();
  const docs = await db
    .collection('withdraw')
    .find({ status: 'requested' })
    .sort({ timestamp: 1 })
    .toArray();

  const userIds = [...new Set(docs.map((d) => d.user?.toString()).filter(Boolean))];
  const users = await db
    .collection('user')
    .find(
      { _id: { $in: userIds.map((id) => new ObjectId(id as string)) } },
      { projection: { name: 1, email: 1 } },
    )
    .toArray();
  const byId = new Map(users.map((u) => [u._id.toString(), u]));

  return docs.map((d) => {
    const uid = d.user?.toString() ?? '';
    const u = byId.get(uid);
    return {
      _id: d._id.toString(),
      userId: uid,
      userName: u?.name || '(usuário removido)',
      userEmail: u?.email || '',
      amount: String(d.amount),
      coin: d.coin,
      destination: d.destination || null,
      desc: d.desc ?? null,
      timestamp: d.timestamp ?? d._id.getTimestamp(),
    };
  });
}

export async function getWithdrawById(id: string) {
  const client = await clientPromise;
  return client.db().collection('withdraw').findOne({ _id: new ObjectId(id) });
}

// Conclui um saque: guarda o hash da transação Stellar e o comprovante externo.
export async function completeWithdraw(params: {
  id: string;
  adminId: string;
  txHash: string;
  proof?: string;
  proofFile?: FileAttachment | null;
}): Promise<void> {
  const client = await clientPromise;
  await client.db().collection('withdraw').updateOne(
    { _id: new ObjectId(params.id) },
    {
      $set: {
        status: 'completed',
        txHash: params.txHash,
        proof: params.proof || null,
        proofFile: params.proofFile || null,
        completedAt: new Date(),
        completedBy: new ObjectId(params.adminId),
      },
    },
  );
}

export async function rejectWithdraw(params: {
  id: string;
  adminId: string;
  reason: string;
}): Promise<void> {
  const client = await clientPromise;
  await client.db().collection('withdraw').updateOne(
    { _id: new ObjectId(params.id) },
    {
      $set: {
        status: 'rejected',
        rejectionReason: params.reason,
        completedAt: new Date(),
        completedBy: new ObjectId(params.adminId),
      },
    },
  );
}

// Códigos dos tokens disponíveis (issuers cadastrados).
export async function listIssuerNames(): Promise<string[]> {
  const client = await clientPromise;
  const docs = await client
    .db()
    .collection('issuer')
    .find({}, { projection: { name: 1 } })
    .sort({ name: 1 })
    .toArray();
  return docs.map((d) => d.name as string);
}

// Registra um depósito no histórico (coleção `deposit`).
export async function recordDeposit(params: {
  userId: string;
  amount: string;
  coin: string;
  desc?: string;
  receiptFile?: FileAttachment | null;
  // Valor em BRL no momento do depósito (cotação já resolvida por quem
  // chama, com o issuer certo) — null quando a cotação não estava
  // disponível. Guardado como fato histórico, nunca recalculado depois.
  valueBrl?: number | null;
}): Promise<void> {
  const client = await clientPromise;
  await client.db().collection('deposit').insertOne({
    user: new ObjectId(params.userId),
    amount: params.amount,
    coin: params.coin,
    desc: params.desc || null,
    receiptFile: params.receiptFile || null,
    valueBrl: params.valueBrl ?? null,
    timestamp: new Date(),
  });
}

// Registra uma conversão no histórico (coleção `conversion`).
export async function recordConversion(params: {
  userId: string;
  fromCoin: string;
  amountFrom: string;
  toCoin: string;
  amountTo: string;
  // Valor em BRL da troca no momento — vira o "recebido" do lado de saída e
  // o custo da entrada na moeda de destino (sem isso o custo da posição
  // nova se perde quando nenhum dos lados é BRL).
  valueBrl?: number | null;
  // Fechamento (total ou parcial) da posição da moeda que saiu, calculado
  // antes de executar a troca; null quando não dá pra afirmar o custo.
  costBasisBrl?: number | null;
  realizedBrl?: number | null;
  positionClosed?: boolean | null;
}): Promise<void> {
  const client = await clientPromise;
  await client.db().collection('conversion').insertOne({
    user: new ObjectId(params.userId),
    fromCoin: params.fromCoin,
    amountFrom: params.amountFrom,
    toCoin: params.toCoin,
    amountTo: params.amountTo,
    valueBrl: params.valueBrl ?? null,
    costBasisBrl: params.costBasisBrl ?? null,
    realizedBrl: params.realizedBrl ?? null,
    positionClosed: params.positionClosed ?? null,
    timestamp: new Date(),
  });
}

// Histórico COMPLETO de movimentos que mexem em posição (não o recorte de
// getUserMovements, que limita a 100 — o custo médio depende de tudo desde a
// primeira entrada). Saque só conta depois de concluído: enquanto está só
// 'requested' a moeda ainda está na carteira.
export async function getUserLedger(userId: string): Promise<LedgerEvent[]> {
  const client = await clientPromise;
  const db = client.db();
  const uid = new ObjectId(userId);

  const [deposits, withdraws, conversions] = await Promise.all([
    db.collection('deposit').find({ user: uid }, { projection: { coin: 1, amount: 1, valueBrl: 1, timestamp: 1 } }).toArray(),
    db.collection('withdraw').find({ user: uid, status: 'completed' }, { projection: { coin: 1, amount: 1, valueBrl: 1, timestamp: 1, completedAt: 1 } }).toArray(),
    db.collection('conversion').find({ user: uid }).toArray(),
  ]);

  return [
    ...deposits.map((d): LedgerEvent => ({
      kind: 'deposit',
      id: d._id.toString(),
      at: d.timestamp ?? d._id.getTimestamp(),
      coin: d.coin,
      qty: Number(d.amount),
      valueBrl: (d.valueBrl as number | null | undefined) ?? null,
    })),
    ...withdraws.map((w): LedgerEvent => ({
      kind: 'withdraw',
      id: w._id.toString(),
      at: w.completedAt ?? w.timestamp ?? w._id.getTimestamp(),
      coin: w.coin,
      qty: Number(w.amount),
      valueBrl: (w.valueBrl as number | null | undefined) ?? null,
    })),
    ...conversions.map((c): LedgerEvent => ({
      kind: 'conversion',
      id: c._id.toString(),
      at: c.timestamp ?? c._id.getTimestamp(),
      fromCoin: c.fromCoin,
      qtyFrom: Number(c.amountFrom),
      toCoin: c.toCoin,
      qtyTo: Number(c.amountTo),
      valueBrl: (c.valueBrl as number | null | undefined) ?? null,
      realizedBrl: (c.realizedBrl as number | null | undefined) ?? null,
    })),
  ];
}

// Carteiras externas (somente leitura) cadastradas pelo PRÓPRIO usuário —
// nunca 'main' (custodiada, criada pelo app) nem os tipos de exchange
// (precisam de secret, cadastro é outro fluxo). São as que aparecem em
// "Carteiras externas" no dashboard, com botão de remover.
export type ExternalWallet = { id: string; type: 'stellar' | 'bitcoin'; key: string; label: string | null };

const EXTERNAL_WALLET_TYPES = ['stellar', 'bitcoin'] as const;

export async function listExternalWallets(userId: string): Promise<ExternalWallet[]> {
  const client = await clientPromise;
  const docs = await client
    .db()
    .collection('wallet')
    .find(
      { user: new ObjectId(userId), type: { $in: [...EXTERNAL_WALLET_TYPES] } },
      { projection: { key: 1, type: 1, label: 1 } },
    )
    .sort({ _id: 1 })
    .toArray();
  return docs.map((d) => ({
    id: d._id.toString(),
    type: d.type as 'stellar' | 'bitcoin',
    key: d.key,
    label: (d.label as string | undefined) ?? null,
  }));
}

// Cadastra uma carteira externa. Único (índice `key` da coleção `wallet`,
// unique) — chave já cadastrada (deste ou de outro usuário) rejeita com
// MongoServerError code 11000, tratado por quem chama.
export async function addExternalWallet(params: {
  userId: string;
  type: 'stellar' | 'bitcoin';
  key: string;
  label?: string | null;
}): Promise<void> {
  const client = await clientPromise;
  await client.db().collection('wallet').insertOne({
    user: new ObjectId(params.userId),
    type: params.type,
    key: params.key,
    label: params.label || null,
    updated_at: new Date(),
  });
}

// Remove uma carteira externa do PRÓPRIO usuário. O filtro por tipo é a
// última trava contra remover a 'main' por engano (a action já restringe o
// tipo antes de chegar aqui, mas mantém defesa em profundidade). Retorna
// true se removeu.
export async function removeExternalWallet(params: { id: string; userId: string }): Promise<boolean> {
  if (!ObjectId.isValid(params.id)) return false;
  const client = await clientPromise;
  const res = await client.db().collection('wallet').deleteOne({
    _id: new ObjectId(params.id),
    user: new ObjectId(params.userId),
    type: { $in: [...EXTERNAL_WALLET_TYPES] },
  });
  return res.deletedCount > 0;
}

// Histórico de movimentações (depósitos + saques) de um usuário, mais recente primeiro.
export async function getUserMovements(userId: string, limit = 100): Promise<Movement[]> {
  const client = await clientPromise;
  const db = client.db();
  const uid = new ObjectId(userId);

  const [deposits, withdraws, conversions] = await Promise.all([
    db.collection('deposit').find({ user: uid }).sort({ timestamp: -1 }).limit(limit).toArray(),
    db.collection('withdraw').find({ user: uid }).sort({ timestamp: -1 }).limit(limit).toArray(),
    db.collection('conversion').find({ user: uid }).sort({ timestamp: -1 }).limit(limit).toArray(),
  ]);

  const movements: Movement[] = [
    ...deposits.map((d) => ({
      _id: d._id.toString(),
      kind: 'deposit' as const,
      amount: String(d.amount),
      coin: d.coin,
      desc: d.desc ?? null,
      status: d.status ?? null,
      timestamp: d.timestamp ?? d._id.getTimestamp(),
      fileUrl: (d.receiptFile as FileAttachment | null)?.url ?? null,
      fileName: (d.receiptFile as FileAttachment | null)?.originalName ?? null,
      valueBrl: (d.valueBrl as number | null | undefined) ?? null,
    })),
    ...withdraws.map((w) => ({
      _id: w._id.toString(),
      kind: 'withdraw' as const,
      amount: String(w.amount),
      coin: w.coin,
      desc: w.desc ?? null,
      status: w.status ?? null,
      timestamp: w.timestamp ?? w._id.getTimestamp(),
      fileUrl: (w.proofFile as FileAttachment | null)?.url ?? null,
      fileName: (w.proofFile as FileAttachment | null)?.originalName ?? null,
      valueBrl: (w.valueBrl as number | null | undefined) ?? null,
    })),
    ...conversions.map((c) => ({
      _id: c._id.toString(),
      kind: 'conversion' as const,
      amount: String(c.amountFrom),
      coin: c.fromCoin,
      toCoin: c.toCoin as string,
      amountTo: String(c.amountTo),
      desc: null,
      status: null,
      timestamp: c.timestamp ?? c._id.getTimestamp(),
      fileUrl: null,
      fileName: null,
      valueBrl: (c.valueBrl as number | null | undefined) ?? null,
      costBasisBrl: (c.costBasisBrl as number | null | undefined) ?? null,
      realizedBrl: (c.realizedBrl as number | null | undefined) ?? null,
      positionClosed: (c.positionClosed as boolean | null | undefined) ?? null,
    })),
  ];

  movements.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  return movements.slice(0, limit);
}
