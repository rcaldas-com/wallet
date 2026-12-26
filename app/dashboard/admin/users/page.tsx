import { redirect } from 'next/navigation';
import { getCurrentUser, hasRole } from '@/app/lib/auth';
import { listDeletedUsersHistory, listWalletUsersAdmin } from '@/app/lib/data-wallet';
import { getAccountBalances, getMainWalletStatus } from '@/app/lib/stellar';
import Header from '@/app/components/header';
import UsersManager, { type UserWalletRow } from './users-manager';

export const dynamic = 'force-dynamic';

export default async function AdminUsersPage() {
  const user = await getCurrentUser();
  if (!user) redirect('/login');
  if (!hasRole(user, 'admin')) redirect('/dashboard');

  const [users, main, deleted] = await Promise.all([listWalletUsersAdmin(), getMainWalletStatus(), listDeletedUsersHistory()]);
  const rows: UserWalletRow[] = await Promise.all(
    users.map(async (u) => {
      if (!u.custodialKey) return { ...u, onchain: null };
      const balances = await getAccountBalances(u.custodialKey);
      const native = balances.find((b) => b.coin === 'XLM nativo');
      return { ...u, onchain: { exists: balances.length > 0, nativeXlm: native ? native.balance : null } };
    }),
  );

  return (
    <main className="min-h-screen bg-gray-50 dark:bg-zinc-950">
      <Header user={user} isAdmin active="users" />

      <div className="max-w-4xl mx-auto px-4 py-8">
        <h2 className="text-2xl font-semibold text-gray-800 dark:text-zinc-100 mb-1">Usuários</h2>
        <p className="text-gray-500 dark:text-zinc-400 text-sm mb-6">
          Quem tem o papel <strong>wallet</strong> (dado no rcaldas, em Configurações &gt; Usuários)
          ou já teve carteira. A carteira custodiada só é criada aqui, por você: o cadastro e o
          depósito não criam conta Stellar sozinhos. Remover encerra a conta na rede e tira o
          papel, mas o histórico fica guardado; readicionando o papel, a carteira nova continua
          o mesmo histórico.
        </p>
        <UsersManager rows={rows} main={main} deleted={deleted} network={process.env.STELLAR_NETWORK === 'testnet' ? 'testnet' : 'public'} />
      </div>
    </main>
  );
}
