import { NextResponse } from 'next/server';
import { authorizeInternalAdmin, targetUserFromBody } from '@/app/lib/internal-admin';
import { closeUserWallets } from '@/app/lib/wallet-close';

// Exclusão de usuário no web (depois da prévia): varre e encerra as carteiras
// custodiadas, ARQUIVA os documentos (histórico fica, com nome e email em
// walletClosure) e apaga as carteiras externas. Ver lib/wallet-close.ts.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(request: Request) {
  const auth = await authorizeInternalAdmin(request);
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  const target = await targetUserFromBody(request);
  if (!target.ok) return NextResponse.json({ error: target.error }, { status: target.status });

  try {
    const result = await closeUserWallets(target.userId, { adminId: auth.adminId, reason: 'user-deletion' });
    console.log(`carteiras do usuário ${target.userId} encerradas pelo admin ${auth.adminId}: ${result.closed.join(', ') || 'nenhuma on-chain'}`);
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    console.error(`Falha ao encerrar as carteiras do usuário ${target.userId}:`, err);
    // A mensagem traz os result_codes do Horizon (sem secret): o admin vê o motivo.
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ ok: false, error: message }, { status: 502 });
  }
}
