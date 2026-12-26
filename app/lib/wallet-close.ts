import 'server-only';
import { Horizon, TransactionBuilder, Operation, Asset } from '@stellar/stellar-sdk';
import { ObjectId } from 'mongodb';
import clientPromise from './mongodb';
import { getBrlPrice } from './quotes';
import {
  NETWORK_PASSPHRASE,
  baseFee,
  getAllIssuers,
  getMainWallet,
  getServer,
  isNotFound,
  loadAccountWithRetry,
  walletKeypair,
} from './stellar';

// Encerramento das carteiras custodiadas de um usuário: na remoção da carteira
// (tela Usuários) e na exclusão do usuário (web, via
// /api/internal/user-wallets/close). O web não toca em nada da Stellar.
//
// Os destinos são fixos aqui, nunca vindos da requisição: token nosso volta
// ao issuer (queima), token de terceiros e XLM vão pra MAIN_WALLET atual
// (derivada da secret na hora). Quem conseguir chamar a rota consegue no
// máximo esvaziar uma carteira para contas nossas, nunca desviar fundos.
//
// HISTÓRICO: nada é apagado. Movimentações financeiras precisam ser guardadas
// (decisão do usuário, 12/2026), então:
//   - cada encerramento vira um documento em `walletClosure` (o que havia em
//     cada moeda, pra onde foi, valor em R$ na hora, hashes das transações,
//     nome e email do usuário). Gravado ANTES de mexer na rede, com status
//     'pending', e completado depois: uma falha no meio deixa rastro;
//   - o documento da carteira é arquivado (closedAt, sem a secret — a conta
//     deixou de existir, a chave não serve mais), não apagado;
//   - deposit/withdraw/conversion ficam como estão, ligados ao id do usuário.
// No histórico (getUserLedger/getUserMovements) as linhas do encerramento
// entram como saídas: as posições zeram, e uma carteira recriada depois para o
// mesmo usuário continua o mesmo histórico.

const STELLAR_WALLET_TYPES = ['main', 'stellar'];
export const ACTIVE_WALLET = { closedAt: { $exists: false } } as const;

export type CloseReason = 'removal' | 'user-deletion';

type WalletRow = { _id: ObjectId; type: string; key: string; secret: string | null };

async function getActiveWalletRows(userId: string): Promise<WalletRow[]> {
  const client = await clientPromise;
  const docs = await client
    .db()
    .collection('wallet')
    .find({ user: new ObjectId(userId), ...ACTIVE_WALLET }, { projection: { type: 1, key: 1, secret: 1 } })
    .toArray();
  return docs.map((d) => ({
    _id: d._id,
    type: (d.type as string) || '',
    key: d.key as string,
    secret: (d.secret as string | undefined) ?? null,
  }));
}

const isCustodialStellar = (w: WalletRow) => STELLAR_WALLET_TYPES.includes(w.type) && Boolean(w.secret);

// O que impede o encerramento: custodiada de tipo que não sabemos varrer
// (ex.: binance com API secret), ou pedido de saque ainda não resolvido (o
// saldo dele seria varrido junto, e o pedido ficaria pendurado).
async function blockingReason(userId: string, wallets: WalletRow[]): Promise<string | null> {
  const unsupported = wallets.find((w) => !STELLAR_WALLET_TYPES.includes(w.type) && w.secret);
  if (unsupported) {
    return `Usuário possui uma carteira "${unsupported.type}" custodiada, não suportada por esta ação. Remova-a manualmente antes.`;
  }
  const client = await clientPromise;
  const pending = await client
    .db()
    .collection('withdraw')
    .countDocuments({ user: new ObjectId(userId), status: 'requested' });
  if (pending > 0) {
    return `Usuário tem ${pending} pedido(s) de saque pendente(s). Conclua ou rejeite antes de encerrar a carteira.`;
  }
  return null;
}

// Envio sem resposta definitiva (timeout, rede): a transação pode ter entrado
// no ledger. O encerramento fica 'pending' para conferir on-chain.
class SubmitUncertainError extends Error {}

// Falha no encerramento depois do registro gravado. `partial`: alguma
// transação entrou (ou pode ter entrado), confira o walletClosure 'pending'.
export class WalletCloseError extends Error {
  constructor(
    message: string,
    readonly partial: boolean,
  ) {
    super(message);
  }
}

// O Horizon devolve os motivos reais em response.data.extras.result_codes; o
// erro cru do axios não mostra. Relança com os códigos no texto. Com códigos é
// recusa definitiva (nada entrou no ledger); sem, é incerto.
async function submitOrThrow(
  server: Horizon.Server,
  tx: Parameters<Horizon.Server['submitTransaction']>[0],
  label: string,
): Promise<string> {
  try {
    return (await server.submitTransaction(tx)).hash;
  } catch (err) {
    const codes = (err as { response?: { data?: { extras?: { result_codes?: unknown } } } })?.response?.data
      ?.extras?.result_codes;
    if (codes) throw new Error(`${label}: Horizon recusou (${JSON.stringify(codes)})`);
    throw new SubmitUncertainError(`${label}: sem resposta definitiva da rede (${(err as Error)?.message ?? err})`);
  }
}

