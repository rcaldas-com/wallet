import 'server-only';
import { Horizon, TransactionBuilder, Operation, Asset } from '@stellar/stellar-sdk';
import { ObjectId } from 'mongodb';
import clientPromise from './mongodb';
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

// Varredura e encerramento das carteiras custodiadas de um usuário, na
// exclusão de conta. Até 12/2026 isto vivia no web (lib/wallet-sweep.ts), que
// precisava da MAIN_WALLET e das secrets dos usuários só pra isso. Agora o web
// chama /api/internal/user-wallets/{preview,close} e não toca em nada da
// Stellar — só o wallet tem secret.
//
// Os destinos são fixos aqui, nunca vindos da requisição: token nosso volta
// ao issuer (queima), token de terceiros e XLM vão pra MAIN_WALLET atual
// (derivada da secret na hora, então não existe "endereço velho" pra
// esquecer). Quem conseguir chamar a rota consegue no máximo esvaziar uma
// carteira para contas nossas, nunca desviar fundos.
//
// Só roda por ação do admin (excluir usuário no web, depois da prévia).

const STELLAR_WALLET_TYPES = ['main', 'stellar'];

type WalletRow = { _id: ObjectId; type: string; key: string; secret: string | null };

async function getUserWalletRows(userId: string): Promise<WalletRow[]> {
  const client = await clientPromise;
  const docs = await client
    .db()
    .collection('wallet')
    .find({ user: new ObjectId(userId) }, { projection: { type: 1, key: 1, secret: 1 } })
    .toArray();
  return docs.map((d) => ({
    _id: d._id,
    type: (d.type as string) || '',
    key: d.key as string,
    secret: (d.secret as string | undefined) ?? null,
  }));
}

const isCustodialStellar = (w: WalletRow) => STELLAR_WALLET_TYPES.includes(w.type) && Boolean(w.secret);

// Custodiada de outro tipo (ex.: binance com API secret): não sabemos varrer.
function unsupportedReason(wallets: WalletRow[]): string | null {
  const unsupported = wallets.find((w) => !STELLAR_WALLET_TYPES.includes(w.type) && w.secret);
  return unsupported
    ? `Usuário possui uma carteira "${unsupported.type}" custodiada, não suportada por esta ação. Remova-a manualmente antes de excluir o usuário.`
    : null;
}

// O Horizon devolve os motivos reais em response.data.extras.result_codes; o
// erro cru do axios não mostra. Relança com os códigos no texto.
async function submitOrThrow(
  server: Horizon.Server,
  tx: Parameters<Horizon.Server['submitTransaction']>[0],
  label: string,
) {
  try {
    return await server.submitTransaction(tx);
  } catch (err) {
    const codes = (err as { response?: { data?: { extras?: { result_codes?: unknown } } } })?.response?.data
      ?.extras?.result_codes;
    if (codes) throw new Error(`${label}: Horizon recusou (${JSON.stringify(codes)})`);
    throw err;
  }
}

export type SweepBalanceLine = { coin: string; amount: string; destination: 'issuer' | 'main' };

export type SweepPreview =
  | { blocked: true; reason: string }
  | { blocked: false; wallets: { key: string; lines: SweepBalanceLine[]; willCloseAccount: boolean }[] };

// O que a exclusão vai fazer, sem submeter nada.
export async function previewUserWalletsClose(userId: string): Promise<SweepPreview> {
  const wallets = await getUserWalletRows(userId);
  const reason = unsupportedReason(wallets);
  if (reason) return { blocked: true, reason };

  const server = getServer();
  const issuers = await getAllIssuers();
  const result: { key: string; lines: SweepBalanceLine[]; willCloseAccount: boolean }[] = [];

  for (const wallet of wallets.filter(isCustodialStellar)) {
    let balances: Horizon.HorizonApi.BalanceLine[];
    try {
      balances = (await server.loadAccount(wallet.key)).balances;
    } catch (err) {
      if (isNotFound(err)) continue;
      throw err;
    }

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

// Varre e encerra (accountMerge) as carteiras Stellar custodiadas do usuário
// e, só se tudo deu certo, apaga todos os documentos de carteira dele
// (inclusive as externas, somente leitura). Lança erro sem apagar nada se
// qualquer etapa falhar; o web aborta a exclusão inteira nesse caso.
export async function closeUserWallets(userId: string): Promise<{ closed: string[] }> {
  const wallets = await getUserWalletRows(userId);
  const reason = unsupportedReason(wallets);
  if (reason) throw new Error(reason);

  const custodial = wallets.filter(isCustodialStellar);
  // Abre todas as chaves antes de mover qualquer coisa: uma secret que não
  // decifra deve parar a exclusão no começo, não no meio.
  const keypairs = new Map(custodial.map((w) => [w.key, walletKeypair(w)]));

  const server = getServer();
  const issuers = await getAllIssuers();
  const main = custodial.length > 0 ? getMainWallet() : null;
  const closed: string[] = [];

  for (const wallet of custodial) {
    const userKp = keypairs.get(wallet.key)!;
    let account;
    try {
      account = await server.loadAccount(wallet.key);
    } catch (err) {
      if (isNotFound(err)) continue; // nunca existiu on-chain, ou já encerrada
      throw err;
    }

    const nonNative = account.balances.filter(
      (b): b is Horizon.HorizonApi.BalanceLineAsset => b.asset_type !== 'native' && 'asset_code' in b,
    );
    const toSweep = nonNative.filter((b) => parseFloat(b.balance) > 0);
    const ourIssuer = (b: Horizon.HorizonApi.BalanceLineAsset) =>
      issuers.find((i) => i.name === b.asset_code && i.public_key === b.asset_issuer);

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
          await submitOrThrow(server, trustTx, `trustline na MAIN para ${missing.map((b) => b.asset_code).join(', ')}`);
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
      await submitOrThrow(server, tx, `varredura de tokens da carteira ${wallet.key}`);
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
    await submitOrThrow(server, closeTx, `encerramento da carteira ${wallet.key}`);
    closed.push(wallet.key);
  }

  const client = await clientPromise;
  await client.db().collection('wallet').deleteMany({ user: new ObjectId(userId) });
  return { closed };
}
