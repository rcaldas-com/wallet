import { NextResponse } from 'next/server';
import { authorizeInternalAdmin, targetUserFromBody } from '@/app/lib/internal-admin';
import { previewUserWalletsClose } from '@/app/lib/wallet-close';

// Prévia do que a exclusão de um usuário faz com as carteiras dele (nada é
// enviado). Chamada pelo web, na exclusão de conta. Ver lib/wallet-close.ts.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(request: Request) {
  const auth = await authorizeInternalAdmin(request);
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  const target = await targetUserFromBody(request);
  if (!target.ok) return NextResponse.json({ error: target.error }, { status: target.status });

  try {
    return NextResponse.json(await previewUserWalletsClose(target.userId));
  } catch (err) {
    console.error(`Falha na prévia de encerramento das carteiras do usuário ${target.userId}:`, err);
    return NextResponse.json({ error: 'Falha ao consultar as carteiras na rede Stellar.' }, { status: 502 });
  }
}