// Conta abaixo da reserva mínima não paga nem a taxa (tx_insufficient_balance),
// nem a do accountMerge que liberaria a reserva. Folga de 0.01 XLM para as
// taxas. Retorna a mensagem de bloqueio, ou null.
const BASE_RESERVE = 0.5;
const FEE_MARGIN = 0.01;
function reserveShortfall(account: Horizon.AccountResponse): string | null {
  const raw = account as unknown as { num_sponsoring?: number; num_sponsored?: number };
  const entries = 2 + Number(account.subentry_count) + Number(raw.num_sponsoring ?? 0) - Number(raw.num_sponsored ?? 0);
  const minimum = entries * BASE_RESERVE;
  const native = parseFloat(account.balances.find((b) => b.asset_type === 'native')?.balance ?? '0');
  if (native - minimum >= FEE_MARGIN) return null;
  return (
    `A carteira ${account.accountId()} tem ${native} XLM e a reserva mínima dela é ${minimum} XLM: ` +
    `sem folga para as taxas, a rede recusa o encerramento. Use "Recarregar XLM" antes.`
  );
}

export type SweepBalanceLine = { coin: string; amount: string; destination: 'issuer' | 'main' };

export type SweepPreview =
  | { blocked: true; reason: string }
  | { blocked: false; wallets: { key: string; lines: SweepBalanceLine[]; willCloseAccount: boolean }[] };

// O que o encerramento vai fazer, sem submeter nada.
export async function previewUserWalletsClose(userId: string): Promise<SweepPreview> {
  const wallets = await getActiveWalletRows(userId);
  const reason = await blockingReason(userId, wallets);
  if (reason) return { blocked: true, reason };

  const server = getServer();
  const issuers = await getAllIssuers();
  const result: { key: string; lines: SweepBalanceLine[]; willCloseAccount: boolean }[] = [];

  for (const wallet of wallets.filter(isCustodialStellar)) {
    let account: Horizon.AccountResponse;
    try {
      account = await server.loadAccount(wallet.key);
    } catch (err) {
      if (isNotFound(err)) continue;
      throw err;
    }
    const shortfall = reserveShortfall(account);
    if (shortfall) return { blocked: true, reason: shortfall };
    const balances = account.balances;

    const lines: SweepBalanceLine[] = [];
    for (const b of balances) {
      if (b.asset_type === 'native') {
        if (parseFloat(b.balance) > 0) lines.push({ coin: 'XLM', amount: b.balance, destination: 'main' });
        continue;
      }
      if (!('asset_code' in b) || parseFloat(b.balance) <= 0) continue;
      const ours = issuers.some((i) => i.name === b.asset_code && i.public_key === b.asset_issuer);
      lines.push({ coin: b.asset_code, amount: b.balance, destination: ours ? 'issuer' : 'main' });
    }
    result.push({ key: wallet.key, lines, willCloseAccount: true });
  }

  return { blocked: false, wallets: result };
}

// Linha gravada no walletClosure. `operational` = XLM nativo de conta
// custodiada (reserva/taxa, nunca foi saldo do usuário): fica registrado, mas
// não entra no histórico financeiro dele.
export type ClosureLine = {
  coin: string;
  issuer: string | null;
  amount: string;
  destination: 'issuer' | 'main';
  valueBrl: number | null;
  operational: boolean;
};

async function priceLine(coin: string, issuer: string | null, amount: string): Promise<number | null> {
  try {
    const price = await getBrlPrice(coin, issuer ?? undefined);
    return price === null ? null : Number(amount) * price;
  } catch {
    return null;
  }
}

