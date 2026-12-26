'use client';

import { useCallback, useState, useTransition } from 'react';
import {
  createUserWalletAction,
  previewRemoveUserWalletAction,
  removeUserWalletAction,
  topUpUserWalletAction,
} from '@/app/lib/actions/user-wallets';
import type { MainWalletStatus } from '@/app/lib/stellar';
import type { ClosureSummary } from '@/app/lib/data-wallet';
import Spinner from '@/app/components/spinner';

export type UserWalletRow = {
  userId: string;
  name: string;
  email: string;
  enabled: boolean;
  isActive: boolean;
  isMaster: boolean;
  custodialKey: string | null;
  closures: ClosureSummary[];
  onchain: { exists: boolean; nativeXlm: number | null } | null;
};

export type DeletedUserHistory = {
  userId: string;
  name: string | null;
  email: string | null;
  closures: ClosureSummary[];
  movements: number;
};

type Network = 'public' | 'testnet';
type Toast = { id: number; message: string; success: boolean };
type PushToast = (message: string, success: boolean) => void;

const xlm = (v: number) => v.toLocaleString('pt-BR', { maximumFractionDigits: 2 });
const num = (v: number) => v.toLocaleString('pt-BR', { maximumFractionDigits: 7 });
const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const date = (d: Date) =>
  new Date(d).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'America/Sao_Paulo' });
const explorer = (network: Network, kind: 'tx' | 'account', id: string) =>
  `https://stellar.expert/explorer/${network}/${kind}/${id}`;

const TX_LABELS: Record<string, string> = { mainTrust: 'trustline na principal', sweep: 'varredura', merge: 'encerramento' };

