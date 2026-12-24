import { allowanceFor } from '@/lib/ai/server';

export const dynamic = 'force-dynamic';

/** Whether this visitor can use the site's own AI allowance now, and how much of today's is left (0 to 1). */
export async function GET(request: Request): Promise<Response> {
  const a = await allowanceFor(request).catch(() => null);
  const left = a && a.siteLeft > 0 && a.visitorLimit > 0 ? a.visitorLeft / a.visitorLimit : 0;
  return Response.json({ offered: !!a, left, images: a?.model.images ?? false, context: a?.model.context ?? 0 }, { headers: { 'cache-control': 'no-store' } });
}