// Encerra as carteiras Stellar custodiadas ativas do usuário e arquiva os
// documentos. Na exclusão do usuário também apaga as carteiras externas
// (chaves públicas que ele mesmo cadastrou: dado pessoal, não registro nosso)
// e, se ele não tinha carteira ativa mas tem movimentações, grava um
// walletClosure sem linhas só pra guardar nome e email. Lança erro se algo
// falhar; o que já foi feito fica registrado no walletClosure 'pending'.
export async function closeUserWallets(
  userId: string,
  opts: { adminId: string; reason: CloseReason },
): Promise<{ closed: string[] }> {
  const client = await clientPromise;
  const db = client.db();
  const uid = new ObjectId(userId);

  const wallets = await getActiveWalletRows(userId);
  const reason = await blockingReason(userId, wallets);
  if (reason) throw new Error(reason);

  const user = await db.collection('user').findOne({ _id: uid }, { projection: { name: 1, email: 1 } });
  const identity = { user: uid, userName: (user?.name as string) ?? null, userEmail: (user?.email as string) ?? null };

  const custodial = wallets.filter(isCustodialStellar);
  // Abre todas as chaves antes de mover qualquer coisa: uma secret que não
  // decifra para o encerramento no começo, não no meio.
  const keypairs = new Map(custodial.map((w) => [w.key, walletKeypair(w)]));

  const server = getServer();
  const issuers = await getAllIssuers();
  const main = custodial.length > 0 ? getMainWallet() : null;
  const closed: string[] = [];

  // Carrega todas as contas e confere a reserva antes de registrar ou mover
  // qualquer coisa (mesma checagem da prévia).
  const accounts = new Map<string, Horizon.AccountResponse | null>();
  for (const wallet of custodial) {
    try {
      const acc = await server.loadAccount(wallet.key);
      const shortfall = reserveShortfall(acc);
      if (shortfall) throw new Error(shortfall);
      accounts.set(wallet.key, acc);
    } catch (err) {
      if (!isNotFound(err)) throw err;
      accounts.set(wallet.key, null); // conta nunca existiu on-chain, ou já encerrada
    }
  }

  for (const wallet of custodial) {
    const userKp = keypairs.get(wallet.key)!;
    const now = new Date();
    const account = accounts.get(wallet.key) ?? null;

    const nonNative = (account?.balances ?? []).filter(
      (b): b is Horizon.HorizonApi.BalanceLineAsset => b.asset_type !== 'native' && 'asset_code' in b,
    );
    const toSweep = nonNative.filter((b) => parseFloat(b.balance) > 0);
    const ourIssuer = (b: Horizon.HorizonApi.BalanceLineAsset) =>
      issuers.find((i) => i.name === b.asset_code && i.public_key === b.asset_issuer);
    const native = account?.balances.find((b) => b.asset_type === 'native');

    const lines: ClosureLine[] = [];
    for (const b of toSweep) {
      lines.push({
        coin: b.asset_code,
        issuer: b.asset_issuer,
        amount: b.balance,
        destination: ourIssuer(b) ? 'issuer' : 'main',
        valueBrl: await priceLine(b.asset_code, b.asset_issuer, b.balance),
        operational: false,
      });
    }
    if (native && parseFloat(native.balance) > 0) {
      lines.push({ coin: 'XLM nativo', issuer: null, amount: native.balance, destination: 'main', valueBrl: null, operational: true });
    }

    // Registro primeiro: daqui pra frente, qualquer falha deixa rastro.
    const closure = await db.collection('walletClosure').insertOne({
      ...identity,
      walletKey: wallet.key,
      walletId: wallet._id,
      reason: opts.reason,
      closedBy: new ObjectId(opts.adminId),
      startedAt: now,
      status: 'pending',
      accountExisted: Boolean(account),
      lines,
      txs: {},
    });
    let txsRecorded = 0;
    const setTx = (name: string, hash: string) => {
      txsRecorded += 1;
      return db.collection('walletClosure').updateOne({ _id: closure.insertedId }, { $set: { [`txs.${name}`]: hash } });
    };

    try {
      if (account) {
        // 1) Devolve cada token: ao issuer se for nosso, senão para a MAIN_WALLET.
        if (toSweep.length > 0) {
          // Pagamento para quem não confia no ativo falha (op_no_trust): antes,
          // garante na MAIN a trustline de cada token de terceiros com saldo
          // (ex.: AQUA), preservando o valor em vez de queimar no issuer.
          const foreign = toSweep.filter((b) => !ourIssuer(b));
          if (foreign.length > 0) {
            const mainAccount = await loadAccountWithRetry(server, main!.publicKey());
            const mainTrusts = new Set(
              mainAccount.balances
                .filter((b): b is Horizon.HorizonApi.BalanceLineAsset => b.asset_type !== 'native' && 'asset_code' in b)
                .map((b) => `${b.asset_code}:${b.asset_issuer}`),
            );
            const missing = foreign.filter((b) => !mainTrusts.has(`${b.asset_code}:${b.asset_issuer}`));
            if (missing.length > 0) {
              let trustBuilder = new TransactionBuilder(mainAccount, {
                fee: await baseFee(server),
                networkPassphrase: NETWORK_PASSPHRASE,
              });
              for (const b of missing) {
                trustBuilder = trustBuilder.addOperation(
                  Operation.changeTrust({ asset: new Asset(b.asset_code, b.asset_issuer) }),
                );
              }
              const trustTx = trustBuilder.setTimeout(60).build();
              trustTx.sign(main!);
              await setTx('mainTrust', await submitOrThrow(server, trustTx, `trustline na MAIN para ${missing.map((b) => b.asset_code).join(', ')}`));
            }
          }

          const acc = await loadAccountWithRetry(server, wallet.key);
          let builder = new TransactionBuilder(acc, { fee: await baseFee(server), networkPassphrase: NETWORK_PASSPHRASE });
          for (const b of toSweep) {
            builder = builder.addOperation(
              Operation.payment({
                destination: ourIssuer(b)?.public_key ?? main!.publicKey(),
                asset: new Asset(b.asset_code, b.asset_issuer),
                amount: b.balance,
              }),
            );
          }
          const tx = builder.setTimeout(60).build();
          tx.sign(userKp);
          await setTx('sweep', await submitOrThrow(server, tx, `varredura de tokens da carteira ${wallet.key}`));
        }

        // 2) Remove as trustlines e encerra a conta (accountMerge) numa transação
        // só: a reserva liberada cobre a taxa e o merge leva todo o XLM restante
        // para a MAIN_WALLET.
        const accForClose = await loadAccountWithRetry(server, wallet.key);
        let closeBuilder = new TransactionBuilder(accForClose, {
          fee: await baseFee(server),
          networkPassphrase: NETWORK_PASSPHRASE,
        });
        for (const b of nonNative) {
          closeBuilder = closeBuilder.addOperation(
            Operation.changeTrust({ asset: new Asset(b.asset_code, b.asset_issuer), limit: '0' }),
          );
        }
        closeBuilder = closeBuilder.addOperation(Operation.accountMerge({ destination: main!.publicKey() }));
        const closeTx = closeBuilder.setTimeout(60).build();
        closeTx.sign(userKp);
        await setTx('merge', await submitOrThrow(server, closeTx, `encerramento da carteira ${wallet.key}`));
        closed.push(wallet.key);
      }

      // 3) Arquiva a carteira (sem a secret) e fecha o registro.
      const closedAt = new Date();
      await db.collection('wallet').updateOne(
        { _id: wallet._id },
        {
          $set: { closedAt, closedBy: new ObjectId(opts.adminId), closeReason: opts.reason, closureId: closure.insertedId },
          $unset: { secret: '' },
        },
      );
      await db.collection('walletClosure').updateOne({ _id: closure.insertedId }, { $set: { status: 'done', closedAt } });
    } catch (err) {
      // Nenhuma transação entrou e a última foi recusada de forma definitiva
      // (ou nem chegou a ser enviada): nada mudou on-chain, a tentativa vira
      // 'failed' (fica no banco, fora da tela e do histórico). Qualquer outra
      // coisa, inclusive envio sem resposta, fica 'pending' para conferir.
      const nothingHappened = txsRecorded === 0 && !(err instanceof SubmitUncertainError);
      await db
        .collection('walletClosure')
        .updateOne(
          { _id: closure.insertedId },
          { $set: { status: nothingHappened ? 'failed' : 'pending', error: (err as Error)?.message ?? String(err), failedAt: new Date() } },
        )
        .catch(() => {});
      throw new WalletCloseError((err as Error)?.message ?? String(err), !nothingHappened);
    }
  }

  if (opts.reason === 'user-deletion') {
    // Carteiras externas: o usuário cadastrou, não são registro nosso.
    // (secret null também casa com o campo ausente.)
    await db.collection('wallet').deleteMany({ user: uid, ...ACTIVE_WALLET, secret: { $in: [null, ''] } });

    // Sem carteira ativa, mas com histórico: guarda quem era.
    if (custodial.length === 0) {
      const [deposits, withdraws, conversions, closures] = await Promise.all([
        db.collection('deposit').countDocuments({ user: uid }),
        db.collection('withdraw').countDocuments({ user: uid }),
        db.collection('conversion').countDocuments({ user: uid }),
        db.collection('walletClosure').countDocuments({ user: uid, status: { $ne: 'failed' } }),
      ]);
      // Exclusão repetida (o wallet encerrou e uma etapa seguinte no web ou no
      // car falhou): o encerramento por exclusão já guardou quem era.
      const alreadyRecorded = await db
        .collection('walletClosure')
        .countDocuments({ user: uid, reason: 'user-deletion', status: { $ne: 'failed' } });
      if (deposits + withdraws + conversions + closures > 0 && alreadyRecorded === 0) {
        await db.collection('walletClosure').insertOne({
          ...identity,
          walletKey: null,
          walletId: null,
          reason: opts.reason,
          closedBy: new ObjectId(opts.adminId),
          startedAt: new Date(),
          closedAt: new Date(),
          status: 'done',
          accountExisted: false,
          lines: [],
          txs: {},
        });
      }
    }
  }

  return { closed };
}