export default function UsersManager({
  rows,
  main,
  deleted,
  network,
}: {
  rows: UserWalletRow[];
  main: MainWalletStatus;
  deleted: DeletedUserHistory[];
  network: Network;
}) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const pushToast = useCallback<PushToast>((message, success) => {
    const id = Date.now() + Math.random();
    setToasts((prev) => [...prev, { id, message, success }]);
    setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), 10000);
  }, []);

  const withWallet = rows.filter((r) => r.custodialKey);
  const withoutWallet = rows.filter((r) => !r.custodialKey);

  return (
    <div className="space-y-6">
      <MainCard main={main} />

      <section>
        <h3 className="text-lg font-semibold text-gray-800 dark:text-zinc-100 mb-3">Com carteira</h3>
        {withWallet.length === 0 ? (
          <p className="text-gray-500 dark:text-zinc-400 text-sm">Nenhuma carteira custodiada.</p>
        ) : (
          <div className="space-y-3">
            {withWallet.map((row) => (
              <UserCard key={row.userId} row={row} main={main} network={network} onResult={pushToast} />
            ))}
          </div>
        )}
      </section>

      <section>
        <h3 className="text-lg font-semibold text-gray-800 dark:text-zinc-100 mb-3">Sem carteira</h3>
        {withoutWallet.length === 0 ? (
          <p className="text-gray-500 dark:text-zinc-400 text-sm">Todos os usuários habilitados já têm carteira.</p>
        ) : (
          <div className="space-y-3">
            {withoutWallet.map((row) => (
              <UserCard key={row.userId} row={row} main={main} network={network} onResult={pushToast} />
            ))}
          </div>
        )}
      </section>

      {deleted.length > 0 && (
        <section>
          <h3 className="text-lg font-semibold text-gray-800 dark:text-zinc-100 mb-1">Usuários excluídos</h3>
          <p className="text-gray-500 dark:text-zinc-400 text-sm mb-3">
            Histórico guardado de quem foi excluído no rcaldas (nome e email gravados na exclusão).
          </p>
          <div className="space-y-3">
            {deleted.map((d) => (
              <div key={d.userId} className="bg-white dark:bg-zinc-900 rounded-xl shadow-sm border border-gray-100 dark:border-zinc-800 p-4">
                <p className="font-medium text-gray-800 dark:text-zinc-100">{d.name ?? '(sem nome)'}</p>
                <p className="text-sm text-gray-400 dark:text-zinc-500">{d.email ?? ''}</p>
                <p className="text-xs text-gray-400 dark:text-zinc-500 mt-1">
                  {d.movements} movimentaç{d.movements === 1 ? 'ão' : 'ões'} no histórico · id {d.userId}
                </p>
                <ClosureList closures={d.closures} network={network} />
              </div>
            ))}
          </div>
        </section>
      )}

      {toasts.length > 0 && (
        <div className="fixed bottom-4 right-4 z-50 flex flex-col gap-2 w-80 max-w-[calc(100vw-2rem)]">
          {toasts.map((t) => (
            <div
              key={t.id}
              className={`p-3 rounded-lg text-sm shadow-lg border break-words ${
                t.success
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-800 dark:bg-emerald-950 dark:border-emerald-900 dark:text-emerald-200'
                  : 'bg-red-50 border-red-200 text-red-700 dark:bg-red-950 dark:border-red-900 dark:text-red-200'
              }`}
            >
              {t.message}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function MainCard({ main }: { main: MainWalletStatus }) {
  if (!main.ok) {
    return (
      <div className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-900 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-200">
        <p className="font-semibold mb-1">Conta principal indisponível</p>
        <p>{main.error}</p>
      </div>
    );
  }
  const accounts = Math.floor(main.availableXlm / main.initialBalance);
  return (
    <section className="bg-white dark:bg-zinc-900 rounded-xl shadow-sm border border-gray-100 dark:border-zinc-800 p-5">
      <p className="text-sm text-gray-500 dark:text-zinc-400">Conta principal (financia as carteiras)</p>
      <p className="text-xs text-gray-400 dark:text-zinc-500 font-mono break-all mt-0.5">{main.publicKey}</p>
      <p className="text-2xl font-bold text-gray-900 dark:text-zinc-50 mt-2">{xlm(main.availableXlm)} XLM livres</p>
      <p className={`text-sm mt-1 ${accounts < 3 ? 'text-amber-700 dark:text-amber-400' : 'text-gray-500 dark:text-zinc-400'}`}>
        Dá para criar {accounts} {accounts === 1 ? 'carteira' : 'carteiras'} ({main.initialBalance} XLM cada). Saldo total:{' '}
        {xlm(main.nativeXlm)} XLM.
      </p>
    </section>
  );
}

function ClosureList({ closures, network }: { closures: ClosureSummary[]; network: Network }) {
  if (closures.length === 0) return null;
  return (
    <details className="mt-3 text-sm">
      <summary className="cursor-pointer text-gray-600 dark:text-zinc-300">
        {closures.length} carteira{closures.length === 1 ? '' : 's'} encerrada{closures.length === 1 ? '' : 's'}
      </summary>
      <div className="mt-2 space-y-3">
        {closures.map((c) => (
          <div key={c.id} className="border-l-2 border-gray-200 dark:border-zinc-700 pl-3">
            <p className="text-gray-700 dark:text-zinc-200">
              {date(c.at)} · {c.reason === 'removal' ? 'carteira removida' : 'usuário excluído'}
              {c.status === 'pending' && (
                <span className="ml-2 text-xs px-1.5 py-0.5 rounded bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300">
                  interrompido — confira as transações
                </span>
              )}
            </p>
            {c.status === 'pending' && c.error && (
              <p className="text-xs text-red-700 dark:text-red-300 break-all">{c.error}</p>
            )}
            {c.walletKey && (
              <a
                href={explorer(network, 'account', c.walletKey)}
                target="_blank"
                rel="noreferrer"
                className="text-xs font-mono break-all text-emerald-700 dark:text-emerald-400 hover:underline"
              >
                {c.walletKey}
              </a>
            )}
            {c.lines.length > 0 ? (
              <ul className="text-xs text-gray-500 dark:text-zinc-400 mt-1">
                {c.lines.map((l) => (
                  <li key={l.coin}>
                    {num(Number(l.amount))} {l.coin} → {l.destination === 'issuer' ? 'devolvido ao emissor' : 'conta principal'}
                    {l.valueBrl != null && ` · ${brl(l.valueBrl)} na hora`}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-gray-400 dark:text-zinc-500 mt-1">sem saldo na hora do encerramento</p>
            )}
            {Object.keys(c.txs).length > 0 && (
              <p className="text-xs mt-1 flex flex-wrap gap-x-3">
                {Object.entries(c.txs).map(([name, hash]) => (
                  <a
                    key={name}
                    href={explorer(network, 'tx', hash)}
                    target="_blank"
                    rel="noreferrer"
                    className="text-emerald-700 dark:text-emerald-400 hover:underline"
                  >
                    {TX_LABELS[name] ?? name} ↗
                  </a>
                ))}
              </p>
            )}
          </div>
        ))}
      </div>
    </details>
  );
}

function UserCard({
  row,
  main,
  network,
  onResult,
}: {
  row: UserWalletRow;
  main: MainWalletStatus;
  network: Network;
  onResult: PushToast;
}) {
  const [pending, startTransition] = useTransition();
  const [action, setAction] = useState<'create' | 'topup' | 'remove' | null>(null);

  const runAction = (kind: 'create' | 'topup' | 'remove', call: () => Promise<{ success: boolean; message: string }>) => {
    setAction(kind);
    startTransition(async () => {
      try {
        const res = await call();
        onResult(res.message, res.success);
      } catch {
        // Falha de transporte: a operação pode ter rodado no servidor.
        onResult('Sem resposta do servidor. Recarregue a página e confira antes de tentar de novo.', false);
      } finally {
        setAction(null);
      }
    });
  };

  const create = () => {
    const cost = main.ok ? main.initialBalance : '?';
    if (!confirm(`Criar a carteira Stellar de ${row.name}?\n\nA conta é criada na rede e financiada com ${cost} XLM da conta principal. Não dá para desfazer.`)) return;
    runAction('create', () => createUserWalletAction(row.userId));
  };

  const topUp = () => {
    const cost = main.ok ? main.topUp : '?';
    if (!confirm(`Enviar ${cost} XLM da conta principal para a carteira de ${row.name}?`)) return;
    runAction('topup', () => topUpUserWalletAction(row.userId));
  };

  const remove = () => {
    setAction('remove');
    startTransition(async () => {
      let preview;
      try {
        preview = await previewRemoveUserWalletAction(row.userId);
      } catch {
        onResult('Sem resposta do servidor ao consultar a carteira.', false);
        setAction(null);
        return;
      }
      if (preview.blocked) {
        onResult(preview.reason, false);
        setAction(null);
        return;
      }
      const lines = preview.wallets.flatMap((w) => w.lines);
      const tokens = lines.filter((l) => l.coin !== 'XLM');
      const summary =
        lines.length > 0
          ? lines
              .map((l) => `  ${l.coin}: ${l.amount} → ${l.destination === 'issuer' ? 'devolvido ao emissor' : 'conta principal'}`)
              .join('\n')
          : '  (sem saldo)';
      const warning =
        tokens.length > 0
          ? '\n\nATENÇÃO: o saldo do usuário sai da carteira (tokens nossos são queimados no emissor). Acerte com ele antes, por exemplo com um saque.'
          : '';
      const ok = confirm(
        `Remover a carteira de ${row.name}?\n\n${summary}${warning}\n\nA conta é encerrada na rede e o papel "wallet" é retirado. O histórico fica guardado e uma carteira nova, se recriada, continua o mesmo histórico. Não dá para desfazer.`,
      );
      if (!ok) {
        setAction(null);
        return;
      }
      try {
        const res = await removeUserWalletAction(row.userId);
        onResult(res.message, res.success);
      } catch {
        onResult('Sem resposta do servidor. Recarregue a página e confira antes de tentar de novo.', false);
      } finally {
        setAction(null);
      }
    });
  };

  const buttonClass =
    'inline-flex items-center gap-1.5 text-sm border border-emerald-600 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950 disabled:opacity-60 px-3 py-1.5 rounded-md transition';
  const dangerClass =
    'inline-flex items-center gap-1.5 text-sm border border-red-500 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950 disabled:opacity-60 px-3 py-1.5 rounded-md transition';

  return (
    <div className="bg-white dark:bg-zinc-900 rounded-xl shadow-sm border border-gray-100 dark:border-zinc-800 p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-medium text-gray-800 dark:text-zinc-100">{row.name}</p>
          <p className="text-sm text-gray-400 dark:text-zinc-500">{row.email}</p>
          {row.custodialKey && (
            <a
              href={explorer(network, 'account', row.custodialKey)}
              target="_blank"
              rel="noreferrer"
              className="text-xs text-gray-400 dark:text-zinc-500 font-mono break-all mt-0.5 hover:underline"
            >
              {row.custodialKey}
            </a>
          )}
          <div className="flex flex-wrap items-center gap-2 mt-2 text-xs">
            {!row.enabled && (
              <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300">
                sem o papel wallet{!row.custodialKey ? ' — readicione no rcaldas para criar outra carteira' : ''}
              </span>
            )}
            {!row.isActive && (
              <span className="px-1.5 py-0.5 rounded bg-gray-100 text-gray-600 dark:bg-zinc-800 dark:text-zinc-300">inativo</span>
            )}
            {row.onchain &&
              (row.onchain.exists ? (
                <span className="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300">
                  on-chain ok{row.onchain.nativeXlm !== null ? ` · ${xlm(row.onchain.nativeXlm)} XLM nativo` : ''}
                </span>
              ) : (
                <span className="px-1.5 py-0.5 rounded bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300">
                  conta não existe on-chain
                </span>
              ))}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!row.custodialKey && row.enabled && row.isActive && (
            <button type="button" onClick={create} disabled={pending} className={buttonClass}>
              {action === 'create' && <Spinner className="h-3.5 w-3.5" />}
              {action === 'create' ? 'Criando…' : row.closures.length > 0 ? 'Criar nova carteira' : 'Criar carteira'}
            </button>
          )}
          {row.custodialKey && row.onchain?.exists && (
            <button type="button" onClick={topUp} disabled={pending} className={buttonClass}>
              {action === 'topup' && <Spinner className="h-3.5 w-3.5" />}
              {action === 'topup' ? 'Enviando…' : 'Recarregar XLM'}
            </button>
          )}
          {row.custodialKey && !row.isMaster && (
            <button type="button" onClick={remove} disabled={pending} className={dangerClass}>
              {action === 'remove' && <Spinner className="h-3.5 w-3.5" />}
              {action === 'remove' ? 'Removendo…' : 'Remover carteira'}
            </button>
          )}
        </div>
      </div>
      <ClosureList closures={row.closures} network={network} />
    </div>
  );
}
