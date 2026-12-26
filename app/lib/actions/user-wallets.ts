'use server';

import { ObjectId } from 'mongodb';
import { revalidatePath } from 'next/cache';
import { isMasterAdmin, requireAdmin } from '@/app/lib/auth';
import { getUserById } from '@/app/lib/data';
import clientPromise from '@/app/lib/mongodb';
import { createCustodialWallet, topUpCustodialWallet } from '@/app/lib/stellar';
import { WalletCloseError, closeUserWallets, previewUserWalletsClose, type SweepPreview } from '@/app/lib/wallet-close';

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

// Prévia da remoção (o que vai pra onde), mostrada no confirm antes.
export async function previewRemoveUserWalletAction(userId: string): Promise<SweepPreview> {
  try {
    await requireAdmin();
  } catch {
    return { blocked: true, reason: 'Acesso restrito ao administrador.' };
  }
  if (!ObjectId.isValid(userId)) return { blocked: true, reason: 'Usuário inválido.' };
  const user = await getUserById(userId);
  if (!user) return { blocked: true, reason: 'Usuário não encontrado.' };
  if (isMasterAdmin(user.email)) return { blocked: true, reason: 'A carteira do admin principal não é removida por aqui.' };
  try {
    return await previewUserWalletsClose(userId);
  } catch (err) {
    console.error(`Falha na prévia de remoção da carteira de ${userId}:`, err);
    return { blocked: true, reason: 'Falha ao consultar a carteira na rede Stellar.' };
  }
}

// Remove a carteira: varre (tokens nossos voltam ao emissor, o resto e o XLM
// pra conta principal), encerra a conta on-chain, arquiva o documento com o
// histórico (walletClosure) e tira o papel 'wallet' do usuário. Readicionar o
// papel no web e criar outra carteira aqui continua o mesmo histórico.
export async function removeUserWalletAction(userId: string): Promise<UserWalletActionState> {
  let admin;
  try {
    admin = await requireAdmin();
  } catch {
    return { success: false, message: 'Acesso restrito ao administrador.' };
  }
  if (!ObjectId.isValid(userId)) return { success: false, message: 'Usuário inválido.' };
  const user = await getUserById(userId);
  if (!user) return { success: false, message: 'Usuário não encontrado.' };
  if (isMasterAdmin(user.email)) return { success: false, message: 'A carteira do admin principal não é removida por aqui.' };

  let closed: string[];
  try {
    ({ closed } = await closeUserWallets(userId, { adminId: admin._id, reason: 'removal' }));
  } catch (err) {
    console.error(`Falha ao remover a carteira de ${userId}:`, err);
    revalidatePath('/dashboard/admin/users');
    const detail = (err instanceof Error ? err.message : String(err)).replace(/\.+$/, '');
    const partial = err instanceof WalletCloseError && err.partial;
    return {
      success: false,
      message: partial
        ? `Encerramento interrompido no meio: ${detail}. O que já entrou na rede está registrado na carteira encerrada (marcada como interrompida); confira antes de tentar de novo.`
        : `A carteira não foi encerrada, nada mudou: ${detail}.`,
    };
  }

  const client = await clientPromise;
  await client
    .db()
    .collection<{ _id: ObjectId; roles?: string[] }>('user')
    .updateOne({ _id: new ObjectId(userId) }, { $pull: { roles: 'wallet' } });
  revalidatePath('/dashboard/admin/users');
  revalidatePath('/dashboard/admin/deposit');
  return {
    success: true,
    message: `Carteira de ${user.name} encerrada${closed.length ? ` (${closed.join(', ')})` : ''} e papel "wallet" retirado. O histórico fica guardado.`,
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
