import { redirect } from 'next/navigation';
import { getCurrentUser, hasRole } from '@/app/lib/auth';
import Link from 'next/link';
import { listUsersWithCustodialWallet } from '@/app/lib/data-wallet';
import { getCoinCatalog } from '@/app/lib/coin-catalog';
import DepositForm from './deposit-form';
import Header from '@/app/components/header';

export default async function AdminDepositPage() {
  const user = await getCurrentUser();
  if (!user) redirect('/login');
  if (!hasRole(user, 'admin')) redirect('/dashboard');

  // XLM agora é um token emitido por nós (tem issuer), então entra no catálogo
  // como qualquer outro — pode ser depositado normalmente.
  // Só quem já tem carteira: o depósito não cria conta Stellar (isso é na
  // tela Usuários, de propósito, por gastar XLM da conta principal).
  const [users, catalog] = await Promise.all([listUsersWithCustodialWallet(), getCoinCatalog()]);

  return (
    <main className="min-h-screen bg-gray-50 dark:bg-zinc-950">
      <Header user={user} isAdmin active="deposit" />

      <div className="max-w-2xl mx-auto px-4 py-8">
        <h2 className="text-2xl font-semibold text-gray-800 dark:text-zinc-100 mb-1">Registrar depósito</h2>
        <p className="text-gray-500 dark:text-zinc-400 text-sm mb-2">
          Credita um token na carteira Stellar do usuário. A operação é enviada à rede e é irreversível.
        </p>
        <p className="text-gray-500 dark:text-zinc-400 text-sm mb-6">
          Só aparecem usuários que já têm carteira. Para criar uma, vá em{' '}
          <Link href="/dashboard/admin/users" className="text-emerald-700 dark:text-emerald-400 hover:underline">
            Usuários
          </Link>
          .
        </p>

        <div className="bg-white dark:bg-zinc-900 rounded-lg shadow p-6">
          <DepositForm users={users} catalog={catalog} />
        </div>
      </div>
    </main>
  );
}
