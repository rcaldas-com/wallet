'use client';

import { useCallback, useState, useTransition } from 'react';
import { createUserWalletAction, topUpUserWalletAction } from '@/app/lib/actions/user-wallets';
import type { MainWalletStatus } from '@/app/lib/stellar';
import Spinner from '@/app/components/spinner';

export type UserWalletRow = {
  userId: string;
  name: string;
  email: string;
  enabled: boolean;
  isActive: boolean;
  custodialKey: string | null;
  onchain: { exists: boolean; nativeXlm: number | null } | null;
};

type Toast = { id: number; message: string; success: boolean };
type PushToast = (message: string, success: boolean) => void;

const xlm = (v: number) => v.toLocaleString('pt-BR', { maximumFractionDigits: 2 });

export default function UsersManager({ rows, main }: { rows: UserWalletRow[]; main: MainWalletStatus }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const pushToast = useCallback<PushToast>((message, success) => {
    const id = Date.now() + Math.random();
    setToasts((prev) => [...prev, { id, message, success }]);
    setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), 8000);
  }, []);

  const withoutWallet = rows.filter((r) => !r.custodialKey);
  const withWallet = rows.filter((r) => r.custodialKey);

  return (
    <div className="space-y-6">
      <MainCard main={main} />

      <section>
        <h3 className="text-lg font-semibold text-gray-800 dark:text-zinc-100 mb-3">Sem carteira</h3>
        {withoutWallet.length === 0 ? (
          <p className="text-gray-500 dark:text-zinc-400 text-sm">Todos os usuários habilitados já têm carteira.</p>
        ) : (
          <div className="space-y-3">
            {withoutWallet.map((row) => (
              <UserCard key={row.userId} row={row} main={main} onResult={pushToast} />
            ))}
          </div>
        )}
      </section>

      <section>
        <h3 className="text-lg font-semibold text-gray-800 dark:text-zinc-100 mb-3">Com carteira</h3>
        {withWallet.length === 0 ? (
          <p className="text-gray-500 dark:text-zinc-400 text-sm">Nenhuma carteira custodiada.</p>
        ) : (
          <div className="space-y-3">
            {withWallet.map((row) => (
              <UserCard key={row.userId} row={row} main={main} onResult={pushToast} />
            ))}
          </div>
        )}
      </section>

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

function UserCard({ row, main, onResult }: { row: UserWalletRow; main: MainWalletStatus; onResult: PushToast }) {
  const [pending, startTransition] = useTransition();
  const [action, setAction] = useState<'create' | 'topup' | null>(null);

  const run = (kind: 'create' | 'topup') => {
    const cost = main.ok ? (kind === 'create' ? main.initialBalance : main.topUp) : null;
    const question =
      kind === 'create'
        ? `Criar a carteira Stellar de ${row.name}?\n\nA conta é criada na rede e financiada com ${cost ?? '?'} XLM da conta principal. Não dá para desfazer.`
        : `Enviar ${cost ?? '?'} XLM da conta principal para a carteira de ${row.name}?`;
    if (!confirm(question)) return;
    setAction(kind);
    startTransition(async () => {
      try {
        const res = kind === 'create' ? await createUserWalletAction(row.userId) : await topUpUserWalletAction(row.userId);
        onResult(res.message, res.success);
      } catch {
        // Falha de transporte: a operação pode ter rodado no servidor.
        onResult('Sem resposta do servidor. Recarregue a página e confira antes de tentar de novo.', false);
      } finally {
        setAction(null);
      }
    });
  };

  const buttonClass =
    'inline-flex items-center gap-1.5 text-sm border border-emerald-600 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950 disabled:opacity-60 px-3 py-1.5 rounded-md transition';

  return (
    <div className="bg-white dark:bg-zinc-900 rounded-xl shadow-sm border border-gray-100 dark:border-zinc-800 p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-medium text-gray-800 dark:text-zinc-100">{row.name}</p>
          <p className="text-sm text-gray-400 dark:text-zinc-500">{row.email}</p>
          {row.custodialKey && (
            <p className="text-xs text-gray-400 dark:text-zinc-500 font-mono break-all mt-0.5">{row.custodialKey}</p>
          )}
          <div className="flex flex-wrap items-center gap-2 mt-2 text-xs">
            {!row.enabled && (
              <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300">
                sem o papel wallet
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
        <div className="flex items-center gap-2">
          {!row.custodialKey && row.enabled && row.isActive && (
            <button type="button" onClick={() => run('create')} disabled={pending} className={buttonClass}>
              {action === 'create' && <Spinner className="h-3.5 w-3.5" />}
              {action === 'create' ? 'Criando…' : 'Criar carteira'}
            </button>
          )}
          {row.custodialKey && row.onchain?.exists && (
            <button type="button" onClick={() => run('topup')} disabled={pending} className={buttonClass}>
              {action === 'topup' && <Spinner className="h-3.5 w-3.5" />}
              {action === 'topup' ? 'Enviando…' : 'Recarregar XLM'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
