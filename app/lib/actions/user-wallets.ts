'use server';

import { ObjectId } from 'mongodb';
import { revalidatePath } from 'next/cache';
import { requireAdmin } from '@/app/lib/auth';
import { getUserById } from '@/app/lib/data';
import { createCustodialWallet, topUpCustodialWallet } from '@/app/lib/stellar';

export type UserWalletActionState = { success: boolean; message: string };

// Tela Usuários (admin): criar a carteira custodiada de um usuário habilitado
// e recarregar XLM nativo dela. Os dois gastam XLM da MAIN_WALLET, por isso
// são sempre manuais, um clique de admin por vez.

export async function createUserWalletAction(userId: string): Promise<UserWalletActionState> {
  try {
    await requireAdmin();
  } catch {
    return { success: false, message: 'Acesso restrito ao administrador.' };
  }
  if (!ObjectId.isValid(userId)) return { success: false, message: 'Usuário inválido.' };

  const user = await getUserById(userId);
  if (!user) return { success: false, message: 'Usuário não encontrado.' };
  if (!user.isActive) return { success: false, message: 'Usuário inativo.' };
  // Só para quem tem acesso ao wallet: o papel 'wallet' é dado no web.
  if (!user.roles.includes('wallet') && !user.roles.includes('admin')) {
    return { success: false, message: 'Usuário sem o papel "wallet". Habilite no rcaldas (Configurações > Usuários) antes.' };
  }

  const result = await createCustodialWallet(userId);
  revalidatePath('/dashboard/admin/users');
  revalidatePath('/dashboard/admin/deposit');
  if (!result.ok) return { success: false, message: result.error };
  return {
    success: true,
    message: result.trustlinesOk
      ? `Carteira de ${user.name} criada (${result.publicKey}).`
      : `Carteira de ${user.name} criada (${result.publicKey}), mas as trustlines falharam; o primeiro depósito de cada moeda cria a dele.`,
  };
}

export async function topUpUserWalletAction(userId: string): Promise<UserWalletActionState> {
  try {
    await requireAdmin();
  } catch {
    return { success: false, message: 'Acesso restrito ao administrador.' };
  }
  if (!ObjectId.isValid(userId)) return { success: false, message: 'Usuário inválido.' };

  const result = await topUpCustodialWallet(userId);
  revalidatePath('/dashboard/admin/users');
  if (!result.ok) return { success: false, message: result.error };
  return { success: true, message: `${result.amount} XLM enviados da conta principal.` };
}
