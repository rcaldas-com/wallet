import { NextResponse } from 'next/server';
import { authorizeInternalAdmin, targetUserFromBody } from '@/app/lib/internal-admin';
import { closeUserWallets } from '@/app/lib/wallet-close';

// Varre e encerra as carteiras custodiadas de um usuário e apaga os documentos
// de carteira dele. Chamada pelo web quando o admin confirma a exclusão do
// usuário (depois da prévia). Destinos fixos no código, ver lib/wallet-close.ts.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(request: Request) {
  const auth = await authorizeInternalAdmin(request);
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  const target = await targetUserFromBody(request);
  if (!target.ok) return NextResponse.json({ error: target.error }, { status: target.status });

  try {
    const result = await closeUserWallets(target.userId);
    console.log(`carteiras do usuário ${target.userId} encerradas pelo admin ${auth.adminId}: ${result.closed.join(', ') || 'nenhuma on-chain'}`);
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    console.error(`Falha ao encerrar as carteiras do usuário ${target.userId}:`, err);
    // A mensagem traz os result_codes do Horizon (sem secret): o admin vê o motivo.
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ ok: false, error: message }, { status: 502 });
  }
}
